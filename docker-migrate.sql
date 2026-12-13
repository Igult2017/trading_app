-- Auto-run on every container startup (idempotent).
-- 1. Drops legacy FK constraints that reference the local users table
--    (Supabase auth UUIDs don't exist in the local users table).
-- 2. Creates newer tables that may not exist in older DB instances.
-- 3. Adds columns that may have been added after the initial DB push.
--
-- All statements are guarded with IF NOT EXISTS / IF EXISTS so this
-- script is always safe to re-run.

-- ── 1. Drop user-id FK constraints ───────────────────────────────────────────
DO $$
DECLARE
  pairs text[][] := ARRAY[
    ['trading_sessions', 'trading_sessions_user_id_fkey'],
    ['journal_entries',  'journal_entries_user_id_fkey'],
    ['journal_entries',  'journal_entries_session_id_fkey'],
    ['trades',           'trades_user_id_fkey'],
    ['copy_accounts',    'copy_accounts_user_id_fkey'],
    ['copy_masters',     'copy_masters_user_id_fkey'],
    ['copy_followers',   'copy_followers_user_id_fkey'],
    ['broker_accounts',  'broker_accounts_user_id_fkey']
  ];
  r text[];
BEGIN
  FOREACH r SLICE 1 IN ARRAY pairs LOOP
    IF to_regclass(r[1]) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I', r[1], r[2]);
      RAISE NOTICE 'Dropped constraint % on % (if existed)', r[2], r[1];
    END IF;
  END LOOP;
END $$;

-- ── 2. broker_accounts ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS broker_accounts (
  id              VARCHAR      PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         VARCHAR      NOT NULL,
  name            TEXT         NOT NULL,
  login_id        TEXT         NOT NULL,
  password_enc    TEXT,
  server          TEXT,
  platform        TEXT         NOT NULL,
  account_type    TEXT         DEFAULT 'demo',
  connection_type TEXT         DEFAULT 'webhook',
  currency        TEXT         DEFAULT 'USD',
  balance         DECIMAL(14,2),
  equity          DECIMAL(14,2),
  leverage        INTEGER,
  is_active       BOOLEAN      DEFAULT TRUE,
  sync_status     TEXT         DEFAULT 'pending',
  last_sync_at    TIMESTAMP,
  last_sync_error TEXT,
  webhook_token   TEXT,
  default_session_id VARCHAR,
  trade_count     INTEGER      DEFAULT 0,
  created_at      TIMESTAMP    DEFAULT NOW(),
  updated_at      TIMESTAMP    DEFAULT NOW()
);

-- Add columns that may be missing from older instances
ALTER TABLE broker_accounts ADD COLUMN IF NOT EXISTS last_sync_error   TEXT;
ALTER TABLE broker_accounts ADD COLUMN IF NOT EXISTS webhook_token      TEXT;
ALTER TABLE broker_accounts ADD COLUMN IF NOT EXISTS default_session_id VARCHAR;
ALTER TABLE broker_accounts ADD COLUMN IF NOT EXISTS trade_count        INTEGER DEFAULT 0;
ALTER TABLE broker_accounts ADD COLUMN IF NOT EXISTS equity             DECIMAL(14,2);
ALTER TABLE broker_accounts ADD COLUMN IF NOT EXISTS leverage           INTEGER;
ALTER TABLE broker_accounts ADD COLUMN IF NOT EXISTS connection_type    TEXT DEFAULT 'webhook';
-- Is this account offered in the copier at all (2026-09-29). Off = it appears in neither side of the
-- copy setup form. DEFAULT TRUE so existing accounts keep working; he switches OFF what he does not
-- want. THIS FILE IS PROD'S ONLY SCHEMA PATH - a column added to shared/schema.ts alone gives a live
-- "42703 column does not exist".
ALTER TABLE broker_accounts ADD COLUMN IF NOT EXISTS copy_enabled       BOOLEAN DEFAULT TRUE;
ALTER TABLE broker_accounts ADD COLUMN IF NOT EXISTS currency           TEXT DEFAULT 'USD';
ALTER TABLE broker_accounts ADD COLUMN IF NOT EXISTS server             TEXT;
-- From cTrader's own account details (22 Nov 2026, sync plan step 6): the broker / prop firm and
-- hedged/netted. Never typed by the user; `name` stays his own label.
ALTER TABLE broker_accounts ADD COLUMN IF NOT EXISTS broker_name        TEXT;
ALTER TABLE broker_accounts ADD COLUMN IF NOT EXISTS position_mode      TEXT;
ALTER TABLE broker_accounts ADD COLUMN IF NOT EXISTS password_enc       TEXT;

-- ── 3. synced_trades ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS synced_trades (
  id                VARCHAR      PRIMARY KEY DEFAULT gen_random_uuid(),
  broker_account_id VARCHAR      NOT NULL REFERENCES broker_accounts(id) ON DELETE CASCADE,
  user_id           VARCHAR      NOT NULL,
  external_id       TEXT         NOT NULL,
  symbol            TEXT         NOT NULL,
  direction         TEXT         NOT NULL,
  lots              DECIMAL(10,5),
  open_price        DECIMAL(12,5),
  close_price       DECIMAL(12,5),
  stop_loss         DECIMAL(12,5),
  take_profit       DECIMAL(12,5),
  open_time         TIMESTAMP,
  close_time        TIMESTAMP,
  profit_loss       DECIMAL(10,2),
  commission        DECIMAL(8,2),
  swap              DECIMAL(8,2),
  comment           TEXT,
  magic             INTEGER,
  journal_entry_id  VARCHAR,
  journaled_at      TIMESTAMP,
  raw_data          JSONB,
  created_at        TIMESTAMP    DEFAULT NOW()
);

-- ── 4. notifications ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS notifications (
  id           VARCHAR   PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      VARCHAR,
  type         TEXT      NOT NULL,
  title        TEXT      NOT NULL,
  message      TEXT      NOT NULL,
  impact_level TEXT,
  metadata     TEXT,
  is_read      BOOLEAN   DEFAULT FALSE,
  created_at   TIMESTAMP DEFAULT NOW()
);

-- ── 5. telegram_subscribers ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS telegram_subscribers (
  id           VARCHAR   PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_id      TEXT      NOT NULL UNIQUE,
  phone_number TEXT,
  username     TEXT,
  first_name   TEXT,
  last_name    TEXT,
  is_active    BOOLEAN   DEFAULT TRUE,
  created_at   TIMESTAMP DEFAULT NOW()
);

-- ── 6. email_tracking ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS email_tracking (
  id            VARCHAR   PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       VARCHAR   NOT NULL,
  campaign_ref  TEXT      NOT NULL,
  token         VARCHAR   NOT NULL UNIQUE,
  opened_at     TIMESTAMP,
  sent_at       TIMESTAMP DEFAULT NOW()
);

-- ── 7. blog_posts ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS blog_posts (
  id          VARCHAR   PRIMARY KEY DEFAULT gen_random_uuid(),
  slug        TEXT      UNIQUE,
  title       TEXT      NOT NULL,
  excerpt     TEXT      DEFAULT '',
  content     TEXT      DEFAULT '',
  category    TEXT      DEFAULT 'Analysis',
  author      TEXT      DEFAULT 'Admin',
  author_id   VARCHAR,
  date        TEXT      NOT NULL,
  read_time   TEXT      DEFAULT '',
  image_url   TEXT      DEFAULT '',
  status      TEXT      DEFAULT 'Draft',
  section     TEXT      DEFAULT 'blog',
  summary     TEXT      DEFAULT '',
  video_url   TEXT      DEFAULT '',
  signal_data JSONB,
  author_data JSONB,
  created_at  TIMESTAMP DEFAULT NOW(),
  updated_at  TIMESTAMP DEFAULT NOW()
);

-- ── 8. blog_comments ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS blog_comments (
  id         VARCHAR   PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id    VARCHAR   NOT NULL REFERENCES blog_posts(id) ON DELETE CASCADE,
  name       TEXT      NOT NULL,
  message    TEXT      NOT NULL,
  reply      TEXT,
  replied_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW()
);

-- ── 9. page_views ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS page_views (
  id               VARCHAR   PRIMARY KEY DEFAULT gen_random_uuid(),
  page             TEXT      NOT NULL,
  session_id       TEXT,
  duration_seconds INTEGER,
  ip_address       TEXT,
  referrer_source  TEXT,
  page_section     TEXT,
  country          TEXT,
  country_code     TEXT,
  viewed_at        TIMESTAMP DEFAULT NOW()
);

-- ── 10. admin_access_logs ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS admin_access_logs (
  id           VARCHAR   PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      VARCHAR,
  email        TEXT,
  ip           TEXT      NOT NULL,
  country      TEXT,
  country_code TEXT,
  region       TEXT,
  city         TEXT,
  isp          TEXT,
  accessed_at  TIMESTAMP DEFAULT NOW()
);

-- ── 11. price_alerts ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS price_alerts (
  id            VARCHAR      PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       VARCHAR      NOT NULL,
  symbol        TEXT         NOT NULL,
  asset_class   TEXT         NOT NULL DEFAULT 'forex',
  target_price  DECIMAL(15,8) NOT NULL,
  direction     TEXT         NOT NULL,
  proximity_pct DECIMAL(5,3) DEFAULT 0,
  is_triggered  BOOLEAN      DEFAULT FALSE,
  triggered_at  TIMESTAMP,
  created_at    TIMESTAMP    DEFAULT NOW()
);

-- ── 12. trading_sessions — add broker_timezone if missing ────────────────────
ALTER TABLE trading_sessions ADD COLUMN IF NOT EXISTS broker_timezone INTEGER DEFAULT 2;

-- ── 13. copy-trading tables (copy_masters / copy_followers + copy-v2) ─────────
-- Prod migrates via THIS file, NOT `drizzle-kit push`, so any copy column/table
-- added after the original push was never created. copy_masters/copy_followers
-- exist but lack newer columns (e.g. broker_account_id → error 42703); the
-- copy-v2 tables may not exist at all. Create-if-missing + add-every-column.

CREATE TABLE IF NOT EXISTS copy_masters (
  id                VARCHAR   PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           VARCHAR,
  account_id        VARCHAR,
  broker_account_id VARCHAR,
  source_type       TEXT,
  strategy_name     TEXT,
  description       TEXT,
  trading_style     TEXT,
  primary_market    TEXT,
  is_public         BOOLEAN   DEFAULT FALSE,   -- private until its owner publishes it (2026-09-29)
  require_approval  BOOLEAN   DEFAULT FALSE,
  show_open_trades  BOOLEAN   DEFAULT TRUE,
  is_active         BOOLEAN   DEFAULT FALSE,
  created_at        TIMESTAMP DEFAULT NOW(),
  updated_at        TIMESTAMP DEFAULT NOW()
);
ALTER TABLE copy_masters ADD COLUMN IF NOT EXISTS account_id        VARCHAR;
ALTER TABLE copy_masters ADD COLUMN IF NOT EXISTS broker_account_id VARCHAR;
ALTER TABLE copy_masters ADD COLUMN IF NOT EXISTS source_type       TEXT;
ALTER TABLE copy_masters ADD COLUMN IF NOT EXISTS strategy_name     TEXT;
ALTER TABLE copy_masters ADD COLUMN IF NOT EXISTS description       TEXT;
ALTER TABLE copy_masters ADD COLUMN IF NOT EXISTS trading_style     TEXT;
ALTER TABLE copy_masters ADD COLUMN IF NOT EXISTS primary_market    TEXT;
ALTER TABLE copy_masters ADD COLUMN IF NOT EXISTS is_public         BOOLEAN DEFAULT FALSE;
-- ⚠ AND THE DEFAULT ON A COLUMN THAT ALREADY EXISTS. `ADD COLUMN IF NOT EXISTS` does NOTHING at all
-- when the column is already there, so the line above cannot change production's default — it has
-- been TRUE since the table was made. Without this statement the flip would ship, pass every test,
-- and leave the live database still publishing by default.
--
-- HIS RULING, 2026-09-29: "Every ctrader account added by a logged in user remains private by
-- default until the user sets it to public."
--
-- ONLY THE DEFAULT CHANGES. No existing row is touched: an account somebody deliberately published
-- stays published, which is theirs to decide, not this migration's.
ALTER TABLE copy_masters ALTER COLUMN is_public SET DEFAULT FALSE;
ALTER TABLE copy_masters ADD COLUMN IF NOT EXISTS require_approval  BOOLEAN DEFAULT FALSE;
ALTER TABLE copy_masters ADD COLUMN IF NOT EXISTS show_open_trades  BOOLEAN DEFAULT TRUE;
ALTER TABLE copy_masters ADD COLUMN IF NOT EXISTS is_active         BOOLEAN DEFAULT FALSE;
ALTER TABLE copy_masters ADD COLUMN IF NOT EXISTS created_at        TIMESTAMP DEFAULT NOW();
ALTER TABLE copy_masters ADD COLUMN IF NOT EXISTS updated_at        TIMESTAMP DEFAULT NOW();
-- Provider profile metadata (marketplace card + wizard Strategy/Limits/Notify steps)
ALTER TABLE copy_masters ADD COLUMN IF NOT EXISTS max_lot_size         DECIMAL(8,2);
ALTER TABLE copy_masters ADD COLUMN IF NOT EXISTS prov_max_open_trades INTEGER;
ALTER TABLE copy_masters ADD COLUMN IF NOT EXISTS typical_sl           INTEGER;
ALTER TABLE copy_masters ADD COLUMN IF NOT EXISTS typical_tp           INTEGER;
ALTER TABLE copy_masters ADD COLUMN IF NOT EXISTS typical_symbols      TEXT[];
ALTER TABLE copy_masters ADD COLUMN IF NOT EXISTS allowed_sessions     TEXT[];
ALTER TABLE copy_masters ADD COLUMN IF NOT EXISTS notif_email          TEXT;
ALTER TABLE copy_masters ADD COLUMN IF NOT EXISTS notif_prefs          JSONB;

CREATE TABLE IF NOT EXISTS copy_followers (
  id                VARCHAR   PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           VARCHAR,
  account_id        VARCHAR,
  broker_account_id VARCHAR,
  master_id         VARCHAR,
  lot_mode          TEXT          DEFAULT 'mult',
  lot_multiplier    DECIMAL(6,2)  DEFAULT 1.0,
  fixed_lot         DECIMAL(8,2),
  risk_percent      DECIMAL(5,2)  DEFAULT 1.0,
  direction         TEXT          DEFAULT 'same',
  symbol_whitelist  TEXT[],
  symbol_blacklist  TEXT[],
  max_open_trades   INTEGER   DEFAULT 10,
  trade_delay_sec   INTEGER   DEFAULT 0,
  pause_inactive    BOOLEAN   DEFAULT TRUE,
  pause_on_dd       BOOLEAN   DEFAULT TRUE,
  session_filter    BOOLEAN   DEFAULT FALSE,
  active_sessions   TEXT[],
  max_dd_percent    DECIMAL(5,2),
  max_daily_loss    DECIMAL(10,2),
  notif_chat_id     TEXT,
  notif_disconnect  BOOLEAN   DEFAULT TRUE,
  notif_exec_fail   BOOLEAN   DEFAULT TRUE,
  notif_dd_warn     BOOLEAN   DEFAULT TRUE,
  notif_daily_warn  BOOLEAN   DEFAULT TRUE,
  is_active         BOOLEAN   DEFAULT FALSE,
  risk_accepted     BOOLEAN   DEFAULT FALSE,
  deployed_at       TIMESTAMP,
  created_at        TIMESTAMP DEFAULT NOW(),
  updated_at        TIMESTAMP DEFAULT NOW()
);
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS account_id        VARCHAR;
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS broker_account_id VARCHAR;
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS master_id         VARCHAR;
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS lot_mode          TEXT DEFAULT 'mult';
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS lot_multiplier    DECIMAL(6,2) DEFAULT 1.0;
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS fixed_lot         DECIMAL(8,2);
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS risk_percent      DECIMAL(5,2) DEFAULT 1.0;
-- RISK PER TRADE: 1% unless set, never above 3% (his rule, 15 Nov 2026 — "Every existing follower
-- default risk is 1% but they cant reset it to more than 3%"). Existing rows are brought inside the
-- range first, then the database itself refuses anything outside it. Safe to re-run.
UPDATE copy_followers SET risk_percent = 1.0 WHERE risk_percent IS NULL OR risk_percent <= 0;
UPDATE copy_followers SET risk_percent = 3.0 WHERE risk_percent > 3;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'copy_followers_risk_percent_max3') THEN
    ALTER TABLE copy_followers ADD CONSTRAINT copy_followers_risk_percent_max3
      CHECK (risk_percent IS NULL OR (risk_percent > 0 AND risk_percent <= 3));
  END IF;
END $$;
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS direction         TEXT DEFAULT 'same';
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS symbol_whitelist  TEXT[];
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS symbol_blacklist  TEXT[];
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS max_open_trades   INTEGER DEFAULT 10;
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS trade_delay_sec   INTEGER DEFAULT 0;
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS pause_inactive    BOOLEAN DEFAULT TRUE;
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS pause_on_dd       BOOLEAN DEFAULT TRUE;
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS session_filter    BOOLEAN DEFAULT FALSE;
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS active_sessions   TEXT[];
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS max_dd_percent    DECIMAL(5,2);
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS max_daily_loss    DECIMAL(10,2);
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS notif_chat_id     TEXT;
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS notif_disconnect  BOOLEAN DEFAULT TRUE;
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS notif_exec_fail   BOOLEAN DEFAULT TRUE;
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS notif_dd_warn     BOOLEAN DEFAULT TRUE;
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS notif_daily_warn  BOOLEAN DEFAULT TRUE;
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS is_active         BOOLEAN DEFAULT FALSE;
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS risk_accepted     BOOLEAN DEFAULT FALSE;
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS deployed_at       TIMESTAMP;
-- When the user dropped this relationship (2026-09-29). NULL = live. Set = retired: shown in no list,
-- copies nothing, but its trades and audit lines survive. NOT the same as is_active=false, which means
-- PAUSED and is still set by the engine's drawdown auto-pause. THIS FILE IS PROD'S ONLY SCHEMA PATH.
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS dropped_at        TIMESTAMP;
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS created_at        TIMESTAMP DEFAULT NOW();
ALTER TABLE copy_followers ADD COLUMN IF NOT EXISTS updated_at        TIMESTAMP DEFAULT NOW();

CREATE TABLE IF NOT EXISTS telegram_signal_sources (
  id                VARCHAR   PRIMARY KEY DEFAULT gen_random_uuid(),
  master_id         VARCHAR,
  bot_token_enc     TEXT,
  phone_number      TEXT,
  api_id            TEXT,
  api_hash_enc      TEXT,
  channel_name      TEXT,
  channel_type      TEXT,
  multi_channel     BOOLEAN   DEFAULT FALSE,
  filter_sender     TEXT,
  entry_keyword     TEXT,
  sl_keyword        TEXT,
  tp_keyword        TEXT,
  symbol_keyword    TEXT,
  execute_no_sl     BOOLEAN   DEFAULT FALSE,
  execute_no_tp     BOOLEAN   DEFAULT TRUE,
  use_first_tp_only BOOLEAN   DEFAULT TRUE,
  auto_update       BOOLEAN   DEFAULT FALSE,
  is_active         BOOLEAN   DEFAULT FALSE,
  session_file      TEXT,
  created_at        TIMESTAMP DEFAULT NOW(),
  updated_at        TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS telegram_user_sessions (
  id              VARCHAR   PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         VARCHAR   NOT NULL,
  phone_number    TEXT,
  session_enc     TEXT,
  phone_code_hash TEXT,
  status          TEXT      DEFAULT 'pending',
  last_error      TEXT,
  is_active       BOOLEAN   DEFAULT FALSE,
  created_at      TIMESTAMP DEFAULT NOW(),
  updated_at      TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS copy_trades_master (
  id           VARCHAR   PRIMARY KEY DEFAULT gen_random_uuid(),
  master_id    VARCHAR,
  external_id  TEXT      NOT NULL,
  source       TEXT      NOT NULL,
  symbol       TEXT      NOT NULL,
  action       TEXT      NOT NULL,
  event_type   TEXT      NOT NULL,
  volume       DECIMAL(10,2),
  entry_price  DECIMAL(12,5),
  stop_loss    DECIMAL(12,5),
  take_profit  DECIMAL(12,5),
  closed_price DECIMAL(12,5),
  raw_payload  JSONB,
  status       TEXT      DEFAULT 'pending',
  created_at   TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS copy_trades_follower (
  id              VARCHAR   PRIMARY KEY DEFAULT gen_random_uuid(),
  master_trade_id VARCHAR,
  follower_id     VARCHAR,
  external_id     TEXT,
  symbol          TEXT      NOT NULL,
  action          TEXT      NOT NULL,
  event_type      TEXT      NOT NULL,
  volume          DECIMAL(10,2),
  entry_price     DECIMAL(12,5),
  stop_loss       DECIMAL(12,5),
  take_profit     DECIMAL(12,5),
  closed_price    DECIMAL(12,5),
  status          TEXT      DEFAULT 'pending',
  error_message   TEXT,
  retry_count     INTEGER   DEFAULT 0,
  executed_at     TIMESTAMP,
  created_at      TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS copy_execution_logs (
  id          VARCHAR   PRIMARY KEY DEFAULT gen_random_uuid(),
  follower_id VARCHAR,
  trade_id    VARCHAR,
  level       TEXT      NOT NULL,
  event       TEXT      NOT NULL,
  message     TEXT      NOT NULL,
  metadata    JSONB,
  created_at  TIMESTAMP DEFAULT NOW()
);

-- ── ctrader_usage (22 Nov 2026) ───────────────────────────────────────────────
-- ONE row per program that talks to cTrader (web, signal, copier), rewritten every 30 s: how many cTrader connections
-- it holds, its own limit, and how many accounts ride on them. All three share ONE cTrader app, so the admin capacity
-- page adds these up against the app's connection ceiling. A row older than 2 minutes is a program that stopped.
CREATE TABLE IF NOT EXISTS ctrader_usage (
  process     TEXT        PRIMARY KEY,
  held        INTEGER     NOT NULL DEFAULT 0,
  max_held    INTEGER     NOT NULL DEFAULT 0,
  accounts    INTEGER     NOT NULL DEFAULT 0,
  detail      JSONB,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ── copy_jobs (21 Nov 2026) ───────────────────────────────────────────────────
-- One row per follower per master event, written BEFORE the copy is sent (copy_platform/jobs.py), so a crash
-- part-way through a fan-out is finished at the next start-up instead of silently losing the remaining followers.
CREATE TABLE IF NOT EXISTS copy_jobs (
  id              VARCHAR   PRIMARY KEY DEFAULT gen_random_uuid(),
  master_id       VARCHAR,
  master_trade_id VARCHAR,
  follower_id     VARCHAR,
  event_type      TEXT,
  event           JSONB,
  status          TEXT      DEFAULT 'pending',
  attempts        INTEGER   DEFAULT 0,
  error           TEXT,
  created_at      TIMESTAMP DEFAULT NOW(),
  started_at      TIMESTAMP,
  finished_at     TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_copy_jobs_unfinished ON copy_jobs (status, created_at);

-- THE MASTER'S BOOK (22 Nov 2026, `copy_platform/master_book.py`): what each master holds — open trades with size,
-- stop and target, and resting entry orders — remembered across a restart, so every change made while the copier was
-- down reaches the followers (it used to reload each master silently). One row per master, rewritten as events arrive.
CREATE TABLE IF NOT EXISTS copy_master_book (
  master_id  VARCHAR   PRIMARY KEY,
  book       JSONB     NOT NULL,
  updated_at TIMESTAMP DEFAULT NOW()
);
-- The delay of each copy by the broker's own clock at both ends (plan step 9, 21 Nov 2026).
ALTER TABLE copy_jobs ADD COLUMN IF NOT EXISTS master_ms   BIGINT;
ALTER TABLE copy_jobs ADD COLUMN IF NOT EXISTS follower_ms BIGINT;
ALTER TABLE copy_jobs ADD COLUMN IF NOT EXISTS delay_ms    INTEGER;

-- ── PIX OPTIONS LEVELS (23 Nov 2026, docs/options-levels.md) ─────────────────────────────────────────────────────────
-- His order: "you scrape data from both platforms and store in the database" (Investing.com's overnight options table —
-- the Sentry panel it embeds — and Barchart's). One row per source × market × run; the engine maps a run, then DELETES
-- its rows (his rule 23 Nov: scraped data is only for mapping and calculations), and keeps the day's levels in
-- options_levels with what happened to each.
CREATE TABLE IF NOT EXISTS options_snapshots (
  id        VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id    VARCHAR NOT NULL,
  slot      TEXT,
  source    TEXT NOT NULL,
  market    TEXT NOT NULL,
  taken_at  TIMESTAMPTZ DEFAULT NOW(),
  expiry    TEXT,
  spot      DOUBLE PRECISION,
  futures   DOUBLE PRECISION,
  rows      JSONB NOT NULL,
  picks     JSONB
);
-- `mapped_at` and its index existed for one deploy (23 Nov): rows are now deleted once mapped, so neither is needed.
DROP INDEX IF EXISTS idx_options_snapshots_unmapped;
ALTER TABLE options_snapshots DROP COLUMN IF EXISTS mapped_at;
CREATE INDEX IF NOT EXISTS idx_options_snapshots_taken ON options_snapshots (taken_at);
CREATE TABLE IF NOT EXISTS options_levels (
  id         VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id     VARCHAR NOT NULL,
  slot       TEXT,
  market     TEXT NOT NULL,
  mapped_at  TIMESTAMPTZ NOT NULL,
  label      TEXT,
  side       TEXT,
  level      DOUBLE PRECISION NOT NULL,
  grade      TEXT,
  qualified  BOOLEAN,
  sweep      BOOLEAN,
  detail     JSONB,
  status     TEXT NOT NULL DEFAULT 'watching',
  status_at  TIMESTAMPTZ,
  signal_id  VARCHAR
);
CREATE INDEX IF NOT EXISTS idx_options_levels_market_status ON options_levels (market, status);

-- ── copy_engine_heartbeat ─────────────────────────────────────────────────────
-- Single row the Python copy engine UPSERTs every load cycle (~60s); the API reads
-- it (GET /api/copy/engine-status) to report whether the engine is actually alive.
CREATE TABLE IF NOT EXISTS copy_engine_heartbeat (
  id        INTEGER     PRIMARY KEY DEFAULT 1,
  beat_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  masters   INTEGER     DEFAULT 0,
  providers INTEGER     DEFAULT 0,
  CONSTRAINT copy_engine_heartbeat_single CHECK (id = 1)
);
INSERT INTO copy_engine_heartbeat (id) VALUES (1) ON CONFLICT DO NOTHING;

-- ── user_profiles ─────────────────────────────────────────────────────────────
-- leaderboard_hidden: lets admins hide a trader from the public leaderboard.
-- Added here so the leaderboard routes no longer need a per-request ALTER guard.
ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS leaderboard_hidden BOOLEAN DEFAULT false;
-- leaderboard_opt_in: the TRADER'S OWN switch (Settings > Privacy & sharing), 2026-11-15.
-- His ruling: nobody is on the public board until they switch it on, so it defaults to false and
-- existing rows are NOT back-filled. Kept apart from leaderboard_hidden (the admin's) so a trader
-- an admin removed cannot put themselves back by flipping their own switch.
ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS leaderboard_opt_in BOOLEAN DEFAULT false;
-- banned_at: timestamp when user was banned (null if not banned)
ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS banned_at TIMESTAMP;
-- ban_reason: reason provided by admin when banning
ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS ban_reason TEXT;

-- ── trading_signals — THE WHOLE TABLE, as `shared/schema.ts` defines it (added 2026-11-19) ──────
-- WHY. This file never created this table — it only ADDED two columns to it. On the new server the
-- database started EMPTY, so the table was made by the Python engine's own shorter definition
-- (`signal_platform/storage/models.py`, `create_all`): 27 of the schema's 47 columns. Every web read
-- (`db.select().from(tradingSignals)`) then asked for `interest_rate_diff_score` and failed with
-- 42703 — the Assets page got a 500 on every load and showed "no confirmed entries" for weeks.
-- The CREATE makes a fresh database whole whichever side starts first; the ADD COLUMNs below repair
-- a table that already exists short. All are nullable, so adding them changes no existing row.
-- `signal_platform/tests/test_signal_columns.py` fails if a schema column is missing from this file.
-- Only id / symbol / type are required (NOT NULL) — the same as the engine's own table, which is what
-- writes these rows; stricter rules here would refuse an engine insert on a fresh database only.
CREATE TABLE IF NOT EXISTS trading_signals (
  id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
  symbol TEXT NOT NULL,
  asset_class TEXT,
  type TEXT NOT NULL,
  strategy TEXT,
  entry_price NUMERIC(12,5),
  stop_loss NUMERIC(12,5),
  take_profit NUMERIC(12,5),
  risk_reward_ratio NUMERIC(5,2),
  primary_timeframe TEXT,
  confirmation_timeframe TEXT,
  execution_timeframe TEXT,
  overall_confidence INTEGER,
  smc_score NUMERIC(5,2),
  liquidity_sweep BOOLEAN DEFAULT false,
  smc_factors TEXT[],
  trend_direction TEXT,
  technical_reasons TEXT[],
  market_context TEXT,
  status TEXT DEFAULT 'active',
  expires_at TIMESTAMP,
  executed_at TIMESTAMP,
  invalidated_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT now(),
  updated_at TIMESTAMP DEFAULT now()
);
ALTER TABLE trading_signals ADD COLUMN IF NOT EXISTS interest_rate_diff_score NUMERIC(5,2);
ALTER TABLE trading_signals ADD COLUMN IF NOT EXISTS interest_rate_diff_value NUMERIC(5,2);
ALTER TABLE trading_signals ADD COLUMN IF NOT EXISTS interest_rate_notes TEXT;
ALTER TABLE trading_signals ADD COLUMN IF NOT EXISTS inflation_impact_score NUMERIC(5,2);
ALTER TABLE trading_signals ADD COLUMN IF NOT EXISTS inflation_differential NUMERIC(5,2);
ALTER TABLE trading_signals ADD COLUMN IF NOT EXISTS inflation_notes TEXT;
ALTER TABLE trading_signals ADD COLUMN IF NOT EXISTS trend_score NUMERIC(5,2);
ALTER TABLE trading_signals ADD COLUMN IF NOT EXISTS trend_strength TEXT;
ALTER TABLE trading_signals ADD COLUMN IF NOT EXISTS trend_timeframes TEXT[];
ALTER TABLE trading_signals ADD COLUMN IF NOT EXISTS institutional_candle_detected BOOLEAN DEFAULT false;
ALTER TABLE trading_signals ADD COLUMN IF NOT EXISTS institutional_candle_data JSONB;
ALTER TABLE trading_signals ADD COLUMN IF NOT EXISTS order_block_type TEXT;
ALTER TABLE trading_signals ADD COLUMN IF NOT EXISTS order_block_level NUMERIC(12,5);
ALTER TABLE trading_signals ADD COLUMN IF NOT EXISTS fvg_detected BOOLEAN DEFAULT false;
ALTER TABLE trading_signals ADD COLUMN IF NOT EXISTS fvg_level NUMERIC(12,5);
ALTER TABLE trading_signals ADD COLUMN IF NOT EXISTS liquidity_sweep_level NUMERIC(12,5);
ALTER TABLE trading_signals ADD COLUMN IF NOT EXISTS breaker_block_detected BOOLEAN DEFAULT false;
ALTER TABLE trading_signals ADD COLUMN IF NOT EXISTS boc_choch_detected TEXT;
ALTER TABLE trading_signals ADD COLUMN IF NOT EXISTS strength TEXT;
ALTER TABLE trading_signals ADD COLUMN IF NOT EXISTS zones_tested INTEGER DEFAULT 0;

-- ── trading_signals — pending-entry lifecycle ────────────────────────────────
-- triggered_at: when the ENTRY actually filled (stop-entry strategies fire an ORDER,
-- not a position). NULL = still pending — the monitor must not score TP/SL touches
-- as wins/losses for a trade that never opened. Added 2026-07-22.
ALTER TABLE trading_signals ADD COLUMN IF NOT EXISTS triggered_at TIMESTAMP;

-- levels_adopted_at: when HE moved this order's entry or stop at the broker by hand and the
-- platform took his number as its own. Added 2026-11-08 for his ask — *"Im asking seeing the trade
-- visually in pepperstone when it is placed so that i can adjust SL manually"* — and then
-- *"Does it also detect when i moved the entry price to a different entry price?"*
--
-- ⚠ IT EXISTS TO STOP A FALSE FILL IN THE PAST. The monitor is stateless and replays EVERY candle
-- since `created_at` on every poll (`monitor/signal_monitor.py`: `start = _epoch(row.created_at)`).
-- Adopt a new entry without this and the next poll re-judges OLD bars against it — a bar from
-- before he moved anything can touch the new level and stamp `triggered_at` for a fill that never
-- happened, which is exactly the systematic error the pending/triggered split exists to remove.
-- With it, the replay for an adopted signal starts at the moment of adoption instead.
ALTER TABLE trading_signals ADD COLUMN IF NOT EXISTS levels_adopted_at TIMESTAMP;

-- ── Signal platform observability ────────────────────────────────────────────
-- Added 2026-07-27. A VIX.1 signal was built, validated and saved at 11:17 UTC and never reached
-- Telegram; the container restarted before anyone looked and took every log line with it, so "where
-- did it die?" could not be answered at all. stdout cannot survive a restart. These tables can.

-- One row per stage transition: built → validated → saved → dispatched → delivered, or dropped.
-- signal_id is nullable BY DESIGN: the most valuable events happen before the signal row exists.
CREATE TABLE IF NOT EXISTS signal_events (
  id         VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
  signal_id  VARCHAR,
  strategy   TEXT      NOT NULL,
  symbol     TEXT      NOT NULL,
  stage      TEXT      NOT NULL,
  detail     TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS signal_events_created_idx ON signal_events (created_at);
CREATE INDEX IF NOT EXISTS signal_events_signal_idx  ON signal_events (signal_id);
CREATE INDEX IF NOT EXISTS signal_events_lookup_idx  ON signal_events (strategy, symbol, created_at);

-- Single row, rewritten every scan. Its age at boot IS the downtime measurement.
CREATE TABLE IF NOT EXISTS platform_heartbeat (
  id      INTEGER   PRIMARY KEY DEFAULT 1,
  beat_at TIMESTAMP NOT NULL DEFAULT NOW(),
  scans   INTEGER   DEFAULT 0,
  CONSTRAINT platform_heartbeat_single CHECK (id = 1)
);
INSERT INTO platform_heartbeat (id) VALUES (1) ON CONFLICT DO NOTHING;
-- How long the tick that wrote the beat took. Added 2026-08-20 — nothing measured the scan loop's
-- duration, so a slow tick was invisible. ALTER, not a column in the CREATE above: the table already
-- exists in prod and CREATE TABLE IF NOT EXISTS would skip it silently.
ALTER TABLE platform_heartbeat ADD COLUMN IF NOT EXISTS last_tick_ms INTEGER;

-- One row per detected outage: "was the platform even up when that candle closed?"
CREATE TABLE IF NOT EXISTS platform_downtime (
  id          VARCHAR   PRIMARY KEY DEFAULT gen_random_uuid(),
  down_from   TIMESTAMP NOT NULL,
  down_to     TIMESTAMP NOT NULL,
  seconds     INTEGER   NOT NULL,
  note        TEXT,
  detected_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS platform_downtime_from_idx ON platform_downtime (down_from);

-- ── trading_signals — one active signal per strategy+symbol+direction ────────
-- Added 2026-07-27. validation/signal_validator.py has always intended this invariant ("a strategy
-- cannot duplicate itself"), but enforced it ONLY in an in-memory set. On 27 Jul that set lost its
-- reservation and two `vix1 EUR/USD sell` rows went active simultaneously — the second was the worse
-- setup and it was the one delivered. An in-memory guard cannot survive a restart, a race or a second
-- process; a database constraint survives all three. Enforce the invariant where the data lives.

-- The index cannot be created while duplicates exist, so resolve them first: keep the NEWEST active
-- row per key and expire the rest. Expiring here is deliberately SILENT — a plain status change,
-- emitting no SIGNAL_CLOSED event, so no "trade closed" card is sent for a signal the user may never
-- have received in the first place (which is exactly the 11:17 case).
WITH ranked AS (
  SELECT id, ROW_NUMBER() OVER (
           PARTITION BY strategy, symbol, type ORDER BY created_at DESC
         ) AS rn
    FROM trading_signals
   WHERE status = 'active'
)
UPDATE trading_signals ts
   SET status = 'expired',
       invalidated_at = COALESCE(ts.invalidated_at, NOW())
  FROM ranked r
 WHERE ts.id = r.id AND r.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS trading_signals_one_active_per_key
    ON trading_signals (strategy, symbol, type)
 WHERE status = 'active';

-- Watch heads-ups ("zone mitigated, watching for a reaction") are persisted as status='watching'
-- so the Assets panel can show what is being watched for entry. They re-fire on every return visit
-- by design, so without this they would accumulate a row per visit. Separate from the 'active'
-- index above on purpose: a heads-up must never occupy the keyspace a real entry needs, and the two
-- partial indexes cannot see each other.
CREATE UNIQUE INDEX IF NOT EXISTS trading_signals_one_watching_per_key
    ON trading_signals (strategy, symbol, type)
 WHERE status = 'watching';

-- ── Auto-journaling: durable records + the risk as it was TAKEN ──────────────
-- Added 2026-09-02. Three problems, one migration:
--
--   1. The container log is wiped by every deploy, so a post-mortem has nothing to read. His words:
--      "I dont want to here that we redeployed and the memory was wiped so we cant know what
--      happened." `signal_events` already solved this for signals; `sync_events` is its counterpart
--      for broker sync and auto-journaling, which had no durable trace at all.
--   2. Autotrade's placements lived in a Python dict and died on restart, losing the pending fill
--      report and the only link from a broker order back to its signal.
--   3. `synced_trades.stop_loss` is the stop the position had when it CLOSED — after the ladder
--      moved it. A trade taken to breakeven therefore recorded a risk of ZERO and the journal showed
--      no R at all. The original stop comes from the broker's entry order instead.

CREATE TABLE IF NOT EXISTS sync_events (
  id                VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
  broker_account_id VARCHAR,
  external_id       TEXT,
  symbol            TEXT,
  stage             TEXT      NOT NULL,
  detail            TEXT,
  created_at        TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS sync_events_created_idx  ON sync_events (created_at);
CREATE INDEX IF NOT EXISTS sync_events_account_idx  ON sync_events (broker_account_id, created_at);
CREATE INDEX IF NOT EXISTS sync_events_external_idx ON sync_events (external_id);

CREATE TABLE IF NOT EXISTS autotrade_orders (
  id          VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    TEXT      NOT NULL,
  signal_id   VARCHAR,
  strategy    TEXT,
  symbol      TEXT      NOT NULL,
  side        TEXT      NOT NULL,
  entry_price NUMERIC(12,5),
  stop_loss   NUMERIC(12,5),
  take_profit NUMERIC(12,5),
  lots        NUMERIC(10,5),
  volume      INTEGER,
  stop_pips   NUMERIC(10,2),
  placed_at   TIMESTAMP NOT NULL DEFAULT NOW(),
  filled_at   TIMESTAMP,
  fill_price  NUMERIC(12,5),
  status      TEXT      DEFAULT 'placed'
);
CREATE INDEX IF NOT EXISTS autotrade_orders_order_idx  ON autotrade_orders (order_id);
CREATE INDEX IF NOT EXISTS autotrade_orders_placed_idx ON autotrade_orders (placed_at);
CREATE INDEX IF NOT EXISTS autotrade_orders_status_idx ON autotrade_orders (status);
-- The spread a waiting order's levels were built with, so the order can follow it (15 Nov 2026).
ALTER TABLE autotrade_orders ADD COLUMN IF NOT EXISTS spread_used NUMERIC(12,5);

ALTER TABLE synced_trades ADD COLUMN IF NOT EXISTS entry_order_id       TEXT;
ALTER TABLE synced_trades ADD COLUMN IF NOT EXISTS order_type           TEXT;
ALTER TABLE synced_trades ADD COLUMN IF NOT EXISTS position_id          TEXT;
ALTER TABLE synced_trades ADD COLUMN IF NOT EXISTS mae                  NUMERIC(10,2);
ALTER TABLE synced_trades ADD COLUMN IF NOT EXISTS mfe                  NUMERIC(10,2);
ALTER TABLE synced_trades ADD COLUMN IF NOT EXISTS mae_mfe_source       TEXT;
ALTER TABLE synced_trades ADD COLUMN IF NOT EXISTS original_stop_loss   NUMERIC(12,5);
ALTER TABLE synced_trades ADD COLUMN IF NOT EXISTS original_take_profit NUMERIC(12,5);

-- ── HE DELETED THE JOURNAL ENTRY ON PURPOSE — REMEMBER IT (2026-10-04) ───────────────────────────
-- His report: "I try deleting trades from my synced account and it keeps getting rerecorded." The
-- delete route cleared `journal_entry_id` deliberately, the sweep then saw a stored trade with no
-- entry and wrote a fresh one, and nothing anywhere recorded that the absence was his decision.
-- NULL means "never deleted", so every existing row keeps exactly today's behaviour.
ALTER TABLE synced_trades ADD COLUMN IF NOT EXISTS journal_deleted_at   TIMESTAMP;

-- Read time is worked out from the article (shared/readingTime.ts), never assumed. This column
-- defaulted to '5 min', which is why every published post claimed about five minutes regardless of
-- length. Dropping the default only affects rows inserted WITHOUT a read time; existing rows keep
-- whatever they hold, and are the author's to correct.
ALTER TABLE blog_posts ALTER COLUMN read_time SET DEFAULT '';

-- Scheduled publishing. A post with a publish_at in the future stays 'Scheduled' until the sweep in
-- server/lib/backgroundServices.ts reaches that time and flips it to 'Published'.
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS publish_at TIMESTAMP;
CREATE INDEX IF NOT EXISTS idx_blog_posts_publish_at ON blog_posts (publish_at) WHERE publish_at IS NOT NULL;

-- Per-article switches for the comment thread and the share buttons. Default TRUE so every post
-- that existed before keeps behaving exactly as it did.
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS allow_comments BOOLEAN DEFAULT TRUE;
ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS allow_sharing  BOOLEAN DEFAULT TRUE;

-- ── ONE ROW PER BROKER TRADE — the database now refuses a duplicate ──────────
-- Added 2026-09-29. See docs/OPEN.md D52 and docs/ctrader-scaling.md Step 2.
--
-- shared/schema.ts CLAIMED "externalId + brokerAccountId is a unique pair" and NOTHING enforced it.
-- The only guard was a look-then-insert in brokerSyncService.ts:134 — ask whether the trade exists,
-- then insert if it did not. Two writers can sit in the gap between those two moments, and there are
-- now exactly two: the live cTrader feed and the 15-minute sweep, whose loop is deliberately not
-- awaited (autoSyncService.ts:262). The claim was true of the DESIGN and false of the DATABASE.
--
-- DUPLICATES MUST GO FIRST or the index cannot be created — same shape as the trading_signals
-- indexes above: collapse, then create.
--
-- WHICH ROW SURVIVES, and the order is the whole point: the JOURNALED row wins, because
-- synced_trades carries journal_entry_id and deleting the journaled row would leave a journal entry
-- whose source is gone. Oldest wins the remaining tie — that is the original, not the copy.
--
-- ⚠ WHAT THIS DELIBERATELY DOES NOT DO: if a duplicate had already been journaled, its journal ENTRY
-- is NOT removed here. Deleting a synced trade does not delete the entry it created, and those
-- entries are visible user data — his call, not this migration's. The notice reports the count so
-- that decision is never silent.
DO $$
DECLARE removed INTEGER;
BEGIN
  WITH ranked AS (
    SELECT id, ROW_NUMBER() OVER (
             PARTITION BY broker_account_id, external_id
             ORDER BY (journal_entry_id IS NOT NULL) DESC, created_at ASC NULLS LAST, id ASC
           ) AS rn
      FROM synced_trades
  )
  DELETE FROM synced_trades st
   USING ranked r
   WHERE st.id = r.id AND r.rn > 1;

  GET DIAGNOSTICS removed = ROW_COUNT;
  IF removed > 0 THEN
    RAISE NOTICE 'synced_trades: removed % duplicate row(s) before adding the uniqueness rule. Any journal entries those rows created STILL EXIST and were not touched.', removed;
  ELSE
    RAISE NOTICE 'synced_trades: no duplicate (broker_account_id, external_id) rows found.';
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS synced_trades_account_external_key
    ON synced_trades (broker_account_id, external_id);

-- ── ONE JOURNAL ENTRY PER BROKER TRADE ──────────────────────────────────────
-- Added 2026-09-30. See docs/OPEN.md D57.
--
-- ONE DEMO TRADE WAS JOURNALED THREE TIMES. Whether a trade had been journaled was answered by reading
-- synced_trades.journal_entry_id -- a pointer FROM the trade TO the entry. The moment that column is
-- null for any reason, every guard in the pipeline agrees the trade has never been journaled and writes
-- another entry. Trade 321984806 was journaled at 21:58, 22:17 and 22:58 on 29 Sep, each pass reporting
-- "it was stored but had no journal entry until now". Nothing compared against the entries that existed,
-- because journal_entries carried NO broker identity at all.
--
-- The entry now names its trade, where nothing that touches the trade can clear it.
ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS synced_trade_id VARCHAR;

-- BACKFILL FROM THE POINTERS THAT ARE STILL INTACT, so existing auto-journaled entries are protected
-- too and not just future ones.
UPDATE journal_entries je
   SET synced_trade_id = st.id
  FROM synced_trades st
 WHERE st.journal_entry_id = je.id
   AND je.synced_trade_id IS NULL;

-- COLLAPSE THE DUPLICATES ALREADY WRITTEN, oldest kept, before the rule can exist.
--
-- The oldest is kept deliberately: it is the one the trade most likely still points at, and the one any
-- edit the user has made will be on. The newer copies are the accidental ones.
DO $$
DECLARE removed INTEGER;
BEGIN
  WITH ranked AS (
    SELECT id, ROW_NUMBER() OVER (
             PARTITION BY synced_trade_id ORDER BY created_at ASC NULLS LAST, id ASC
           ) AS rn
      FROM journal_entries
     WHERE synced_trade_id IS NOT NULL
  )
  DELETE FROM journal_entries je USING ranked r
   WHERE je.id = r.id AND r.rn > 1;

  GET DIAGNOSTICS removed = ROW_COUNT;
  IF removed > 0 THEN
    RAISE NOTICE 'journal_entries: removed % duplicate auto-journaled entry(ies) - one broker trade had been journaled more than once', removed;
  ELSE
    RAISE NOTICE 'journal_entries: no duplicate auto-journaled entries found.';
  END IF;
END $$;

-- AND RE-POINT ANY TRADE whose pointer named a copy that has just been removed, so it is not left
-- looking un-journaled all over again.
UPDATE synced_trades st
   SET journal_entry_id = je.id
  FROM journal_entries je
 WHERE je.synced_trade_id = st.id
   AND (st.journal_entry_id IS NULL OR st.journal_entry_id <> je.id);

-- PARTIAL, because hand-typed entries have no trade and there are many of them; a plain unique index
-- would allow only one such entry in the entire table.
CREATE UNIQUE INDEX IF NOT EXISTS journal_entries_synced_trade_key
    ON journal_entries (synced_trade_id)
 WHERE synced_trade_id IS NOT NULL;


-- ---------------------------------------------------------------------------
-- ONE cTRADER SIGN-IN'S TOKEN, SHARED BY EVERY ACCOUNT IT COVERS   (25 Oct 2026)
--
-- cTrader issues ONE token per sign-in for the whole cTID, and renewing it is
-- single-use: the new pair kills the old one instantly. Storing a separate copy
-- on every broker_accounts row therefore meant the first account to renew
-- invalidated every sibling's copy, and each sibling then erased its own login.
-- Four accounts were lost that way in one morning.
--
-- IT LIVES HERE AS WELL AS IN shared/schema.ts BECAUSE PRODUCTION RUNS THIS FILE
-- at boot (start.sh), not drizzle-kit push. A table added only to the schema file
-- would simply not exist in production.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ctrader_tokens (
    id            VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       VARCHAR NOT NULL,
    app           TEXT NOT NULL DEFAULT 'legacy',
    tokens_enc    TEXT NOT NULL,
    expires_at    TIMESTAMP,
    version       INTEGER NOT NULL DEFAULT 1,
    last_error    TEXT,
    last_error_at TIMESTAMP,
    created_at    TIMESTAMP DEFAULT NOW(),
    updated_at    TIMESTAMP DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ctrader_tokens_user_id_idx ON ctrader_tokens (user_id);

ALTER TABLE broker_accounts ADD COLUMN IF NOT EXISTS ctrader_token_id VARCHAR;

CREATE INDEX IF NOT EXISTS broker_accounts_ctrader_token_idx
    ON broker_accounts (ctrader_token_id) WHERE ctrader_token_id IS NOT NULL;

-- ── ONE SPELLING PER TRADING SESSION (2026-10-26) ────────────────────────────
-- His question: is session recording accurate "in the trade vault and in other datapoints where it
-- is required". It was not. The same session was stored under different names depending on how the
-- trade got in:
--
--   synced cTrader trades   SYDNEY · TOKYO · LONDON · NEW YORK · LONDON/NY OVERLAP
--   the journal form        London · New York · Tokyo · Sydney · Overlap
--   the Trade Vault         free text - whatever was typed
--
-- The per-session win rate groups on the raw stored text (server/python/metrics_calculator.py:836
-- is groups[str(val)]), so a London trade he typed and a London trade from his broker counted as
-- TWO SEPARATE SESSIONS - on Analytics, on the Drawdown loss bars, in the timeframe metrics, and
-- in what the Trader AI was told about his performance.
--
-- ⚠ ONLY THE SPELLINGS LISTED HERE ARE TOUCHED. Anything else is left exactly as it is and shows up
-- in the count below, so an unexpected value is reported rather than silently rewritten.
-- ⚠ IDEMPOTENT: after the first run every WHERE matches nothing. It is keyed on lower(), so it also
-- catches a stray capitalisation rather than only the two known writers' output.
UPDATE journal_entries SET session_name = 'Sydney'
 WHERE lower(trim(session_name)) = 'sydney'          AND session_name <> 'Sydney';
UPDATE journal_entries SET session_name = 'Tokyo'
 WHERE lower(trim(session_name)) IN ('tokyo', 'asian', 'asia') AND session_name <> 'Tokyo';
UPDATE journal_entries SET session_name = 'London'
 WHERE lower(trim(session_name)) IN ('london', 'frankfurt')    AND session_name <> 'London';
UPDATE journal_entries SET session_name = 'New York'
 WHERE lower(trim(session_name)) IN ('new york', 'newyork', 'ny', 'us') AND session_name <> 'New York';
UPDATE journal_entries SET session_name = 'Overlap'
 WHERE lower(trim(session_name)) IN ('overlap', 'london/ny overlap', 'london/ny', 'london/new york')
   AND session_name <> 'Overlap';

-- Say what is LEFT that nobody recognises, so it is a line in the boot log rather than a surprise
-- on the Analytics page.
DO $$
DECLARE odd TEXT;
BEGIN
  SELECT string_agg(DISTINCT session_name, ', ') INTO odd
    FROM journal_entries
   WHERE session_name IS NOT NULL AND trim(session_name) <> ''
     AND session_name NOT IN ('Sydney', 'Tokyo', 'London', 'New York', 'Overlap');
  IF odd IS NOT NULL THEN
    RAISE NOTICE 'session labels not recognised and left untouched: %', odd;
  END IF;
END $$;

-- ── scrape_runs: the calendar rate limiter's memory ─────────────────────────
-- Every attempt to scrape a calendar source, successful or not.
--
-- IT LIVES IN THE DATABASE ON PURPOSE. The counter exists to stop us asking MyFXBook too often, and
-- the likeliest thing on a bad day is the app restarting in a loop. An in-memory counter resets with
-- it, so the brake would be released exactly when it is most needed. Failures are recorded too:
-- `blocked` marks a Cloudflare refusal, which has to slow the NEXT attempt down.
CREATE TABLE IF NOT EXISTS scrape_runs (
  id           VARCHAR      PRIMARY KEY DEFAULT gen_random_uuid(),
  source       TEXT         NOT NULL,
  kind         TEXT         NOT NULL,
  started_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  finished_at  TIMESTAMPTZ,
  ok           BOOLEAN      DEFAULT FALSE,
  blocked      BOOLEAN      DEFAULT FALSE,
  row_count    INTEGER      DEFAULT 0,
  new_count    INTEGER      DEFAULT 0,
  took_ms      INTEGER,
  error        TEXT
);
ALTER TABLE scrape_runs ADD COLUMN IF NOT EXISTS new_count INTEGER DEFAULT 0;
CREATE INDEX IF NOT EXISTS scrape_runs_source_started_idx ON scrape_runs (source, started_at);

-- ── THE TRADING MODE AND DM CONFIRMATIONS (16 Nov 2026) ──────────────────────────────────────────
-- His ask: a switch in the admin panel for autotrade, and a second for "DM confirmation", where each
-- signal autotrade would take is sent to his DM with Confirm / Reject. Only one can be on at a time,
-- so it is ONE value: off | auto | confirm. Seeded 'auto' — autotrade is ON today, so deploying
-- changes nothing until he flips a switch. Replaces the AUTOTRADE_ENABLED environment variable.
CREATE TABLE IF NOT EXISTS platform_settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_by  TEXT
);
INSERT INTO platform_settings (key, value, updated_by) VALUES ('trade_mode', 'auto', 'migration')
  ON CONFLICT (key) DO NOTHING;
-- ENGINE SETTINGS MOVED OFF COOLIFY (19 Nov 2026, `server/lib/engineSettings.ts`). Only ONE needs a row: auto-breakeven
-- is ON in Coolify (AUTO_BREAKEVEN_ENABLED=true) but OFF in the code, so deleting that variable without this row would
-- switch breakeven off. MIN_RR, MIN_CONFIDENCE and SCAN_ENABLED in Coolify equal the code defaults and need nothing.
-- Inserted only if absent, so a value he sets on the admin page is never overwritten by a redeploy.
INSERT INTO platform_settings (key, value, updated_by) VALUES ('auto_breakeven_enabled', 'true', 'migration')
  ON CONFLICT (key) DO NOTHING;

-- One row per signal offered for his confirmation. status: pending -> confirmed | rejected (his press,
-- written by the website server) -> placed | refused | too_late (written by the signal engine), or
-- expired (never answered, its setup over).
CREATE TABLE IF NOT EXISTS trade_confirmations (
  id          VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
  signal_id   VARCHAR,
  strategy    TEXT,
  symbol      TEXT NOT NULL,
  side        TEXT NOT NULL,
  entry_price NUMERIC(12,5),
  stop_loss   NUMERIC(12,5),
  take_profit NUMERIC(12,5),
  lots        NUMERIC(10,5),
  spread_used NUMERIC(12,5),
  status      TEXT NOT NULL DEFAULT 'pending',
  chat_id     TEXT,
  message_id  INTEGER,
  outcome     TEXT,
  created_at  TIMESTAMP NOT NULL DEFAULT NOW(),
  decided_at  TIMESTAMP,
  settled_at  TIMESTAMP
);
CREATE INDEX IF NOT EXISTS trade_confirmations_status_idx ON trade_confirmations (status);
-- A TEST card from the admin page (16 Nov 2026): runs the whole chain, can never reach the placer.
ALTER TABLE trade_confirmations ADD COLUMN IF NOT EXISTS is_test BOOLEAN NOT NULL DEFAULT FALSE;

-- HIS TRADEABLE / UNTRADEABLE PRESS on a momentum-candle announcement (16 Nov 2026). One row per
-- announced candle. status: open -> tradeable | untradeable (his press, by the website server; he may
-- change his mind) -> used (a trade was built from it) | expired (a newer candle, or 24 h).
CREATE TABLE IF NOT EXISTS candle_marks (
  id          VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
  symbol      TEXT NOT NULL,
  bar_time    BIGINT NOT NULL,
  bullish     BOOLEAN NOT NULL,
  status      TEXT NOT NULL DEFAULT 'open',
  chat_id     TEXT,
  message_id  INTEGER,
  signal_id   VARCHAR,
  created_at  TIMESTAMP NOT NULL DEFAULT NOW(),
  decided_at  TIMESTAMP,
  used_at     TIMESTAMP
);
CREATE INDEX IF NOT EXISTS candle_marks_symbol_idx ON candle_marks (symbol, status);

-- HIS ❌ CANCEL TRADE / ✏️ ADJUST SL buttons on the "order placed" / "trade filled" messages (18 Nov 2026).
-- status: offered -> awaiting_price -> pending -> working -> done | failed.
CREATE TABLE IF NOT EXISTS trade_actions (
  id           VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     TEXT,
  position_id  TEXT,
  symbol       TEXT NOT NULL,
  bullish      BOOLEAN NOT NULL,
  kind         TEXT,
  price        DOUBLE PRECISION,
  status       TEXT NOT NULL DEFAULT 'offered',
  chat_id      TEXT,
  message_id   INTEGER,
  prompt_id    INTEGER,
  result       TEXT,
  created_at   TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMP
);
CREATE INDEX IF NOT EXISTS trade_actions_status_idx ON trade_actions (status);

-- HIS /level PRICE WATCHES in the Telegram DM (19 Nov 2026) — see `shared/schema.ts` levelWatches.
-- status: awaiting_level -> new -> watching -> hit -> awaiting_order -> order_pending -> placing -> placed | refused;
--         cancelled at any point before placing.
CREATE TABLE IF NOT EXISTS level_watches (
  id          VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_id     TEXT NOT NULL,
  symbol      TEXT NOT NULL,
  low         DOUBLE PRECISION,
  high        DOUBLE PRECISION,
  side        TEXT,
  status      TEXT NOT NULL DEFAULT 'awaiting_level',
  prompt_id   INTEGER,
  last_price  DOUBLE PRECISION,
  hit_price   DOUBLE PRECISION,
  hit_at      TIMESTAMP,
  order_side  TEXT,
  entry       DOUBLE PRECISION,
  sl          DOUBLE PRECISION,
  tp          DOUBLE PRECISION,
  signal_id   TEXT,
  result      TEXT,
  created_at  TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMP
);
CREATE INDEX IF NOT EXISTS level_watches_status_idx ON level_watches (status);

-- ── B36 REPAIR (16 Nov 2026): signals given a broker price divided by 100,000 ──────────────────────
-- Since 8 Nov the order-reading code divided ORDER prices by 100,000 (they are real prices), so a stop of
-- 210.597 read as 0.00210597, looked hand-moved, and was ADOPTED into the saved signal. This puts back,
-- from what autotrade actually placed (`autotrade_orders`), ONLY a level below 1% of the placed level —
-- a value no real price can have. Idempotent: once repaired, nothing matches. Outcomes the monitor may
-- already have recorded are not rewritten.
DO $$
DECLARE n INTEGER;
BEGIN
  WITH placed AS (
    SELECT DISTINCT ON (signal_id) signal_id, entry_price, stop_loss
      FROM autotrade_orders WHERE signal_id IS NOT NULL ORDER BY signal_id, placed_at DESC)
  UPDATE trading_signals s
     SET entry_price = CASE WHEN s.entry_price < p.entry_price / 100 THEN p.entry_price ELSE s.entry_price END,
         stop_loss   = CASE WHEN s.stop_loss   < p.stop_loss   / 100 THEN p.stop_loss   ELSE s.stop_loss   END,
         levels_adopted_at = NULL
    FROM placed p
   WHERE p.signal_id = s.id
     AND s.levels_adopted_at IS NOT NULL
     AND (s.entry_price < p.entry_price / 100 OR s.stop_loss < p.stop_loss / 100);
  GET DIAGNOSTICS n = ROW_COUNT;
  RAISE NOTICE 'B36 repair: % signal(s) had a 1e5-misread entry/stop put back from the placed order', n;
END $$;

-- ── barchart_snapshots DROPPED (21 Nov 2026) — his rule: the options table is read, the levels are picked, the data is
-- DISCARDED (docs/barchart-levels-plan.md). The table was never written (the scraper was switched off), so nothing is lost.
DROP TABLE IF EXISTS barchart_snapshots;

-- ── Done ─────────────────────────────────────────────────────────────────────
DO $$ BEGIN RAISE NOTICE 'docker-migrate.sql complete'; END $$;
