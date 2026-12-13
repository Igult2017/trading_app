import { sql } from "drizzle-orm";
import { pgTable, text, varchar, timestamp, decimal, doublePrecision, boolean, integer, bigint, jsonb, index, uniqueIndex } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";

// ─────────────────────────────────────────────────────────────────────────────
// COPY TRADING TABLES
// Shares the same PostgreSQL database as the journal. All IDs are UUIDs.
// ─────────────────────────────────────────────────────────────────────────────

/** MT5 / MT4 account credentials (encrypted at rest by the Python service). */
export const copyAccounts = pgTable("copy_accounts", {
  id:           varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId:       varchar("user_id").references(() => users.id),
  nickname:     text("nickname").notNull(),
  platform:     text("platform").notNull(),          // MT4 | MT5 | cTrader | Proprietary
  brokerServer: text("broker_server"),
  loginId:      text("login_id").notNull(),
  passwordEnc:  text("password_enc").notNull(),      // AES-256 encrypted
  role:         text("role").notNull(),              // master | follower | source | target
  isActive:     boolean("is_active").default(true),
  symbolPrefix: text("symbol_prefix"),
  symbolSuffix: text("symbol_suffix"),
  createdAt:    timestamp("created_at").defaultNow(),
  updatedAt:    timestamp("updated_at").defaultNow(),
}, (t) => [
  index("copy_accounts_user_id_idx").on(t.userId),
]);

export const insertCopyAccountSchema = createInsertSchema(copyAccounts).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertCopyAccount = z.infer<typeof insertCopyAccountSchema>;
export type CopyAccount = typeof copyAccounts.$inferSelect;

/** Signal providers / master accounts registered on the platform. */
export const copyMasters = pgTable("copy_masters", {
  id:               varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId:           varchar("user_id").references(() => users.id),
  accountId:        varchar("account_id").references(() => copyAccounts.id),
  brokerAccountId:  varchar("broker_account_id"),   // FK → broker_accounts.id (plain varchar — defined later in schema)
  sourceType:       text("source_type").notNull(),   // mt5 | telegram | ctrader | binance | bybit | bitget | coinbase
  strategyName:     text("strategy_name"),
  description:      text("description"),
  tradingStyle:     text("trading_style"),           // scalp | intraday | swing | position | hft
  primaryMarket:    text("primary_market"),          // fx | crypto | stocks | commodities | mixed
  /**
   * IS THIS ACCOUNT VISIBLE TO OTHER USERS? **Private unless its owner says otherwise.**
   *
   * HIS RULING, 2026-09-29: *"Every ctrader account added by a logged in user remains private by
   * default until the user sets it to public. When it is made public any other user can see it and
   * follow it."*
   *
   * ⚠ IT DEFAULTED TO TRUE UNTIL THAT DAY. Anything that created a master row without naming this
   * field published the account — and `POST /api/copy/masters` passes the request body straight
   * through, so omitting one field was enough. His own accounts were private only because the paths
   * he happened to use set it explicitly; nothing made that so.
   *
   * This is the ONE field the provider directory joins on (`storage.getProviderDirectory`:
   * `cm.is_public = true AND cm.is_active = true`), so it alone decides whether a stranger can see
   * an account at all. A default of "share it" is the wrong default for somebody's money.
   */
  isPublic:         boolean("is_public").default(false),
  requireApproval:  boolean("require_approval").default(false),
  showOpenTrades:   boolean("show_open_trades").default(true),
  // Provider profile metadata — shown on the marketplace card; set in the wizard Strategy/Limits/Notify steps.
  maxLotSize:        decimal("max_lot_size", { precision: 8, scale: 2 }),
  provMaxOpenTrades: integer("prov_max_open_trades"),
  typicalSl:         integer("typical_sl"),
  typicalTp:         integer("typical_tp"),
  typicalSymbols:    text("typical_symbols").array(),
  allowedSessions:   text("allowed_sessions").array(),
  notifEmail:        text("notif_email"),
  notifPrefs:        jsonb("notif_prefs"),   // { newFollower, dropped, execFail, disconnect, weekly }
  isActive:         boolean("is_active").default(false),
  createdAt:        timestamp("created_at").defaultNow(),
  updatedAt:        timestamp("updated_at").defaultNow(),
});

export const insertCopyMasterSchema = createInsertSchema(copyMasters).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertCopyMaster = z.infer<typeof insertCopyMasterSchema>;
export type CopyMaster = typeof copyMasters.$inferSelect;

/** Telegram signal source configuration. */
export const telegramSignalSources = pgTable("telegram_signal_sources", {
  id:              varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  masterId:        varchar("master_id").references(() => copyMasters.id),
  botToken:        text("bot_token_enc"),             // encrypted
  phoneNumber:     text("phone_number"),
  apiId:           text("api_id"),
  apiHashEnc:      text("api_hash_enc"),              // encrypted
  channelName:     text("channel_name"),
  channelType:     text("channel_type"),              // public_channel | private_channel | group | bot
  multiChannel:    boolean("multi_channel").default(false),
  filterSender:    text("filter_sender"),
  entryKeyword:    text("entry_keyword"),
  slKeyword:       text("sl_keyword"),
  tpKeyword:       text("tp_keyword"),
  symbolKeyword:   text("symbol_keyword"),
  executeNoSl:     boolean("execute_no_sl").default(false),
  executeNoTp:     boolean("execute_no_tp").default(true),
  useFirstTpOnly:  boolean("use_first_tp_only").default(true),
  autoUpdate:      boolean("auto_update").default(false),
  isActive:        boolean("is_active").default(false),
  sessionFile:     text("session_file"),              // path to Telethon session file
  createdAt:       timestamp("created_at").defaultNow(),
  updatedAt:       timestamp("updated_at").defaultNow(),
});

export const insertTelegramSignalSourceSchema = createInsertSchema(telegramSignalSources).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertTelegramSignalSource = z.infer<typeof insertTelegramSignalSourceSchema>;

// User-session relay (advanced, opt-in): a user authorizes their OWN Telegram account
// (Telethon StringSession) so the engine can read channels the copy-bot can't be admin
// of. Fully separate from telegram_signal_sources (the bot path) — bot copying unaffected.
export const telegramUserSessions = pgTable("telegram_user_sessions", {
  id:            varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId:        varchar("user_id").notNull(),
  phoneNumber:   text("phone_number"),
  sessionEnc:    text("session_enc"),                // encrypted Telethon StringSession
  phoneCodeHash: text("phone_code_hash"),            // transient, during the OTP exchange
  status:        text("status").default("pending"),  // pending | code_sent | password_needed | active | failed
  lastError:     text("last_error"),
  isActive:      boolean("is_active").default(false),
  createdAt:     timestamp("created_at").defaultNow(),
  updatedAt:     timestamp("updated_at").defaultNow(),
});
export const insertTelegramUserSessionSchema = createInsertSchema(telegramUserSessions).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertTelegramUserSession = z.infer<typeof insertTelegramUserSessionSchema>;
export type TelegramSignalSource = typeof telegramSignalSources.$inferSelect;

/** Per-strategy persistent state for the signal platform (Python reads/writes).
 *  Keyed by strategy id; `state` holds the strategy's dedup/alert memory as JSON
 *  so a redeploy does not wipe it and re-fire already-alerted setups. */
export const strategyState = pgTable("strategy_state", {
  strategyId: text("strategy_id").primaryKey(),
  state:      jsonb("state").notNull(),
  updatedAt:  timestamp("updated_at").defaultNow(),
});

/** PIX options levels (23 Nov 2026, docs/options-levels.md): the raw tables of each run — Investing.com's overnight
 *  table (the Sentry panel) and Barchart's — stored on his order; the engine maps a run, then deletes its rows. */
export const optionsSnapshots = pgTable("options_snapshots", {
  id:       varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  runId:    varchar("run_id").notNull(),
  slot:     text("slot"),
  source:   text("source").notNull(),
  market:   text("market").notNull(),
  takenAt:  timestamp("taken_at", { withTimezone: true }).defaultNow(),
  expiry:   text("expiry"),
  spot:     doublePrecision("spot"),
  futures:  doublePrecision("futures"),
  rows:     jsonb("rows").notNull(),
  picks:    jsonb("picks"),
});

/** The day's dealer map per market and what happened to each level (watching / signalled / broken / replaced). */
export const optionsLevels = pgTable("options_levels", {
  id:        varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  runId:     varchar("run_id").notNull(),
  slot:      text("slot"),
  market:    text("market").notNull(),
  mappedAt:  timestamp("mapped_at", { withTimezone: true }).notNull(),
  label:     text("label"),
  side:      text("side"),
  level:     doublePrecision("level").notNull(),
  grade:     text("grade"),
  qualified: boolean("qualified"),
  sweep:     boolean("sweep"),
  detail:    jsonb("detail"),
  status:    text("status").notNull().default("watching"),
  statusAt:  timestamp("status_at", { withTimezone: true }),
  signalId:  varchar("signal_id"),
});

/** Follower account configuration for a specific master. */
export const copyFollowers = pgTable("copy_followers", {
  id:              varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId:          varchar("user_id").references(() => users.id),
  accountId:       varchar("account_id").references(() => copyAccounts.id),
  brokerAccountId: varchar("broker_account_id"),    // FK → broker_accounts.id — used instead of accountId for API-connected accounts
  masterId:        varchar("master_id").references(() => copyMasters.id),
  // mult | fixed | risk | proportional.
  // 'proportional' (added 2026-09-20) mirrors the PROVIDER'S RISK PERCENTAGE onto the follower's own
  // balance: lots = provider lots x (follower balance / provider balance). The stop distance cancels
  // out of that arithmetic, so unlike 'risk' it can size a trade whose stop is unknown.
  lotMode:         text("lot_mode").notNull().default("mult"),
  lotMultiplier:   decimal("lot_multiplier",  { precision: 6, scale: 2 }).default("1.0"),
  fixedLot:        decimal("fixed_lot",       { precision: 8, scale: 2 }),
  riskPercent:     decimal("risk_percent",    { precision: 5, scale: 2 }).default("1.0"),
  direction:       text("direction").default("same"),            // same | reverse | hedge
  symbolWhitelist: text("symbol_whitelist").array(),
  symbolBlacklist: text("symbol_blacklist").array(),
  maxOpenTrades:   integer("max_open_trades").default(10),
  tradeDelaySec:   integer("trade_delay_sec").default(0),
  pauseInactive:   boolean("pause_inactive").default(true),
  pauseOnDD:       boolean("pause_on_dd").default(true),
  sessionFilter:   boolean("session_filter").default(false),
  activeSessions:  text("active_sessions").array(),
  maxDdPercent:    decimal("max_dd_percent",  { precision: 5, scale: 2 }),
  maxDailyLoss:    decimal("max_daily_loss",  { precision: 10, scale: 2 }),
  notifChatId:     text("notif_chat_id"),                        // per-follower Telegram chat override
  notifDisconnect: boolean("notif_disconnect").default(true),
  notifExecFail:   boolean("notif_exec_fail").default(true),
  notifDdWarn:     boolean("notif_dd_warn").default(true),
  notifDailyWarn:  boolean("notif_daily_warn").default(true),
  isActive:        boolean("is_active").default(false),
  riskAccepted:    boolean("risk_accepted").default(false),
  deployedAt:      timestamp("deployed_at"),
  /**
   * WHEN THE USER DROPPED THIS RELATIONSHIP. Empty means it is live. Set = it is retired: it shows in
   * no list and copies nothing, but everything it ever copied is still on record.
   *
   * ⚠ NOT the same thing as `isActive: false`, and the two must never be merged. That flag means
   * PAUSED, and it is still set for real by something other than the user: the engine auto-pauses a
   * relationship that breaches its drawdown or daily-loss cap (`copy_platform/risk_guard.py`,
   * "re-enable from the UI"). If dropping reused that flag, a safety event would look like the user's
   * own tidying and vanish from the list he needs to see it in.
   *
   * WHY A MARK AND NOT A DELETE. Drop used to delete the row. Two tables point at it -
   * `copy_trades_follower.follower_id` and `copy_execution_logs.follower_id` - and neither clears
   * itself, so the database refused and the button returned a 500 on every relationship that had
   * actually copied anything. Cascading instead would have erased the trades and the audit trail that
   * the history tab and the win-rate figure are computed from, so tidying a list would have quietly
   * rewritten his past numbers.
   *
   * A timestamp rather than a yes/no because it also records WHEN, at no extra cost.
   */
  droppedAt:       timestamp("dropped_at"),
  createdAt:       timestamp("created_at").defaultNow(),
  updatedAt:       timestamp("updated_at").defaultNow(),
}, (t) => [
  index("copy_followers_user_id_idx").on(t.userId),
  index("copy_followers_master_id_idx").on(t.masterId),
]);

export const insertCopyFollowerSchema = createInsertSchema(copyFollowers).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertCopyFollower = z.infer<typeof insertCopyFollowerSchema>;
export type CopyFollower = typeof copyFollowers.$inferSelect;

/** Normalised trade record from any signal source (before execution). */
export const copyTradesMaster = pgTable("copy_trades_master", {
  id:          varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  masterId:    varchar("master_id").references(() => copyMasters.id),
  externalId:  text("external_id").notNull(),        // ticket from MT5 or message_id from Telegram
  source:      text("source").notNull(),             // mt5 | telegram
  symbol:      text("symbol").notNull(),
  action:      text("action").notNull(),             // BUY | SELL
  eventType:   text("event_type").notNull(),         // OPEN | MODIFY | CLOSE
  volume:      decimal("volume",      { precision: 10, scale: 2 }),
  entryPrice:  decimal("entry_price", { precision: 12, scale: 5 }),
  stopLoss:    decimal("stop_loss",   { precision: 12, scale: 5 }),
  takeProfit:  decimal("take_profit", { precision: 12, scale: 5 }),
  closedPrice: decimal("closed_price",{ precision: 12, scale: 5 }),
  rawPayload:  jsonb("raw_payload"),                 // original signal data for audit
  status:      text("status").default("pending"),    // pending | dispatched | failed
  createdAt:   timestamp("created_at").defaultNow(),
});

export const insertCopyTradeMasterSchema = createInsertSchema(copyTradesMaster).omit({ id: true, createdAt: true });
export type InsertCopyTradeMaster = z.infer<typeof insertCopyTradeMasterSchema>;
export type CopyTradeMaster = typeof copyTradesMaster.$inferSelect;

/** Execution record on each follower account mapped to a master trade. */
export const copyTradesFollower = pgTable("copy_trades_follower", {
  id:            varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  masterTradeId: varchar("master_trade_id").references(() => copyTradesMaster.id),
  followerId:    varchar("follower_id").references(() => copyFollowers.id),
  externalId:    text("external_id"),                // ticket on follower MT5 account
  symbol:        text("symbol").notNull(),
  action:        text("action").notNull(),
  eventType:     text("event_type").notNull(),
  volume:        decimal("volume",      { precision: 10, scale: 2 }),
  entryPrice:    decimal("entry_price", { precision: 12, scale: 5 }),
  stopLoss:      decimal("stop_loss",   { precision: 12, scale: 5 }),
  takeProfit:    decimal("take_profit", { precision: 12, scale: 5 }),
  closedPrice:   decimal("closed_price",{ precision: 12, scale: 5 }),
  status:        text("status").default("pending"),  // pending | executed | failed | skipped
  errorMessage:  text("error_message"),
  retryCount:    integer("retry_count").default(0),
  executedAt:    timestamp("executed_at"),
  createdAt:     timestamp("created_at").defaultNow(),
});

export const insertCopyTradeFollowerSchema = createInsertSchema(copyTradesFollower).omit({ id: true, createdAt: true });
export type InsertCopyTradeFollower = z.infer<typeof insertCopyTradeFollowerSchema>;
export type CopyTradeFollower = typeof copyTradesFollower.$inferSelect;

/** Full audit log — every action the copy trading engine performs. */
export const copyExecutionLogs = pgTable("copy_execution_logs", {
  id:          varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  followerId:  varchar("follower_id").references(() => copyFollowers.id),
  tradeId:     varchar("trade_id"),
  level:       text("level").notNull(),              // INFO | WARN | ERROR
  event:       text("event").notNull(),              // OPEN | CLOSE | MODIFY | SKIP | RETRY | FAIL
  message:     text("message").notNull(),
  metadata:    jsonb("metadata"),
  createdAt:   timestamp("created_at").defaultNow(),
});

/** One row per program that talks to cTrader (web, signal, copier) — its connections, limit and accounts, every 30 s
 *  (22 Nov 2026). All three share ONE cTrader app; the admin capacity page adds them up. */
export const ctraderUsage = pgTable("ctrader_usage", {
  process:   text("process").primaryKey(),
  held:      integer("held").notNull().default(0),
  maxHeld:   integer("max_held").notNull().default(0),
  accounts:  integer("accounts").notNull().default(0),
  detail:    jsonb("detail"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** One follower's copy of one master event, written BEFORE it is sent (copy_platform/jobs.py, 21 Nov 2026). */
export const copyJobs = pgTable("copy_jobs", {
  id:            varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  masterId:      varchar("master_id"),
  masterTradeId: varchar("master_trade_id"),
  followerId:    varchar("follower_id"),
  eventType:     text("event_type"),
  event:         jsonb("event"),
  status:        text("status").default("pending"),   // pending | started | done | failed | unknown | expired
  attempts:      integer("attempts").default(0),
  error:         text("error"),
  createdAt:     timestamp("created_at").defaultNow(),
  startedAt:     timestamp("started_at"),
  finishedAt:    timestamp("finished_at"),
  masterMs:      bigint("master_ms", { mode: "number" }),    // the broker's time on the master's event
  followerMs:    bigint("follower_ms", { mode: "number" }),  // the broker's time on the follower's confirming event
  delayMs:       integer("delay_ms"),                        // follower - master
}, (t) => ({ unfinished: index("idx_copy_jobs_unfinished").on(t.status, t.createdAt) }));

export const insertCopyExecutionLogSchema = createInsertSchema(copyExecutionLogs).omit({ id: true, createdAt: true });
export type InsertCopyExecutionLog = z.infer<typeof insertCopyExecutionLogSchema>;
export type CopyExecutionLog = typeof copyExecutionLogs.$inferSelect;

export const users = pgTable("users", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  username: text("username").notNull().unique(),
  password: text("password").notNull(),
});

export const insertUserSchema = createInsertSchema(users).pick({
  username: true,
  password: true,
});

export type InsertUser = z.infer<typeof insertUserSchema>;
export type User = typeof users.$inferSelect;

/**
 * Maps Supabase auth UUIDs → application roles.
 * This is the single source of truth for authorization.
 * Roles are written once at registration and only changed by an admin.
 */
export const userProfiles = pgTable("user_profiles", {
  id:        varchar("id").primaryKey(),
  email:     text("email").notNull(),
  role:      text("role").notNull().default("user"),
  fullName:  text("full_name").default(''),
  country:   text("country").default(''),
  plan:      text("plan").default('Free'),
  subscriptionStatus: text("subscription_status").default('free'),
  subscriptionEndsAt: timestamp("subscription_ends_at"),
  journalAccessEndsAt: timestamp("journal_access_ends_at"),
  journalAccessGrantedBy: varchar("journal_access_granted_by"),
  status:    text("status").default('Active'),
  bannedAt:  timestamp("banned_at"),
  banReason: text("ban_reason"),
  winRate:   text("win_rate").default(''),
  avatarUrl: text("avatar_url"),
  deleteAfter: timestamp("delete_after"),
  leaderboardHidden: boolean("leaderboard_hidden").default(false),
  /** The trader's OWN "show me on the leaderboard" switch; off until they turn it on (2026-11-15). */
  leaderboardOptIn: boolean("leaderboard_opt_in").default(false),
  createdAt: timestamp("created_at").defaultNow(),
});

export type UserProfile = typeof userProfiles.$inferSelect;

export const trades = pgTable("trades", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id),
  symbol: text("symbol").notNull(),
  type: text("type").notNull(),
  strategy: text("strategy").notNull(),
  entryPrice: decimal("entry_price", { precision: 12, scale: 5 }).notNull(),
  exitPrice: decimal("exit_price", { precision: 12, scale: 5 }).notNull(),
  stopLoss: decimal("stop_loss", { precision: 12, scale: 5 }),
  takeProfit: decimal("take_profit", { precision: 12, scale: 5 }),
  quantity: decimal("quantity", { precision: 10, scale: 5 }).notNull(),
  pnl: decimal("pnl", { precision: 10, scale: 2 }).notNull(),
  pnlPercent: decimal("pnl_percent", { precision: 10, scale: 2 }).notNull(),
  riskReward: text("risk_reward"),
  outcome: text("outcome").notNull(),
  timeframe: text("timeframe").notNull(),
  entryReason: text("entry_reason").notNull(),
  lesson: text("lesson"),
  signalId: varchar("signal_id"),
  entryDate: timestamp("entry_date"),
  exitDate: timestamp("exit_date").notNull(),
  duration: text("duration").notNull(),
  assetClass: text("asset_class"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  index("trades_user_id_idx").on(t.userId),
  index("trades_user_created_idx").on(t.userId, t.createdAt),
]);

export const insertTradeSchema = createInsertSchema(trades).omit({
  id: true,
  createdAt: true,
});

export type InsertTrade = z.infer<typeof insertTradeSchema>;
export type Trade = typeof trades.$inferSelect;

export const economicEvents = pgTable("economic_events", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  title: text("title").notNull(),
  description: text("description"),
  eventType: text("event_type").notNull(),
  country: text("country").notNull(),
  countryCode: text("country_code"),
  region: text("region").notNull(),
  currency: text("currency").notNull(),
  impactLevel: text("impact_level").notNull(),
  eventTime: timestamp("event_time", { withTimezone: true }).notNull(),
  expectedValue: text("expected_value"),
  previousValue: text("previous_value"),
  actualValue: text("actual_value"),
  unit: text("unit"),
  futuresImpliedExpectation: text("futures_implied_expectation"),
  expertSentiment: text("expert_sentiment"),
  preReleaseSentiment: text("pre_release_sentiment"),
  postReleaseSentiment: text("post_release_sentiment"),
  surpriseFactor: text("surprise_factor"),
  marketImpactAnalysis: text("market_impact_analysis"),
  currencyPairImpacts: text("currency_pair_impacts"),
  stockImpacts: text("stock_impacts"),
  affectedCurrencies: text("affected_currencies").array(),
  affectedStocks: text("affected_stocks").array(),
  isReleased: boolean("is_released").default(false),
  telegramNotified: boolean("telegram_notified").default(false),
  sourceSite: text("source_site"),
  sourceUrl: text("source_url"),
  lastScraped: timestamp("last_scraped").defaultNow(),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  index("economic_events_event_time_idx").on(t.eventTime),
  index("economic_events_currency_idx").on(t.currency),
]);

export const insertEconomicEventSchema = createInsertSchema(economicEvents).omit({
  id: true,
  createdAt: true,
  lastScraped: true,
  telegramNotified: true,
});

export type InsertEconomicEvent = z.infer<typeof insertEconomicEventSchema>;
export type EconomicEvent = typeof economicEvents.$inferSelect;

/** EVERY ATTEMPT TO SCRAPE A CALENDAR SOURCE, SUCCESSFUL OR NOT — the rate limiter's memory.
 *
 *  ⚠ IT HAS TO BE IN THE DATABASE, NOT IN A VARIABLE. The counter's whole job is to stop us asking
 *  MyFXBook too often, and the thing most likely to happen on a bad day is the app restarting in a
 *  loop. An in-memory counter resets with it, so the one moment we most need the brake is exactly
 *  when it would be released. The rows survive a restart and a redeploy.
 *
 *  FAILURES ARE RECORDED TOO, and that is the point of `blocked`: a Cloudflare refusal must slow the
 *  next attempt down, so it has to be counted, not thrown away.
 */
export const scrapeRuns = pgTable("scrape_runs", {
  id:         varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  source:     text("source").notNull(),              // 'myfxbook' | 'forexfactory'
  kind:       text("kind").notNull(),                // 'horizon' (the daily one) | 'release'
  startedAt:  timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  ok:         boolean("ok").default(false),
  blocked:    boolean("blocked").default(false),     // refused by Cloudflare -> drives the backoff
  rowCount:   integer("row_count").default(0),
  /** Events that arrived which we did NOT already hold. The sweep interval is a STARTING
   *  POINT (4h), and this is what turns it into a measured one. */
  newCount:   integer("new_count").default(0),
  tookMs:     integer("took_ms"),
  error:      text("error"),
}, (t) => [
  index("scrape_runs_source_started_idx").on(t.source, t.startedAt),
]);

export type ScrapeRun = typeof scrapeRuns.$inferSelect;


export const telegramSubscribers = pgTable("telegram_subscribers", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  chatId: text("chat_id").notNull().unique(),
  phoneNumber: text("phone_number"),
  username: text("username"),
  firstName: text("first_name"),
  lastName: text("last_name"),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertTelegramSubscriberSchema = createInsertSchema(telegramSubscribers).omit({
  id: true,
  createdAt: true,
});

export type InsertTelegramSubscriber = z.infer<typeof insertTelegramSubscriberSchema>;
export type TelegramSubscriber = typeof telegramSubscribers.$inferSelect;

export const notifications = pgTable("notifications", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id"),
  type: text("type").notNull(),
  title: text("title").notNull(),
  message: text("message").notNull(),
  impactLevel: text("impact_level"),
  metadata: text("metadata"),
  isRead: boolean("is_read").default(false),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  index("notifications_user_id_idx").on(t.userId),
  index("notifications_user_read_idx").on(t.userId, t.isRead),
]);

export const insertNotificationSchema = createInsertSchema(notifications).omit({
  id: true,
  createdAt: true,
  isRead: true,
});

export type InsertNotification = z.infer<typeof insertNotificationSchema>;
export type Notification = typeof notifications.$inferSelect;

export const emailTracking = pgTable("email_tracking", {
  id:          varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId:      varchar("user_id").notNull(),
  campaignRef: text("campaign_ref").notNull(),
  token:       varchar("token").notNull().unique(),
  openedAt:    timestamp("opened_at"),
  sentAt:      timestamp("sent_at").defaultNow(),
});

export type EmailTracking = typeof emailTracking.$inferSelect;

export const tradingSignals = pgTable("trading_signals", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  symbol: text("symbol").notNull(),
  assetClass: text("asset_class").notNull(),
  type: text("type").notNull(),
  strategy: text("strategy").notNull(),
  
  entryPrice: decimal("entry_price", { precision: 12, scale: 5 }).notNull(),
  stopLoss: decimal("stop_loss", { precision: 12, scale: 5 }).notNull(),
  takeProfit: decimal("take_profit", { precision: 12, scale: 5 }).notNull(),
  riskRewardRatio: decimal("risk_reward_ratio", { precision: 5, scale: 2 }).notNull(),
  
  primaryTimeframe: text("primary_timeframe").notNull(),
  confirmationTimeframe: text("confirmation_timeframe"),
  executionTimeframe: text("execution_timeframe"),
  
  overallConfidence: integer("overall_confidence").notNull(),
  
  interestRateDiffScore: decimal("interest_rate_diff_score", { precision: 5, scale: 2 }),
  interestRateDiffValue: decimal("interest_rate_diff_value", { precision: 5, scale: 2 }),
  interestRateNotes: text("interest_rate_notes"),
  
  inflationImpactScore: decimal("inflation_impact_score", { precision: 5, scale: 2 }),
  inflationDifferential: decimal("inflation_differential", { precision: 5, scale: 2 }),
  inflationNotes: text("inflation_notes"),
  
  trendScore: decimal("trend_score", { precision: 5, scale: 2 }),
  trendDirection: text("trend_direction"),
  trendStrength: text("trend_strength"),
  trendTimeframes: text("trend_timeframes").array(),
  
  smcScore: decimal("smc_score", { precision: 5, scale: 2 }),
  institutionalCandleDetected: boolean("institutional_candle_detected").default(false),
  institutionalCandleData: jsonb("institutional_candle_data"),
  orderBlockType: text("order_block_type"),
  orderBlockLevel: decimal("order_block_level", { precision: 12, scale: 5 }),
  fvgDetected: boolean("fvg_detected").default(false),
  fvgLevel: decimal("fvg_level", { precision: 12, scale: 5 }),
  liquiditySweep: boolean("liquidity_sweep").default(false),
  liquiditySweepLevel: decimal("liquidity_sweep_level", { precision: 12, scale: 5 }),
  breakerBlockDetected: boolean("breaker_block_detected").default(false),
  bocChochDetected: text("boc_choch_detected"),
  smcFactors: text("smc_factors").array(),
  
  technicalReasons: text("technical_reasons").array(),
  marketContext: text("market_context"),
  
  status: text("status").notNull().default('active'),
  strength: text("strength"),
  zonesTested: integer("zones_tested").default(0),
  
  expiresAt: timestamp("expires_at"),
  triggeredAt: timestamp("triggered_at"),   // entry actually filled; NULL = stop order still pending
  executedAt: timestamp("executed_at"),
  invalidatedAt: timestamp("invalidated_at"),
  // When HE moved this order's entry or stop by hand at the broker and the platform took his number
  // as its own (2026-11-08). Written only by the signal platform; nothing on the Node side reads it.
  // ⚠ IT IS HERE SO A SCHEMA PUSH CANNOT DROP IT. `npm start` runs `db:push`, and a column that
  // exists in the database but not in this file is exactly what such a push removes — which would
  // delete the replay anchor that stops a hand-moved entry being tested against older candles.
  // `docker-migrate.sql` carries the same column, because Docker bypasses the push entirely.
  levelsAdoptedAt: timestamp("levels_adopted_at"),

  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  index("trading_signals_status_created_idx").on(t.status, t.createdAt),
  index("trading_signals_symbol_idx").on(t.symbol),
]);

export const insertTradingSignalSchema = createInsertSchema(tradingSignals).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertTradingSignal = z.infer<typeof insertTradingSignalSchema>;
export type TradingSignal = typeof tradingSignals.$inferSelect;

export const pendingSetups = pgTable("pending_setups", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  symbol: text("symbol").notNull(),
  assetClass: text("asset_class").notNull(),
  type: text("type").notNull(),
  
  setupStage: text("setup_stage").notNull(),
  
  potentialStrategy: text("potential_strategy"),
  currentPrice: decimal("current_price", { precision: 12, scale: 5 }).notNull(),
  
  primaryTimeframe: text("primary_timeframe").notNull(),
  confirmationTimeframe: text("confirmation_timeframe"),
  
  interestRateBias: text("interest_rate_bias"),
  inflationBias: text("inflation_bias"),
  trendBias: text("trend_bias"),
  
  chochDetected: boolean("choch_detected").default(false),
  chochDirection: text("choch_direction"),
  liquiditySweepDetected: boolean("liquidity_sweep_detected").default(false),
  supplyDemandZoneTargeted: boolean("supply_demand_zone_targeted").default(false),
  zoneLevel: decimal("zone_level", { precision: 12, scale: 5 }),
  zoneMitigated: boolean("zone_mitigated").default(false),
  
  levelsBroken: integer("levels_broken").default(0),
  confirmationsPending: text("confirmations_pending").array(),
  
  setupNotes: text("setup_notes").array(),
  marketContext: text("market_context"),
  
  lastCheckedPrice: decimal("last_checked_price", { precision: 12, scale: 5 }),
  lastCheckedAt: timestamp("last_checked_at").defaultNow(),
  
  readyForSignal: boolean("ready_for_signal").default(false),
  invalidated: boolean("invalidated").default(false),
  invalidationReason: text("invalidation_reason"),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertPendingSetupSchema = createInsertSchema(pendingSetups).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertPendingSetup = z.infer<typeof insertPendingSetupSchema>;
export type PendingSetup = typeof pendingSetups.$inferSelect;

export const interestRates = pgTable("interest_rates", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  country: text("country").notNull(),
  currency: text("currency").notNull().unique(),
  centralBank: text("central_bank").notNull(),
  centralBankCode: text("central_bank_code").notNull(),
  currentRate: decimal("current_rate", { precision: 6, scale: 3 }).notNull(),
  previousRate: decimal("previous_rate", { precision: 6, scale: 3 }),
  changeInBps: integer("change_in_bps").default(0),
  lastMeeting: text("last_meeting"),
  nextMeeting: text("next_meeting"),
  lastUpdated: timestamp("last_updated").defaultNow(),
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertInterestRateSchema = createInsertSchema(interestRates).omit({
  id: true,
  createdAt: true,
});

export type InsertInterestRate = z.infer<typeof insertInterestRateSchema>;
export type InterestRate = typeof interestRates.$inferSelect;

export const tradingSessions = pgTable("trading_sessions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id"),  // Supabase auth UID — no FK constraint
  sessionName: text("session_name").notNull(),
  startingBalance: decimal("starting_balance", { precision: 12, scale: 2 }).notNull(),
  status: text("status").default("active"),
  createdAt: timestamp("created_at").defaultNow(),
  brokerTimezone: integer("broker_timezone").default(2),
}, (t) => [
  index("trading_sessions_user_id_idx").on(t.userId),
]);

// ✅ FIX: Override drizzle-zod's auto-generated decimal validator for startingBalance.
// drizzle-zod generates inconsistent Zod types for decimal columns across versions —
// it may expect a branded string, reject plain "10000", or reject "0".
// We explicitly accept number | string, coerce to a valid 2dp decimal string,
// and validate the result so the DB always receives e.g. "10000.00".
export const insertTradingSessionSchema = createInsertSchema(tradingSessions)
  .omit({ id: true, createdAt: true })
  .extend({
    startingBalance: z
      .union([z.string(), z.number()])
      .transform((val) => {
        const num = typeof val === 'number' ? val : parseFloat(val);
        if (isNaN(num) || num < 0) throw new Error('Invalid starting balance');
        return num.toFixed(2);
      }),
    sessionName: z.string().min(1, 'Session name is required').trim(),
    brokerTimezone: z.number().int().optional(),
  });

export type InsertTradingSession = z.infer<typeof insertTradingSessionSchema>;
export type TradingSession = typeof tradingSessions.$inferSelect;

export const journalEntries = pgTable("journal_entries", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id"),        // Supabase auth UID — no FK, supports both legacy and Supabase users
  sessionId: varchar("session_id"),  // soft reference to trading_sessions.id

  instrument: text("instrument"),
  pairCategory: text("pair_category"),
  direction: text("direction"),
  orderType: text("order_type"),
  entryPrice: decimal("entry_price", { precision: 12, scale: 5 }),
  stopLoss: decimal("stop_loss", { precision: 12, scale: 5 }),
  takeProfit: decimal("take_profit", { precision: 12, scale: 5 }),
  stopLossDistance: decimal("stop_loss_distance", { precision: 10, scale: 2 }),
  takeProfitDistance: decimal("take_profit_distance", { precision: 10, scale: 2 }),
  lotSize: decimal("lot_size", { precision: 10, scale: 5 }),
  riskReward: decimal("risk_reward", { precision: 6, scale: 2 }),
  riskPercent: decimal("risk_percent", { precision: 5, scale: 2 }),
  spreadAtEntry: decimal("spread_at_entry", { precision: 6, scale: 2 }),

  entryTime: text("entry_time"),
  exitTime: text("exit_time"),
  dayOfWeek: text("day_of_week"),
  tradeDuration: text("trade_duration"),
  entryTF: text("entry_tf"),
  analysisTF: text("analysis_tf"),
  contextTF: text("context_tf"),

  outcome: text("outcome"),
  profitLoss: decimal("profit_loss", { precision: 10, scale: 2 }),
  pipsGainedLost: decimal("pips_gained_lost", { precision: 10, scale: 2 }),
  accountBalance: decimal("account_balance", { precision: 12, scale: 2 }),
  commission: decimal("commission", { precision: 8, scale: 2 }),
  mae: decimal("mae", { precision: 10, scale: 2 }),
  mfe: decimal("mfe", { precision: 10, scale: 2 }),
  plannedRR: text("planned_rr"),
  achievedRR: text("achieved_rr"),
  monetaryRisk: decimal("monetary_risk", { precision: 10, scale: 2 }),
  potentialReward: decimal("potential_reward", { precision: 10, scale: 2 }),
  primaryExitReason: text("primary_exit_reason"),

  sessionName: text("session_name"),
  sessionPhase: text("session_phase"),
  entryTimeUTC: text("entry_time_utc"),
  timingContext: text("timing_context"),
  candlePattern: text("candle_pattern"),
  primarySignals: text("primary_signals"),
  secondarySignals: text("secondary_signals"),
  indicatorState: text("indicator_state"),
  liquidityTargets: text("liquidity_targets"),
  higherTFContext: text("higher_tf_context"),
  analysisTFContext: text("analysis_tf_context"),
  entryTFContext: text("entry_tf_context"),
  otherConfluences: text("other_confluences"),

  aiExtracted: jsonb("ai_extracted"),
  manualFields: jsonb("manual_fields"),

  createdAt: timestamp("created_at").defaultNow(),

  /**
   * WHICH BROKER TRADE THIS ENTRY CAME FROM — null for anything typed in by hand.
   *
   * ADDED 2026-09-30 BECAUSE ONE DEMO TRADE WAS JOURNALED THREE TIMES. Whether a trade had been
   * journaled was answered by reading `synced_trades.journal_entry_id`, a pointer FROM the trade TO the
   * entry — so the moment that pointer is null for any reason, nothing can tell that an entry already
   * exists, and the next pass writes another one. Trade 321984806 was journaled at 21:58, 22:17 and
   * 22:58, each time reported as "it was stored but had no journal entry until now".
   *
   * Identity now lives on the ENTRY, where it cannot be cleared by anything that touches the trade,
   * and `journal_entries_synced_trade_key` makes a second entry for the same trade impossible. This is
   * the same mistake the delete-entry path already documents: asking whether a column is SET rather
   * than whether the thing it names EXISTS.
   */
  syncedTradeId: varchar("synced_trade_id"),
}, (t) => [
  index("journal_entries_user_id_idx").on(t.userId),
  index("journal_entries_session_id_idx").on(t.sessionId),
  index("journal_entries_user_session_idx").on(t.userId, t.sessionId),
  index("journal_entries_created_at_idx").on(t.createdAt),
  // ONE ENTRY PER BROKER TRADE. Partial, because hand-typed entries have no trade and there are many
  // of them — a plain unique index would allow only one such entry in the whole table.
  uniqueIndex("journal_entries_synced_trade_key").on(t.syncedTradeId)
    .where(sql`synced_trade_id IS NOT NULL`),
]);

export const insertJournalEntrySchema = createInsertSchema(journalEntries).omit({
  id: true,
  createdAt: true,
});

export type InsertJournalEntry = z.infer<typeof insertJournalEntrySchema>;
export type JournalEntry = typeof journalEntries.$inferSelect;

// ─────────────────────────────────────────────────────────────────────────────
// BROKER ACCOUNT SYNC
// Allows users to connect their broker accounts and auto-journal trades.
// Supports MT5/MT4 via EA webhook, and API-based polling.
// Scales to 3000+ users — each account isolated by userId (Supabase UID).
// ─────────────────────────────────────────────────────────────────────────────

/** Connected broker account per user. Passwords stored AES-256 encrypted. */
export const brokerAccounts = pgTable("broker_accounts", {
  id:             varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId:         varchar("user_id").notNull(),          // Supabase auth UID
  name:           text("name").notNull(),                // display name
  loginId:        text("login_id").notNull(),            // MT5 account number
  passwordEnc:    text("password_enc"),                  // AES-256 encrypted (null for webhook-only)
  server:         text("server"),                        // MT5 broker server
  platform:       text("platform").notNull(),            // mt4|mt5|ctrader|matchtrader|dxtrade|tradelocker|binance|bybit|bitget
  accountType:    text("account_type").default("demo"),  // demo|live|funded
  connectionType: text("connection_type").default("webhook"), // api|webhook
  currency:       text("currency").default("USD"),
  balance:        decimal("balance",  { precision: 14, scale: 2 }),
  equity:         decimal("equity",   { precision: 14, scale: 2 }),
  leverage:       integer("leverage"),               // 1:N as N — from cTrader (`leverageInCents`) since 22 Nov
  // FROM cTRADER, NEVER TYPED (sync plan step 6, 22 Nov 2026). His words: "Account name should also come
  // from ctrader which is the broker or the propfirm of that account." `name` stays the user's own label.
  brokerName:     text("broker_name"),
  positionMode:   text("position_mode"),             // hedged | netted | spread_betting
  isActive:       boolean("is_active").default(true),
  // ── IS THIS ACCOUNT USED IN THE COPIER AT ALL ────────────────────────────────────────────────
  // His instruction, 2026-09-28: "a button that user can click to be listed in the copier list of
  // accounts that can be copied and also to enable that account to copy another in copier. If that
  // button is not enabled the account does not appear in copier."
  //
  // ONE SWITCH, BOTH ROLES. The copier's own-accounts list used to be every broker account he owns,
  // unfiltered, so all four showed up whatever the toggle on the Accounts page said - that toggle
  // only ever created a copy_masters row. This column is the gate the toggle never had.
  //
  // NOT DERIVED FROM copy_masters. An account he wants only as a MIRROR - copying another, never
  // copied itself - would otherwise have to be registered as a master to appear at all, which would
  // also list it publicly as followable. The account's own opt-in is its own field.
  //
  // DEFAULT TRUE so nothing he has already set up disappears on deploy; he turns OFF what he does
  // not want rather than having to re-enable four accounts.
  copyEnabled:    boolean("copy_enabled").default(true),
  // ── WHICH cTRADER SIGN-IN THIS ACCOUNT'S LOGIN BELONGS TO ────────────────────────────────────
  // cTrader issues ONE token per sign-in, covering every trading account under that cTID — not one
  // per account (help.ctrader.com/open-api/account-authentication, and our own routes.ts:5035-5053
  // exchanges the code once then copies the pair onto every account the sign-in returned). Renewing
  // is single-use: the new pair immediately kills the old one. So while each row kept its own COPY,
  // the first account to renew invalidated every sibling's copy and each of them then failed.
  // Pointing them all at one shared record is what makes one sign-in repair the whole family.
  ctraderTokenId: varchar("ctrader_token_id"),
  syncStatus:     text("sync_status").default("pending"), // pending|syncing|ok|error
  lastSyncAt:     timestamp("last_sync_at"),
  lastSyncError:  text("last_sync_error"),
  webhookToken:      text("webhook_token"),              // secret token for EA webhook
  defaultSessionId:  varchar("default_session_id"),      // auto-created session for this account
  tradeCount:        integer("trade_count").default(0),
  createdAt:         timestamp("created_at").defaultNow(),
  updatedAt:      timestamp("updated_at").defaultNow(),
}, (t) => [
  index("broker_accounts_user_id_idx").on(t.userId),
]);

export const insertBrokerAccountSchema = createInsertSchema(brokerAccounts).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertBrokerAccount = z.infer<typeof insertBrokerAccountSchema>;
export type BrokerAccount = typeof brokerAccounts.$inferSelect;

/**
 * ONE cTRADER SIGN-IN'S TOKEN, SHARED BY EVERY ACCOUNT IT COVERS.
 *
 * ⚠ WHY THIS TABLE EXISTS. On 25 Oct 2026 four accounts lost their logins in one morning and the
 * signal platform crash-looped 20 times. cTrader hands out one token per sign-in for the whole
 * cTID; we were storing a separate COPY of it on every account row. Renewing is single-use — the
 * new pair kills the old one instantly — so the first account to renew silently invalidated every
 * other row's copy, and each of those then erased itself. Fixing one account armed the trap for
 * the next, which is exactly the loop he hit.
 *
 * One record, many accounts: renewing it once keeps every account alive, and ONE sign-in repairs
 * the whole family.
 *
 * `version` IS NOT DECORATION. The renewal is a read-modify-write of a single-use ticket, so two
 * writers that both read version 7 would both spend it and the loser's ticket would already be
 * dead. Every write carries the version it read and fails if that is no longer current.
 */
export const ctraderTokens = pgTable("ctrader_tokens", {
  id:          varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId:      varchar("user_id").notNull(),
  // Which Open API app issued it — a ticket can only be renewed with its own app's credentials
  // (docs/ctrader-open-api-apps.md). 'legacy' is the approved app the signal platform uses.
  app:         text("app").notNull().default("legacy"),
  // AES-256 encrypted {accessToken, refreshToken, tokenExpiresAt} — the same shape and the same
  // encryption the per-account credential blob already uses, so nothing new had to be invented.
  tokensEnc:   text("tokens_enc").notNull(),
  expiresAt:   timestamp("expires_at"),
  version:     integer("version").notNull().default(1),
  lastError:   text("last_error"),
  lastErrorAt: timestamp("last_error_at"),
  createdAt:   timestamp("created_at").defaultNow(),
  updatedAt:   timestamp("updated_at").defaultNow(),
}, (t) => [
  index("ctrader_tokens_user_id_idx").on(t.userId),
]);

export type CtraderToken = typeof ctraderTokens.$inferSelect;

/**
 * Raw trades synced from broker (via webhook or API poll).
 * Each record maps 1-to-1 to a journal entry once journaled.
 *
 * `brokerAccountId` + `externalId` IS A UNIQUE PAIR, AND THE DATABASE NOW ENFORCES IT.
 *
 * This comment used to assert that on its own, and nothing backed it: the table carried only the two
 * plain indexes below, so the ONLY thing standing between two writers and a doubled trade was a
 * look-then-insert in application code (`brokerSyncService.ts:134`) — ask whether the trade exists,
 * then insert if it did not. Two paths can occupy the gap between those two moments, and there are
 * now exactly two: the live cTrader feed and the 15-minute sweep, whose loop is deliberately not
 * awaited (`autoSyncService.ts:262`). The claim was true of the DESIGN and false of the DATABASE.
 *
 * The check stays as the fast path — it avoids a pointless insert attempt on the common path — and
 * `synced_trades_account_external_key` below is what actually makes a second row impossible.
 * See docs/OPEN.md D52 and docs/ctrader-scaling.md Step 2.
 */
export const syncedTrades = pgTable("synced_trades", {
  id:              varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  brokerAccountId: varchar("broker_account_id").notNull().references(() => brokerAccounts.id, { onDelete: "cascade" }),
  userId:          varchar("user_id").notNull(),
  externalId:      text("external_id").notNull(),         // broker ticket / order ID
  symbol:          text("symbol").notNull(),
  direction:       text("direction").notNull(),           // Long|Short
  lots:            decimal("lots",        { precision: 10, scale: 5 }),
  openPrice:       decimal("open_price",  { precision: 12, scale: 5 }),
  closePrice:      decimal("close_price", { precision: 12, scale: 5 }),
  stopLoss:        decimal("stop_loss",   { precision: 12, scale: 5 }),
  takeProfit:      decimal("take_profit", { precision: 12, scale: 5 }),
  openTime:        timestamp("open_time"),
  closeTime:       timestamp("close_time"),
  profitLoss:      decimal("profit_loss", { precision: 10, scale: 2 }),
  commission:      decimal("commission",  { precision: 8,  scale: 2 }),
  swap:            decimal("swap",        { precision: 8,  scale: 2 }),
  comment:         text("comment"),
  magic:           integer("magic"),
  // THE RISK AS IT WAS TAKEN, which is NOT the stop above. `stopLoss` is read off the position when
  // it CLOSED, so for any trade the ladder managed it is the MOVED stop: a trade taken to breakeven
  // records its own entry price there, and one trailed to +2R records a stop beyond entry. Measuring
  // risk against either is meaningless — the first gives zero, the second a wrong denominator.
  //
  // These three come from the broker's ENTRY ORDER, which keeps the stop and target the trade was
  // placed with. Verified on his own GBP/USD trade 02 Sep: entry order 358693875 carried
  // stopLoss 1.34939 and takeProfit 1.34672 against an entry of 1.34886 — a 5.3 pip risk and a
  // 4.04R plan, where the closing stop said the risk was zero.
  // The broker's POSITION id — the join back to the high-water marks the Python monitor measures
  // while the trade is open (how far it ran in his favour and against him).
  positionId:         text("position_id"),
  entryOrderId:       text("entry_order_id"),
  // How the trade was ENTERED — "STOP", "LIMIT", "MARKET" — off the broker's entry order. The
  // metrics page breaks trades down by this and every synced trade was landing in its "Unknown"
  // bucket, because nothing read it.
  orderType:          text("order_type"),
  originalStopLoss:   decimal("original_stop_loss",   { precision: 12, scale: 5 }),
  originalTakeProfit: decimal("original_take_profit", { precision: 12, scale: 5 }),
  // HOW FAR IT RAN EACH WAY, in pips, while it was open. Measured live and never recoverable
  // afterwards. `maeMfeSource` says which clock measured them — the 0.5s FIX stream or the 30s poll.
  mae:             decimal("mae", { precision: 10, scale: 2 }),
  mfe:             decimal("mfe", { precision: 10, scale: 2 }),
  maeMfeSource:    text("mae_mfe_source"),
  journalEntryId:  varchar("journal_entry_id"),           // null until auto-journaled
  journaledAt:     timestamp("journaled_at"),
  // ── HE DELETED THE JOURNAL ENTRY FOR THIS TRADE, SO DO NOT WRITE IT AGAIN ───────────────────────
  // His report, 2026-10-04: *"I try deleting trades from my synced account and it keeps getting
  // rerecorded."* He was right, and it was deliberate: deleting an entry CLEARED `journalEntryId`
  // above on purpose (`routes.ts`, the delete route), and the sweep then saw a stored trade with no
  // entry and wrote a fresh one. Nothing recorded that the absence was his decision.
  //
  // WHY THE MARK LIVES HERE AND NOT ON THE ENTRY. The journal entry is the thing being destroyed, so
  // a mark on it dies with it. This row survives, carries the broker identity
  // (`broker_account_id` + `external_id`, unique below) and is what the sweep already consults.
  //
  // WHY IT IS NOT FOLDED INTO `journaledAt` ABOVE. That is null for a trade that was NEVER journaled
  // — a brand-new one the sweep is about to write — and the recording path writes it. Reusing it
  // would make "he deleted this" and "this has not been journaled yet" the same state, and the
  // second must still be healed (the 02 Sep fix). One flag, one meaning.
  //
  // A MANUAL SYNC CLEARS IT, which is his earlier rule of 2026-09-06 kept intact: *"i deleted auto
  // synced data and tried to sync again for them to be recalculated."* Pressing Sync is him asking;
  // the 15-minute sweep, the live feed and the missed-close watcher are not.
  journalDeletedAt: timestamp("journal_deleted_at"),
  rawData:         jsonb("raw_data"),
  createdAt:       timestamp("created_at").defaultNow(),
}, (t) => [
  index("synced_trades_broker_account_id_idx").on(t.brokerAccountId),
  index("synced_trades_user_id_idx").on(t.userId),
  // ONE ROW PER BROKER TRADE, ENFORCED BY THE DATABASE — see the note above the table.
  // Both columns are NOT NULL, so there is no NULL-never-conflicts hole here.
  // Production gets this from docker-migrate.sql, which collapses any existing duplicates first.
  uniqueIndex("synced_trades_account_external_key").on(t.brokerAccountId, t.externalId),
]);

export const insertSyncedTradeSchema = createInsertSchema(syncedTrades).omit({ id: true, createdAt: true });
export type InsertSyncedTrade = z.infer<typeof insertSyncedTradeSchema>;
export type SyncedTrade = typeof syncedTrades.$inferSelect;

// ─────────────────────────────────────────────────────────────────────────────
// BLOG POSTS
// ─────────────────────────────────────────────────────────────────────────────
export const blogPosts = pgTable("blog_posts", {
  id:         varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  slug:       text("slug").unique(),
  title:      text("title").notNull(),
  excerpt:    text("excerpt").default(''),
  content:    text("content").default(''),
  category:   text("category").default('Analysis'),    // FREE TEXT — the topic is typed in the
  // editor, not chosen from a list (2026-08-30). This comment used to name five fixed values;
  // there is no constraint here and the API does not check against a set, so any topic is valid.
  author:     text("author").default('Admin'),
  authorId:   varchar("author_id"),
  date:       text("date").notNull(),
  // Worked out from the article (shared/readingTime.ts), never assumed. This defaulted to '5 min',
  // which is why every published post claimed about five minutes whatever its length.
  readTime:   text("read_time").default(''),
  imageUrl:   text("image_url").default(''),
  status:     text("status").default('Draft'),          // Published | Draft | Scheduled
  // WHEN a scheduled post should go live. Null for everything else. A post is only ever published
  // by the sweep in server/lib/backgroundServices.ts reaching this time — the field alone publishes
  // nothing, which is the difference between this and a date picker that decorates the form.
  publishAt:  timestamp("publish_at"),
  // Both default to on, which is what every existing post was doing before these existed.
  allowComments: boolean("allow_comments").default(true),
  allowSharing:  boolean("allow_sharing").default(true),
  section:    text("section").default('blog'),           // blog | verified-strategies | trade-signals
  summary:    text("summary").default(''),               // bullet-point TL;DR (one bullet per line, prefixed with •)
  videoUrl:   text("video_url").default(''),
  signalData: jsonb("signal_data"),
  authorData: jsonb("author_data"),            // { bio, expertise[], twitter, linkedin, telegram }
  createdAt:  timestamp("created_at").defaultNow(),
  updatedAt:  timestamp("updated_at").defaultNow(),
});

export const insertBlogPostSchema = createInsertSchema(blogPosts).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertBlogPost = z.infer<typeof insertBlogPostSchema>;
export type BlogPost = typeof blogPosts.$inferSelect;

export const blogComments = pgTable("blog_comments", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  postId: varchar("post_id").notNull().references(() => blogPosts.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  message: text("message").notNull(),
  reply: text("reply"),
  repliedAt: timestamp("replied_at"),
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertBlogCommentSchema = createInsertSchema(blogComments).omit({ id: true, createdAt: true });
export type InsertBlogComment = z.infer<typeof insertBlogCommentSchema>;
export type BlogComment = typeof blogComments.$inferSelect;

// ─────────────────────────────────────────────────────────────────────────────
// PAGE VIEWS
// ─────────────────────────────────────────────────────────────────────────────
export const pageViews = pgTable("page_views", {
  id:              varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  page:            text("page").notNull(),
  sessionId:       text("session_id"),
  durationSeconds: integer("duration_seconds"),
  ipAddress:       text("ip_address"),
  referrerSource:  text("referrer_source"),
  pageSection:     text("page_section"),
  country:         text("country"),
  countryCode:     text("country_code"),
  viewedAt:        timestamp("viewed_at").defaultNow(),
});

// ─────────────────────────────────────────────────────────────────────────────
// ADMIN ACCESS LOGS
// ─────────────────────────────────────────────────────────────────────────────
export const adminAccessLogs = pgTable("admin_access_logs", {
  id:          varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId:      varchar("user_id"),
  email:       text("email"),
  ip:          text("ip").notNull(),
  country:     text("country"),
  countryCode: text("country_code"),
  region:      text("region"),
  city:        text("city"),
  isp:         text("isp"),
  accessedAt:  timestamp("accessed_at").defaultNow(),
});

export type AdminAccessLog = typeof adminAccessLogs.$inferSelect;

// ── Price Alerts ───────────────────────────────────────────────────────────────
export const priceAlerts = pgTable("price_alerts", {
  id:           varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId:       varchar("user_id").notNull(),
  symbol:       text("symbol").notNull(),
  assetClass:   text("asset_class").notNull().default("forex"),
  targetPrice:  decimal("target_price", { precision: 15, scale: 8 }).notNull(),
  direction:    text("direction").notNull(),      // 'above' | 'below'
  proximityPct: decimal("proximity_pct", { precision: 5, scale: 3 }).default("0"), // 0=exact, 0.5=within 0.5%
  isTriggered:  boolean("is_triggered").default(false),
  triggeredAt:  timestamp("triggered_at"),
  createdAt:    timestamp("created_at").defaultNow(),
});

export type PriceAlert = typeof priceAlerts.$inferSelect;
export type InsertPriceAlert = typeof priceAlerts.$inferInsert;

// ── Signal Platform Observability ─────────────────────────────────────────────
// Written by the Python signal platform (storage/observability_models.py), declared here so
// drizzle-kit push does not drop tables it cannot see. Node does not write these — it only reads
// them for post-mortems.
//
// WHY: on 2026-07-27 a VIX.1 signal was built, validated and saved but never delivered to Telegram.
// The container restarted before anyone looked and took every log line with it, making "where did it
// die?" permanently unanswerable. stdout logging cannot survive a restart; a table can.

// One row per stage transition: built → validated → saved → dispatched → delivered, or dropped.
// signalId is nullable by design — the most valuable events happen before the signal row exists.
export const signalEvents = pgTable("signal_events", {
  id:        varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  signalId:  varchar("signal_id"),
  strategy:  text("strategy").notNull(),
  symbol:    text("symbol").notNull(),
  stage:     text("stage").notNull(),
  detail:    text("detail"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [
  index("signal_events_created_idx").on(t.createdAt),
  index("signal_events_signal_idx").on(t.signalId),
  index("signal_events_lookup_idx").on(t.strategy, t.symbol, t.createdAt),
]);

// Single row (id is always 1), rewritten every scan. Its age at boot IS the downtime measurement.
export const platformHeartbeat = pgTable("platform_heartbeat", {
  id:      integer("id").primaryKey().default(1),
  beatAt:  timestamp("beat_at").defaultNow().notNull(),
  scans:   integer("scans").default(0),
  // How long the tick that wrote this beat took. Nullable — a boot that has not finished a tick has
  // no answer, and a 0 would read as "instant" rather than "not yet known".
  lastTickMs: integer("last_tick_ms"),
});

// One row per detected outage. Answers "was the platform even up when that candle closed?" —
// a missing signal means either the strategy declined it or the process was not running.
export const platformDowntime = pgTable("platform_downtime", {
  id:         varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  downFrom:   timestamp("down_from").notNull(),
  downTo:     timestamp("down_to").notNull(),
  seconds:    integer("seconds").notNull(),
  note:       text("note"),
  detectedAt: timestamp("detected_at").defaultNow().notNull(),
}, (t) => [
  index("platform_downtime_from_idx").on(t.downFrom),
]);

/**
 * ONE ROW PER THING THE SYNC DID — because the container log is wiped by every deploy.
 *
 * His instruction, 2026-09-02: *"persist every memory that we might need either for fixes, error
 * tracing or for records. I dont want to here that we redeployed and the memory was wiped so we cant
 * know what happened."*
 *
 * He is describing exactly what happened that evening: finding one defect took four deploys, and
 * each deploy destroyed the log lines the previous one had added. `signal_events` already solved
 * this for the SIGNAL side, for the same reason, in the same shape — this is its counterpart for
 * broker sync and auto-journaling, which had nothing.
 *
 * Append-only. Nothing ever updates a row.
 */
export const syncEvents = pgTable("sync_events", {
  id:              varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  brokerAccountId: varchar("broker_account_id"),
  // The broker's id for the trade. Nullable on purpose: the most useful events (a sweep that
  // fetched nothing, an account skipped, a fetch that threw) happen when there is no trade at all.
  externalId:      text("external_id"),
  symbol:          text("symbol"),
  // fetched | recorded | duplicate | journaled | healed | backfilled | skipped | failed
  stage:           text("stage").notNull(),
  detail:          text("detail"),
  createdAt:       timestamp("created_at").defaultNow().notNull(),
}, (t) => [
  index("sync_events_created_idx").on(t.createdAt),
  index("sync_events_account_idx").on(t.brokerAccountId, t.createdAt),
  index("sync_events_external_idx").on(t.externalId),
]);

/**
 * EVERY ORDER AUTOTRADE PLACED, AND WHAT IT INTENDED — durable, so a restart cannot forget it.
 *
 * `execution/placer.py` holds this in a plain dict (`_intent`) and `fill_watch.py` reads it. A
 * redeploy empties it, which loses two things: the fill report he is waiting on, and the only link
 * from a broker order back to the signal that produced it.
 *
 * The stop and target here are the ones the SIGNAL asked for, before the broker rounded anything and
 * before the ladder moved anything — the intended risk.
 */
export const autotradeOrders = pgTable("autotrade_orders", {
  id:          varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  orderId:     text("order_id").notNull(),          // the broker's id, and the join key to a deal
  signalId:    varchar("signal_id"),
  strategy:    text("strategy"),
  symbol:      text("symbol").notNull(),
  side:        text("side").notNull(),              // BUY|SELL
  entryPrice:  decimal("entry_price",  { precision: 12, scale: 5 }),
  stopLoss:    decimal("stop_loss",    { precision: 12, scale: 5 }),
  takeProfit:  decimal("take_profit",  { precision: 12, scale: 5 }),
  lots:        decimal("lots",         { precision: 10, scale: 5 }),
  volume:      integer("volume"),
  stopPips:    decimal("stop_pips",    { precision: 10, scale: 2 }),
  placedAt:    timestamp("placed_at").defaultNow().notNull(),
  filledAt:    timestamp("filled_at"),
  fillPrice:   decimal("fill_price",   { precision: 12, scale: 5 }),
  status:      text("status").default("placed"),    // placed | filled | cancelled | rejected | news_pulled
  spreadUsed:  decimal("spread_used",  { precision: 12, scale: 5 }),  // spread the levels were built with
}, (t) => [
  index("autotrade_orders_order_idx").on(t.orderId),
  index("autotrade_orders_placed_idx").on(t.placedAt),
  index("autotrade_orders_status_idx").on(t.status),
]);

/**
 * THE TRADING MODE (16 Nov 2026) — one switch with three positions, set from the admin Autotrade page:
 * off | auto | confirm. His rule: autotrade and DM confirmation can never both be on. Read by the
 * signal engine (`signal_platform/execution/trade_mode.py`); replaces AUTOTRADE_ENABLED.
 */
export const platformSettings = pgTable("platform_settings", {
  key:       text("key").primaryKey(),
  value:     text("value").notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  updatedBy: text("updated_by"),
});

/**
 * A signal offered to him in the DM with Confirm / Reject (16 Nov 2026). The website server records his
 * press (pending -> confirmed | rejected); the signal engine places or refuses and records the outcome.
 */
export const tradeConfirmations = pgTable("trade_confirmations", {
  id:         varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  signalId:   varchar("signal_id"),
  strategy:   text("strategy"),
  symbol:     text("symbol").notNull(),
  side:       text("side").notNull(),
  entryPrice: decimal("entry_price", { precision: 12, scale: 5 }),
  stopLoss:   decimal("stop_loss",   { precision: 12, scale: 5 }),
  takeProfit: decimal("take_profit", { precision: 12, scale: 5 }),
  lots:       decimal("lots",        { precision: 10, scale: 5 }),
  spreadUsed: decimal("spread_used", { precision: 12, scale: 5 }),
  status:     text("status").notNull().default("pending"),
  chatId:     text("chat_id"),
  messageId:  integer("message_id"),
  outcome:    text("outcome"),
  createdAt:  timestamp("created_at").defaultNow().notNull(),
  decidedAt:  timestamp("decided_at"),
  settledAt:  timestamp("settled_at"),
  isTest:     boolean("is_test").notNull().default(false),   // admin "Send a test card"
}, (t) => [index("trade_confirmations_status_idx").on(t.status)]);

/**
 * HIS TRADEABLE / UNTRADEABLE PRESS on a momentum-candle announcement (16 Nov 2026). Written by the
 * signal engine when the announcement is sent; his press is recorded by the website server
 * (`server/services/tradeConfirmPress.ts`); read by `signal_platform/strategies/vix1_marked.py`.
 */
export const candleMarks = pgTable("candle_marks", {
  id:        varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  symbol:    text("symbol").notNull(),
  barTime:   bigint("bar_time", { mode: "number" }).notNull(),   // the candle's open, epoch seconds
  bullish:   boolean("bullish").notNull(),
  status:    text("status").notNull().default("open"),
  chatId:    text("chat_id"),
  messageId: integer("message_id"),
  signalId:  varchar("signal_id"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  decidedAt: timestamp("decided_at"),
  usedAt:    timestamp("used_at"),
}, (t) => [index("candle_marks_symbol_idx").on(t.symbol, t.status)]);

/**
 * HIS ❌ CANCEL TRADE / ✏️ ADJUST SL buttons on the "order placed" and "trade filled" messages (18 Nov 2026).
 * One row per message that carries the buttons, made by the signal engine when it sends it; his press (and, for
 * Adjust SL, his typed price) is recorded by the website server (`server/services/tradeActionPress.ts`); the engine
 * carries it out at the broker and replies (`signal_platform/execution/trade_actions.py`).
 * status: offered -> awaiting_price (Adjust SL asked for a price) -> pending -> working -> done | failed.
 */
export const tradeActions = pgTable("trade_actions", {
  id:         varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  orderId:    text("order_id"),
  positionId: text("position_id"),
  symbol:     text("symbol").notNull(),
  bullish:    boolean("bullish").notNull(),
  kind:       text("kind"),                                  // cancel | move_sl, once pressed
  price:      doublePrecision("price"),                       // the stop he typed
  status:     text("status").notNull().default("offered"),
  chatId:     text("chat_id"),
  messageId:  integer("message_id"),
  promptId:   integer("prompt_id"),                           // the "send the new stop price" message
  result:     text("result"),
  createdAt:  timestamp("created_at").defaultNow().notNull(),
  updatedAt:  timestamp("updated_at"),
}, (t) => [index("trade_actions_status_idx").on(t.status)]);

/**
 * HIS /level PRICE WATCHES in the Telegram DM (19 Nov 2026). The website server writes his typed level and his typed
 * entry / stop / target (`server/services/levelWatchPress.ts`); the signal engine watches the live price, tells him
 * when it is reached and places his stop order (`signal_platform/execution/level_watch.py`).
 * status: awaiting_level -> new -> watching -> hit -> awaiting_order -> order_pending -> placing -> placed | refused;
 *         cancelled (❌ Stop watching) at any point before placing.
 */
export const levelWatches = pgTable("level_watches", {
  id:         varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  chatId:     text("chat_id").notNull(),
  symbol:     text("symbol").notNull(),
  low:        doublePrecision("low"),
  high:       doublePrecision("high"),                        // = low for a single price
  side:       text("side"),                                   // above | below | inside — where price was when armed
  status:     text("status").notNull().default("awaiting_level"),
  promptId:   integer("prompt_id"),                           // the message his typed answer replies to
  lastPrice:  doublePrecision("last_price"),
  hitPrice:   doublePrecision("hit_price"),
  hitAt:      timestamp("hit_at"),
  orderSide:  text("order_side"),                             // buy | sell
  entry:      doublePrecision("entry"),
  sl:         doublePrecision("sl"),
  tp:         doublePrecision("tp"),                          // optional — his to set
  signalId:   text("signal_id"),
  result:     text("result"),
  createdAt:  timestamp("created_at").defaultNow().notNull(),
  updatedAt:  timestamp("updated_at"),
}, (t) => [index("level_watches_status_idx").on(t.status)]);

export type SyncEvent = typeof syncEvents.$inferSelect;
export type AutotradeOrder = typeof autotradeOrders.$inferSelect;
export type SignalEvent = typeof signalEvents.$inferSelect;
export type PlatformHeartbeat = typeof platformHeartbeat.$inferSelect;
export type PlatformDowntime = typeof platformDowntime.$inferSelect;
