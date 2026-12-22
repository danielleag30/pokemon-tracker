/**
 * Price refresh, one set per call.
 *
 * Re-fetches card JSON (which embeds TCGPlayer + Cardmarket prices) from
 * pokemontcg.io for a single set and writes it onto cards already in
 * cards_vectors. Does not recompute embeddings: those depend on card text,
 * not price.
 *
 * Driven by the `price-refresh-driver` pg_cron job, which calls this once a
 * minute only while some set is due (see 20261222170000). Which set, and
 * when, is decided in the database by claim_price_refresh_set(), from the
 * per-set progress in price_refresh_sets:
 *   - sets holding cards someone owns: refreshed if older than 20 hours, first
 *   - every other set: refreshed if older than 7 days
 *
 * There is deliberately no self-chaining. The previous version fired the next
 * page with an un-awaited fetch; the runtime dropped the worker mid-handoff
 * and the chain died about 13 pages into 84, every week. Here a failed set is
 * simply not marked checked, its claim lapses after 5 minutes, and a later
 * tick retries it.
 *
 * POST {}                   -> claim and refresh the next due set
 * POST { set_id: "swsh7" }  -> refresh that set now (manual / testing)
 */
import { corsResponse, json, err, serveWithCors } from '../_shared/cors.ts';
import { makeClient, tcgFetch } from '../_shared/supabase.ts';

const PAGE_SIZE = 250;
// Rows per refresh_card_prices call. 250 in one statement exceeded the 8s API
// statement timeout; small batches keep each write well under it even when the
// update can't be HOT and has to touch the HNSW index.
const WRITE_BATCH = 40;
const RETRY_BACKOFF_MS = [1000, 3000, 6000, 12000];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** pokemontcg.io has been measured at 20-50% 5xx; retry with jittered backoff. */
async function tcgFetchRetry(url: string): Promise<unknown> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRY_BACKOFF_MS.length; attempt++) {
    try {
      return await tcgFetch(url);
    } catch (e) {
      lastError = e;
      if (attempt < RETRY_BACKOFF_MS.length) {
        const base = RETRY_BACKOFF_MS[attempt];
        await sleep(base + Math.floor(Math.random() * base * 0.3));
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Unknown fetch error');
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

interface TCGCard {
  id: string;
  [k: string]: unknown;
}

/** Every card upstream has for one set, across as many pages as it takes. */
async function fetchSetCards(setId: string): Promise<TCGCard[]> {
  const cards: TCGCard[] = [];
  for (let page = 1; page <= 10; page++) {
    const res = await tcgFetchRetry(
      `https://api.pokemontcg.io/v2/cards?q=set.id:${encodeURIComponent(setId)}` +
        `&page=${page}&pageSize=${PAGE_SIZE}&orderBy=number`,
    ) as { data?: TCGCard[]; totalCount?: number };
    const batch = res.data ?? [];
    cards.push(...batch);
    if (batch.length < PAGE_SIZE || cards.length >= (res.totalCount ?? 0)) break;
  }
  return cards;
}

serveWithCors(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();
  if (req.method !== 'POST') return err('POST only', 405);

  const supabase = makeClient();
  let setId: string | null = null;

  try {
    const body = await req.json().catch(() => ({})) as { set_id?: string };

    if (typeof body.set_id === 'string' && body.set_id) {
      setId = body.set_id;
    } else {
      const { data, error } = await supabase.rpc('claim_price_refresh_set');
      if (error) return err(error.message);
      setId = (data as string | null) ?? null;
    }
    if (!setId) return json({ done: true, reason: 'nothing due' });

    // Cards we hold for this set. Only pokemontcg-sourced rows are refreshed
    // here; TCGdex-sourced rows have their own backfill.
    const { data: existingRows, error: selErr } = await supabase
      .from('cards_vectors')
      .select('card_id')
      .eq('set_id', setId)
      .eq('data_source', 'pokemontcg');
    if (selErr) return err(selErr.message);
    const existing = new Set((existingRows ?? []).map((r) => r.card_id as string));

    // Nothing of ours to price here (e.g. a set we only hold from TCGdex):
    // mark it done without asking upstream.
    if (existing.size === 0) {
      const { error: finErr } = await supabase.rpc('finish_price_refresh_set', { p_set_id: setId });
      if (finErr) return err(finErr.message);
      return json({ set: setId, fetched: 0, updated: 0, skipped: 'no pokemontcg cards' });
    }

    let upstream: TCGCard[];
    try {
      upstream = await fetchSetCards(setId);
    } catch (e) {
      // Leave the set unchecked; its claim lapses and a later tick retries it.
      const message = e instanceof Error ? e.message : 'Unknown fetch error';
      console.error(`refresh-prices ${setId}: upstream failed, will retry: ${message}`);
      return json({ set: setId, retry: true, error: message });
    }

    // An empty answer for a set we hold cards in is an upstream hiccup, not a
    // fact: don't mark the whole set checked on the strength of it.
    if (upstream.length === 0 && existing.size > 0) {
      console.error(`refresh-prices ${setId}: upstream returned no cards, will retry`);
      return json({ set: setId, retry: true, error: 'upstream returned no cards' });
    }

    const updates = upstream
      .filter((c) => existing.has(c.id))
      .map((c) => ({ card_id: c.id, raw_data: c }));

    let updated = 0;
    let failedBatches = 0;
    for (const batch of chunk(updates, WRITE_BATCH)) {
      const { data: affected, error: rpcErr } = await supabase.rpc('refresh_card_prices', {
        p_updates: batch,
      });
      if (rpcErr) {
        failedBatches++;
        console.error(`refresh-prices ${setId}: write failed (${batch.length} cards): ${rpcErr.message}`);
      } else {
        updated += typeof affected === 'number' ? affected : batch.length;
      }
    }

    // If any write failed, leave those cards due so a later tick redoes them.
    // The cards that did save are already stamped, so the retry is small.
    if (failedBatches > 0) {
      return json({ set: setId, fetched: upstream.length, updated, failedBatches, retry: true });
    }

    const { error: finErr } = await supabase.rpc('finish_price_refresh_set', { p_set_id: setId });
    if (finErr) {
      console.error(`refresh-prices ${setId}: finish failed: ${finErr.message}`);
      return json({ set: setId, fetched: upstream.length, updated, retry: true, error: finErr.message });
    }

    return json({ set: setId, fetched: upstream.length, updated });
  } catch (e) {
    console.error(`refresh-prices ${setId ?? '?'} error:`, e);
    return err(e instanceof Error ? e.message : 'Internal error');
  }
});
