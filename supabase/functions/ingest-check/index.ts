/**
 * Ingest coverage check. Compares live upstream sets against cards_vectors
 * per set_id and reports any gap — this is the detector for the exact
 * failure this build plan exists to fix: a stalled ingest chain that stops
 * processing while every ingest_queue row still reads 'done'.
 *
 * GET  -> report only: { checked, gaps: [{set_id, name, ingested_count, upstream_total, gap}], reconciled }
 * POST -> same report, plus self-healing: any set with a genuine shortfall
 *         (upstream_total > ingested_count — ignores the reverse, which is
 *         a known upstream data quirk on a few sets, not a bug here) gets
 *         its ingest_queue row upserted to 'pending' if it isn't already
 *         mid-flight, then the ingest-cards chain is nudged once if nothing
 *         is currently 'processing'. Called daily at 06:00 UTC by the
 *         daily-ingest-check pg_cron job (20261222170000). When nothing is
 *         short it also refreshes the cached set list the app reads.
 */
import { corsResponse, json, err, serveWithCors } from '../_shared/cors.ts';
import { makeClient, tcgFetch } from '../_shared/supabase.ts';

// Mirrors the backoff in ingest-cards' fetchChunkUpstream. pokemontcg.io
// returns intermittent 500s and 502s -- observed 7 failures in 8 consecutive
// calls during one window -- and this is a single unprotected request, so one
// blip failed the entire weekly coverage check and no shortfall was ever
// queued. Jitter avoids a synchronized retry stampede with the ingest chain.
const RETRY_BACKOFF_MS = [1000, 3000, 6000, 12000];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchSetsWithRetry(): Promise<{ data: Array<{ id: string; name: string; total: number }> }> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRY_BACKOFF_MS.length; attempt++) {
    try {
      return await tcgFetch(
        'https://api.pokemontcg.io/v2/sets?orderBy=-releaseDate&pageSize=250'
      ) as { data: Array<{ id: string; name: string; total: number }> };
    } catch (e) {
      lastError = e;
      if (attempt < RETRY_BACKOFF_MS.length) {
        const base = RETRY_BACKOFF_MS[attempt];
        await sleep(base + Math.floor(Math.random() * base * 0.3));
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Unknown sets fetch error');
}

interface Gap {
  set_id: string;
  name: string;
  ingested_count: number;
  upstream_total: number;
  gap: number;
}

serveWithCors(async (req) => {
  if (req.method === 'OPTIONS') return corsResponse();
  if (req.method !== 'GET' && req.method !== 'POST') return err('GET or POST only', 405);

  try {
    const supabase = makeClient();

    const setsData = await fetchSetsWithRetry();
    const sets = setsData.data ?? [];

    // Aggregated server-side via ingest_coverage_by_set() — a plain
    // .select('set_id') here is silently capped at 1,000 rows by PostgREST's
    // default limit (confirmed live: content-range 0-999/13700), which
    // wildly undercounted every set once the catalog passed 1,000 rows.
    const { data: indexed, error: indexedErr } = await supabase.rpc('ingest_coverage_by_set');
    if (indexedErr) return err(indexedErr.message);

    const indexedCounts = new Map<string, number>();
    for (const row of (indexed ?? []) as { set_id: string; ingested_count: number }[]) {
      indexedCounts.set(row.set_id, row.ingested_count);
    }

    const gaps: Gap[] = sets
      .map((s) => {
        const ingested_count = indexedCounts.get(s.id) ?? 0;
        return { set_id: s.id, name: s.name, ingested_count, upstream_total: s.total, gap: s.total - ingested_count };
      })
      .filter((r) => r.gap !== 0)
      .sort((a, b) => b.gap - a.gap);

    const reconciled = gaps.length === 0;

    if (req.method === 'GET') {
      return json({ checked: sets.length, gaps, reconciled });
    }

    // POST: self-heal genuine shortfalls (gap > 0). A negative gap means
    // cards_vectors has MORE rows than the upstream set's declared total —
    // seen on a handful of sets (sve, svp, sm10, sm11, smp) and is an
    // upstream data quirk, not something re-ingesting would fix.
    const shortfalls = gaps.filter((g) => g.gap > 0);
    let queued = 0;
    let triggered = false;

    if (shortfalls.length > 0) {
      // A 'processing' row past the same lease window claim_next_ingest_set()
      // uses is stale, not active — treating it as active here would let one
      // stuck row permanently disable self-heal, the same failure mode the
      // lease reclaim exists to prevent. Keep this in sync with the interval
      // in that function (currently 3 minutes).
      const staleBefore = new Date(Date.now() - 3 * 60_000).toISOString();
      const { data: activeRows } = await supabase
        .from('ingest_queue').select('id').eq('status', 'processing').gte('updated_at', staleBefore);
      const active = new Set((activeRows ?? []).map((r) => r.id as string));

      const upserts = shortfalls
        .filter((g) => !active.has(g.set_id))
        // ingested_count: 0 as well as attempts: 0 — the count is a read
        // offset, so a set whose offset drifted out of sync with reality can
        // only be repaired by re-scanning from the start. Leaving it in place
        // made the "self-heal" re-queue a set that then resumed at the same
        // bad offset and failed the same way. Re-scanning is cheap now that
        // already-embedded cards are skipped rather than re-embedded.
        .map((g) => ({ id: g.set_id, set_id: g.set_id, upstream_total: g.upstream_total, status: 'pending', attempts: 0, ingested_count: 0 }));

      if (upserts.length > 0) {
        const { error: upsertErr } = await supabase
          .from('ingest_queue').upsert(upserts, { onConflict: 'id' });
        if (upsertErr) return err(upsertErr.message);
        queued = upserts.length;
      }

      if (active.size === 0 && queued > 0) {
        const selfUrl = `${Deno.env.get('SUPABASE_URL')}/functions/v1/ingest-cards`;
        fetch(selfUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}`,
          },
          body: '{}',
        }).catch(() => {});
        triggered = true;
      }
    }

    // With nothing left to ingest, publish the upstream set list to the cache
    // the app's "By Set" page reads. Without this, a new set could sit fully
    // ingested but invisible for up to SETS_TTL_MS (7 days) more. Only when
    // there are no shortfalls: showing a set while it is still being ingested
    // invites the set_cards_cache race in ingest-cards (opening a set mid-ingest
    // makes the ingest skip cards). Stored unmodified, exactly as the cards
    // function caches it; the TCGdex-only extras are merged on read there.
    let setsCacheRefreshed = false;
    if (shortfalls.length === 0 && sets.length > 0) {
      const { error: cacheErr } = await supabase
        .from('sets_cache')
        .upsert({ cache_key: 'all_sets', data: setsData, cached_at: new Date().toISOString() });
      if (cacheErr) console.error(`ingest-check: sets_cache refresh failed: ${cacheErr.message}`);
      else setsCacheRefreshed = true;
    }

    return json({ checked: sets.length, gaps, reconciled, queued, triggered, setsCacheRefreshed });
  } catch (e) {
    return err(e instanceof Error ? e.message : 'Internal error');
  }
});
