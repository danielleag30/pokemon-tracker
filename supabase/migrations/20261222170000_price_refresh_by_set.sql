-- Price refresh, rebuilt as a set-at-a-time driver; daily new-set check.
--
-- WHAT WAS WRONG (observed 2026-12-22)
-- The weekly job paged through the whole upstream catalog by card id, one
-- edge invocation per 250-card page, each firing the next with an un-awaited
-- fetch. It never got past page ~13 of ~84:
--   * Pages 11-12 died in refresh_card_prices with "statement timeout". Every
--     update to cards_vectors was a non-HOT update (1 HOT out of 219,110),
--     because prices_updated_at is indexed, so each row also re-inserted into
--     the HNSW embedding index. 250 of those blew the 8s API timeout.
--   * After page 12 the worker was shut down ("EarlyDrop") while its chained
--     request for page 13 was in flight; page 13 returned 500 in 5ms and
--     nothing ever asked for page 14.
-- Result: 5,000 of 20,871 cards had fresh prices; 42 of the 1,226 owned cards
-- had been refreshed in the past month and 16 had never been priced.
--
-- WHAT THIS DOES
--   * No more chain. pg_cron calls refresh-prices once a minute, but only
--     while some set is due (same self-limiting pattern as
--     ingest-cards-driver). Each call claims ONE set, refreshes it with a
--     set.id query, and writes in small batches.
--   * Progress is tracked per set in price_refresh_sets (~180 rows), so
--     choosing the next set never scans the 20k-row card table. (A per-card
--     version took 3.2s to choose, measured in a rolled-back dry run.)
--   * Sets holding owned cards are due after 20 hours and always go first;
--     every other set is due after 7 days.
--   * A failed set is not marked checked; its 5-minute claim lapses and it is
--     retried. A bad set can no longer strand the rest.
--   * The prices_updated_at index is dropped (11 scans in its lifetime) and
--     fillfactor lowered, so price writes can be HOT and stop rewriting the
--     HNSW index.
--
-- Also moves ingest-check (new-set discovery) from GitHub Actions to pg_cron.
-- GitHub disabled that schedule on 2026-10-19 for repo inactivity (public
-- repos lose scheduled workflows after 60 days without a commit), so new sets
-- had stopped being discovered automatically.

DROP INDEX IF EXISTS public.cards_vectors_prices_updated_at_idx;

-- Leave room on each page so an updated row can stay on its page (HOT).
-- Applies to pages written from now on; the refresh itself spreads it.
ALTER TABLE public.cards_vectors SET (fillfactor = 85);

-- One row per set: when its prices were last refreshed, and whether a worker
-- is on it right now. A claim older than 5 minutes is treated as abandoned.
-- Sets are taken from ingest_queue, which has a row for every set in the
-- catalog, so new sets join automatically.
CREATE TABLE IF NOT EXISTS public.price_refresh_sets (
  set_id     text PRIMARY KEY,
  checked_at timestamptz,
  claimed_at timestamptz
);
ALTER TABLE public.price_refresh_sets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.price_refresh_sets FROM PUBLIC, anon, authenticated;

-- The next set that is due, or NULL. Owned-card sets first, then whichever
-- set has gone longest without a refresh.
CREATE OR REPLACE FUNCTION public.price_refresh_pick_set()
RETURNS text
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  WITH owned_sets AS (
    SELECT DISTINCT v.set_id
    FROM (SELECT DISTINCT card_id FROM public.collection) c
    JOIN public.cards_vectors v ON v.card_id = c.card_id
    WHERE v.data_source = 'pokemontcg'
  ), candidates AS (
    SELECT q.set_id,
           (o.set_id IS NOT NULL) AS has_owned,
           s.checked_at,
           s.claimed_at
    FROM public.ingest_queue q
    LEFT JOIN public.price_refresh_sets s ON s.set_id = q.set_id
    LEFT JOIN owned_sets o ON o.set_id = q.set_id
    WHERE q.set_id IS NOT NULL
  )
  SELECT set_id
  FROM candidates
  WHERE (claimed_at IS NULL OR claimed_at < now() - interval '5 minutes')
    AND (checked_at IS NULL
         OR checked_at < now() - CASE WHEN has_owned THEN interval '20 hours'
                                      ELSE interval '7 days' END)
  ORDER BY has_owned DESC, checked_at NULLS FIRST, set_id
  LIMIT 1
$$;

CREATE OR REPLACE FUNCTION public.price_refresh_pending()
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT public.price_refresh_pick_set() IS NOT NULL
$$;

-- Atomically pick and claim the next set. The advisory lock stops two
-- overlapping invocations from claiming the same set.
CREATE OR REPLACE FUNCTION public.claim_price_refresh_set()
RETURNS text
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  picked text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('price_refresh_claim'));
  picked := public.price_refresh_pick_set();
  IF picked IS NOT NULL THEN
    INSERT INTO public.price_refresh_sets (set_id, claimed_at)
    VALUES (picked, now())
    ON CONFLICT (set_id) DO UPDATE SET claimed_at = excluded.claimed_at;
  END IF;
  RETURN picked;
END;
$$;

-- Mark a set refreshed and release its claim.
CREATE OR REPLACE FUNCTION public.finish_price_refresh_set(p_set_id text)
RETURNS void
LANGUAGE sql
SET search_path = public, pg_temp
AS $$
  INSERT INTO public.price_refresh_sets (set_id, checked_at, claimed_at)
  VALUES (p_set_id, now(), NULL)
  ON CONFLICT (set_id) DO UPDATE SET checked_at = now(), claimed_at = NULL;
$$;

-- Default privileges don't reliably cover functions created via `supabase db
-- push` (see 20260811181500): explicit revoke/grant every time.
REVOKE EXECUTE ON FUNCTION public.price_refresh_pick_set()         FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.price_refresh_pending()          FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.claim_price_refresh_set()        FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.finish_price_refresh_set(text)   FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.price_refresh_pick_set()         TO service_role;
GRANT  EXECUTE ON FUNCTION public.price_refresh_pending()          TO service_role;
GRANT  EXECUTE ON FUNCTION public.claim_price_refresh_set()        TO service_role;
GRANT  EXECUTE ON FUNCTION public.finish_price_refresh_set(text)   TO service_role;

-- Schedules. The old weekly kick-off is replaced by the driver.
SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname = 'weekly-price-refresh';

-- One set per minute while anything is due; nothing at all otherwise.
SELECT cron.schedule(
  'price-refresh-driver',
  '* * * * *',
  $$
  SELECT net.http_post(
    url     := 'https://wmwpjkfgapqyyjsjuhos.supabase.co/functions/v1/refresh-prices',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body    := '{}'::jsonb
  )
  WHERE public.price_refresh_pending();
  $$
);

-- Daily (was weekly, and dead since October) new-set discovery. 06:00 UTC,
-- the same hour the Actions job used. ingest-check queues any shortfall and
-- nudges ingest-cards itself; ingest-cards-driver picks up from there.
SELECT cron.schedule(
  'daily-ingest-check',
  '0 6 * * *',
  $$
  SELECT net.http_post(
    url     := 'https://wmwpjkfgapqyyjsjuhos.supabase.co/functions/v1/ingest-check',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body    := '{}'::jsonb
  );
  $$
);

NOTIFY pgrst, 'reload schema';
