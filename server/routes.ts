import type { Express, Request, Response, NextFunction } from "express";
import { createServer, type Server } from "http";
import { supabaseAdmin, verifyToken } from "./lib/supabaseAdmin";
import { subscribe } from "./services/journalPush";
import { hubStats, ACCOUNTS_PER_CONN } from "./services/ctraderHub";
import { stats as poolStats } from "./services/ctraderConnPool";
import { cacheGet, cacheSet, cacheDel, userSessionKey,
         invalidateComputeCaches } from "./lib/cache";
// The two halves of "a hand edit beats the broker" — the list of fields it can cover and the key it
// is stored under. Imported rather than re-declared so the PUT below and the sync's repair cannot
// drift apart. See the note on EDIT_LOCK_KEY in services/autoJournal/index.ts.
// `record` is aliased: in a file this size a bare `record` says nothing about what it records.
import { EDIT_LOCK_KEY, EDIT_LOCKABLE_ALL } from "./services/autoJournal";
import { deleteJournalEntryFully } from "./lib/journalDelete";
import { accountTypeEdit } from "./lib/accountFilters";
import { decideRole, describeDecision } from "./lib/adminRole";
import { asDateKey, filterEntriesByPeriod } from "./lib/periodFilter";
import { canonicalSession } from "../shared/sessions";
import { readTradeMode, writeTradeMode, isTradeMode, requestTestCard } from "./lib/tradeMode";
import { db, pool } from "./db";
import { userProfiles, adminAccessLogs, tradingSignals, priceAlerts, emailTracking,
         platformHeartbeat, platformDowntime, syncEvents } from "@shared/schema";
import { eq, desc, and, lt, gte, isNotNull, inArray, count, sql as drizzleSql } from "drizzle-orm";
import { encrypt, safeDecrypt, safeEncrypt } from "./lib/crypto";
import { geolocateIp } from "./lib/geoIp";
import { processIncomingTrades } from "./services/brokerSyncService";
import { fetchTradesForAccount, API_PLATFORMS } from "./services/brokerAdapters/index";
import { startSyncAll, syncAllStatus } from "./services/syncAllQueue";
import { foldTrades, activityLines, type CopyAction } from "./lib/copyFeed";
import { getCTraderAuthUrl, exchangeCodeForTokens, getCTraderAccounts, fetchCTraderBalance, factsToColumns, describeAccounts, newConnectApp } from "./services/brokerAdapters/ctrader";
import { addCTraderAccount, removeCTraderAccount } from "./services/ctraderRealtime";
import { disconnectAccount, findAccountToAdopt } from "./services/accountDisconnect";
import { sessionAt } from "./lib/forexSession";
import { syncAccount, refreshCTraderToken } from "./services/autoSyncService";
import { createTokenRecord } from "./services/ctraderTokenStore";
import { randomBytes, randomUUID } from "crypto";
import { sendCampaignEmail, isEmailConfigured } from "./services/emailService";
import { storage } from "./storage";
import { insertTradeSchema, insertEconomicEventSchema, insertTradingSignalSchema, insertJournalEntrySchema, insertTradingSessionSchema,
         insertCopyMasterSchema, insertCopyFollowerSchema, type BrokerAccount } from "@shared/schema";
import { readingTime } from "@shared/readingTime";
import { analyzeScreenshotWithOCR, isOCRAvailable } from "./services/ocrScreenshotAnalyzer";
import { analyzeScreenshotWithGemini, isGeminiScreenshotAvailable } from "./services/geminiScreenshotAnalyzer";
import { extractWithNvidia, isNvidiaScreenshotAvailable } from "./services/nvidiaScreenshot";
import { analyzeScreenshotWithMoondream, isMoondreamAvailable } from "./services/moondreamScreenshot";
import { stripMoneyFields } from "./lib/noMoneyFields";
import { parseTradeText } from "./services/textTradeAnalyzer";
import { computeMetrics } from "./services/metricsCalculator";
import { computeCalendar } from "./services/calendarCalculator";
import { computeDrawdown } from "./services/drawdownCalculator";
import { computeTFMetrics, computeTFMatrix } from "./services/tfMetricsCalculator";
import { computeStrategyAudit } from "./services/strategyAuditCalculator";
import { computeAIAnalysis, computeAIStrategy, computeAIQuery } from "./services/aiEngineCalculator";
import { askTraderAI } from "./services/aiQAWorker";
import {
  listChats     as listAIChats,
  getChat       as getAIChat,
  getMessages   as getAIChatMessages,
  createChat    as createAIChat,
  appendMessage as appendAIChatMessage,
  renameChat    as renameAIChat,
  deleteChat    as deleteAIChat,
  titleFromQuestion,
} from "./services/aiChatStore";
import { remapJournalEntry } from "./lib/remapJournalEntry";
import { getEconomicCalendar } from "./services/fmp";
import { cacheService } from "./scrapers/cacheService";
import { interestRateScraper } from "./scrapers/interestRateScraper";
import { analyzeEventSentiment, updateEventWithSentiment } from "./services/sentimentAnalysis";
import { telegramNotificationService } from "./services/telegramNotification";
import { startPriceAlertChecker } from "./services/priceAlertChecker";
import { notificationService } from "./services/notificationService";
import { runTgLogin } from "./lib/tgRelayLogin";
import {
  createAdminNotification,
  getAdminNotifications,
  getAdminUnreadCounts,
  markAdminNotificationRead,
  markAllAdminNotificationsRead,
  deleteAdminNotification,
  clearAdminNotifications,
} from "./services/adminNotificationService";
import fs from 'fs';
import path from 'path';
import { getInterestRateData, getInflationData, parseCurrencyPair, generateMockTimeframeData } from "./services/marketData";
import { getCachedPrice, getCachedMultiplePrices, pingPriceService, getCachedCandleData } from "./lib/priceService";
import { validateSignalWithGemini, quickMarketScan, testGeminiConnection, isGeminiConfigured, analyzeWithGemini, quickAnalyzeWithGemini } from "./services/geminiAnalysis";
import { geminiRateLimiter } from "./lib/geminiRateLimiter";
import { generateTradingSignalChart, isChartGeneratorAvailable, cleanupOldCharts } from "./services/chartGenerator";
import os from "os";

// ── Module-level request tracking for real metrics ────────────────────────────
let _prevCpu = process.cpuUsage();
let _prevCpuTime = Date.now();
let _reqTimestamps: number[] = [];
let _errorCount = 0;

// ── In-memory server event log (ring buffer, max 100 entries) ─────────────────
interface ServerLog { id: number; time: string; level: 'error'|'warn'|'info'; service: string; message: string; }
let _serverLogs: ServerLog[] = [];
let _logIdCounter = 1;
const addServerLog = (level: ServerLog['level'], service: string, message: string) => {
  const now = new Date();
  const time = `${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}:${String(now.getSeconds()).padStart(2,'0')}`;
  _serverLogs.push({ id: _logIdCounter++, time, level, service, message });
  if (_serverLogs.length > 100) _serverLogs = _serverLogs.slice(-80);
  if (level === 'error') _errorCount++;
};
import { signalMonitor } from "./services/signalMonitor";
// ── FIX: import balance tracker ───────────────────────────────────────────────
import { getCurrentBalance, enrichTradeWithBalance } from "./services/balanceTracker";
import { getHomepageCalendar, getHomepageRates, getCalendarServiceStatus } from "./services/homepageCalendar";
import { getCryptoData } from "./services/cryptoService";
import { getStocksData } from "./services/stocksService";
// PYTHON_BIN was USED at /api/gemini/status and never imported. The reference sits inside a try, so
// it did not crash — it threw a ReferenceError the catch swallowed into `pythonError`, so the
// endpoint always reported google-genai as unavailable with a misleading reason. esbuild does not
// typecheck, so this shipped; `tsc --noEmit` is what surfaced it.
import { PYTHON_BIN } from "./lib/pythonBin";
// The MyFXBook calendar: when we are ALLOWED to scrape (mfbSchedule) and what to do with
// what came back (myfxbookIngest). The scrape itself runs outside this container.
import { decideDue, startRun, finishRun, looksBlocked } from "./scrapers/mfbSchedule";
import { bcDecideDue, bcStartRun, bcFinishRun } from "./scrapers/bcSchedule";
import { ingestMyfxbookEvents } from "./services/myfxbookIngest";

// ── Metrics in-memory cache ───────────────────────────────────────────────────
// Avoids spawning a Python process on every request when data hasn't changed.
interface MetricsCacheEntry {
  result: Awaited<ReturnType<typeof computeMetrics>>;
  entryCount: number;
  cachedAt?: number;
}

// ── Shared Redis-backed cache helpers ─────────────────────────────────────────
// All per-user analytic caches are now stored in Redis (or a single in-process
// Map when REDIS_URL is absent). This makes all PM2 workers share one cache and
// ensures a write on worker-0 is immediately visible to workers 1-7.

const TTL_5MIN  = 5 * 60;   // seconds
const TTL_30MIN = 30 * 60;

// `userSessionKey` and `invalidateComputeCaches` now live in lib/cache.ts and are imported above.
// THEY MOVED BECAUSE THE SYNC IS NOT A ROUTE: they were local to this file, so only the manual
// create/update/delete endpoints cleared the cache and a trade arriving from the broker never did —
// leaving it invisible on the calendar, drawdown, metrics and timeframe pages for up to 5 minutes.
// `brokerSyncService` cannot import from routes.ts, so one definition in lib/ is the only way both
// paths can share it. The per-namespace `invalidateUserCache` wrapper went with them — it had no
// caller left once `invalidateComputeCaches` moved, and a dead helper is not kept "in case".

// AI cache has entry-count staleness check on top of TTL
async function getAICache(type: "analysis" | "strategy", userId?: string, sessionId?: string, currentCount?: number): Promise<any | null> {
  const entry = await cacheGet<{ result: any; entryCount: number }>(userSessionKey(`ai:${type}`, userId, sessionId));
  if (!entry) return null;
  if (currentCount !== undefined && entry.entryCount !== currentCount) {
    await cacheDel(userSessionKey(`ai:${type}`, userId, sessionId));
    return null;
  }
  return entry.result;
}

async function setAICache(type: "analysis" | "strategy", result: any, userId?: string, sessionId?: string, entryCount?: number) {
  await cacheSet(userSessionKey(`ai:${type}`, userId, sessionId), { result, entryCount: entryCount ?? 0 }, TTL_30MIN);
}

// ─────────────────────────────────────────────────────────────────────────────

/** Extract the real client IP in priority order:
 *  1. CF-Connecting-IP  — Cloudflare always sets this to the real client IP
 *  2. X-Real-IP         — set by nginx `proxy_set_header X-Real-IP $remote_addr`
 *  3. X-Forwarded-For   — first (leftmost) entry is the originating client
 *  4. req.ip            — Express value (respects trust proxy setting)
 */
function getRealIp(req: Request): string {
  const cf = req.headers['cf-connecting-ip'];
  if (cf) return (Array.isArray(cf) ? cf[0] : cf).trim();

  const xri = req.headers['x-real-ip'];
  if (xri) return (Array.isArray(xri) ? xri[0] : xri).trim();

  const xff = req.headers['x-forwarded-for'];
  if (xff) {
    const first = (Array.isArray(xff) ? xff[0] : xff).split(',')[0].trim();
    if (first) return first;
  }

  return req.ip ?? '';
}

// ── Auth helper for user-data routes ─────────────────────────────────────────
// Verifies a Supabase JWT and returns the authenticated user id.
// Sends a 401 response and returns null when authentication fails so that
// callers can simply `if (!auth) return;`.
async function requireAuth(
  req: Request,
  res: Response,
): Promise<{ id: string } | null> {
  // Try Supabase JWT verification first
  const user = await verifyToken(req.headers.authorization);
  if (user) {
    // Check if user is banned before allowing access
    const { pool } = await import('./db');
    const { rows } = await pool.query(
      `SELECT status FROM user_profiles WHERE id = $1 LIMIT 1`,
      [user.id]
    );
    if (rows.length > 0 && rows[0].status === 'Banned') {
      res.status(403).json({ error: "Account banned" });
      return null;
    }
    ensureUserProfile(user, getRealIp(req)).catch((err) =>
      console.warn('[ensureUserProfile] failed:', err?.message),
    );
    return { id: user.id };
  }

  // Fallback: local admin token when Supabase is not configured.
  // The local-login route issues the ADMIN_SECRET as the bearer token.
  if (!supabaseAdmin) {
    const adminSecret = process.env.ADMIN_SECRET;
    const adminEmail  = process.env.ADMIN_EMAIL ?? '';
    const bearer = req.headers.authorization;
    const token = bearer?.startsWith('Bearer ') ? bearer.slice(7) : '';
    if (adminSecret && token.length === adminSecret.length) {
      const { timingSafeEqual } = await import('crypto');
      if (timingSafeEqual(Buffer.from(token), Buffer.from(adminSecret))) {
        const localAdminId = 'local-admin';
        ensureUserProfile({ id: localAdminId, email: adminEmail }).catch(() => {});
        return { id: localAdminId };
      }
    }
  }

  res.status(401).json({ error: "Authentication required" });
  return null;
}

// Cache of user IDs we've already upserted — cleared every hour to prevent unbounded growth
const _profileEnsured = new Set<string>();
setInterval(() => _profileEnsured.clear(), 60 * 60 * 1000).unref();

// Tracks users for whom we've already attempted a geo lookup this process lifetime
const _geoAttempted = new Set<string>();

/** Fire-and-forget: if the user has no country, look it up from their IP and save it.
 *  Only marks the user "done" when the country is confirmed — so a transient geo
 *  failure allows a retry on the next request rather than silently giving up. */
async function backfillCountryFromIp(userId: string, ip: string): Promise<void> {
  if (_geoAttempted.has(userId)) return;
  const { rows } = await pool.query(`SELECT country FROM user_profiles WHERE id = $1`, [userId]);
  if (rows[0]?.country) { _geoAttempted.add(userId); return; } // already set — mark done
  const geo = await geolocateIp(ip);
  if (!geo?.countryCode) return;                               // geo failed — allow retry
  await pool.query(
    `UPDATE user_profiles SET country = $1 WHERE id = $2 AND (country IS NULL OR country = '')`,
    [geo.countryCode, userId],
  );
  _geoAttempted.add(userId);                                   // success — mark done
}

function extractFullName(user: any): string {
  const meta = user?.user_metadata ?? {};
  const candidates = [
    meta.full_name,
    meta.fullName,
    meta.name,
    [meta.first_name, meta.last_name].filter(Boolean).join(' ').trim(),
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return '';
}

async function ensureUserProfile(
  user: { id: string; email?: string | null; user_metadata?: any },
  ip?: string,
) {
  if (!user?.id) return;
  if (!_profileEnsured.has(user.id)) {
    const email    = (user.email ?? '').toString();
    const fullName = extractFullName(user);
    const country  = (user.user_metadata?.country ?? '').toString().slice(0, 2).toUpperCase();
    await pool.query(
      `INSERT INTO user_profiles (id, email, full_name, role, status, plan, country)
       VALUES ($1, $2, $3, 'user', 'Active', 'Free', $4)
       ON CONFLICT (id) DO UPDATE SET
         email     = COALESCE(NULLIF(EXCLUDED.email, ''), user_profiles.email),
         full_name = CASE
           WHEN COALESCE(user_profiles.full_name, '') = '' THEN EXCLUDED.full_name
           ELSE user_profiles.full_name
         END,
         country = CASE
           WHEN COALESCE(user_profiles.country, '') = '' AND EXCLUDED.country <> '' THEN EXCLUDED.country
           ELSE user_profiles.country
         END`,
      [user.id, email, fullName, country],
    );
    _profileEnsured.add(user.id);
  }
  // Non-blocking geo backfill — runs after profile is guaranteed to exist
  if (ip) backfillCountryFromIp(user.id, ip).catch(() => {});
}

// Backfill user_profiles rows for any user IDs missing a profile by looking
// them up in Supabase. Used by the public leaderboard so traders show with
// their real name/email even if they haven't visited an authed endpoint yet.
async function backfillProfilesFromSupabase(userIds: string[]) {
  if (!supabaseAdmin || userIds.length === 0) return;
  // CAPTURED, because the guard above does not survive into the async callback below. The compiler
  // cannot prove `supabaseAdmin` was not reassigned between the check and the call, so it reports it
  // as possibly-null inside the closure. The guard is real; this just carries it across.
  const admin = supabaseAdmin;
  await Promise.all(userIds.map(async (id) => {
    if (_profileEnsured.has(id)) return;
    try {
      const { data, error } = await admin.auth.admin.getUserById(id);
      if (error || !data?.user) return;
      await ensureUserProfile(data.user as any);
    } catch (err: any) {
      console.warn('[backfillProfiles] lookup failed for', id, err?.message);
    }
  }));
}

/**
 * WHO MAY APPEAR ON A PUBLIC LEADERBOARD - ONE RULE, USED BY EVERY PUBLIC QUERY (2026-11-15).
 *
 * Switched on by the trader (Settings > Privacy & sharing) AND not removed by an admin. His ruling:
 * nobody is listed until they turn it on. Two columns on purpose - the admin's removal must survive
 * the trader flipping their own switch. Applied to /api/leaderboard, /by-session and
 * /session-names (which used to list a hidden trader's session names). NOT to the admin list, which
 * must show everyone or nobody could be restored. Expects user_profiles joined as `up`.
 */
const ON_PUBLIC_BOARD = `up.leaderboard_opt_in = true
          AND (up.leaderboard_hidden IS NULL OR up.leaderboard_hidden = false)`;

/**
 * THE NAME A PUBLIC LEADERBOARD SHOWS — never any part of an email address (2026-11-15).
 *
 * Both boards used to fall back to the email's local part ("antiperhenryotieno") when a trader had
 * no name on file. A trader switching the leaderboard on is told their NAME is shown, not their
 * address, so the fallback is now a short id. One copy here: each board had its own.
 */
function publicName(userId: string, fullName: string | null): string {
  if (fullName && fullName.trim()) return fullName.trim();
  const suffix = (userId || '').replace(/-/g, '').slice(-4).toUpperCase();
  return suffix ? `Trader #${suffix}` : 'Trader';
}

/**
 * PUT THE NAME THEY SIGNED UP WITH ONTO EVERY LEADERBOARD ROW THAT IS MISSING ONE.
 *
 * His instruction, 2026-09-04: *"autosync users must also be desplayed in the leaderboard but with
 * their names they used to signup to the journal."* The name is captured at sign-up into Supabase
 * `user_metadata.full_name` (AuthContext.tsx:157) and copied into `user_profiles` by
 * `ensureUserProfile` — but only on an authenticated request. A trader whose trades reached the
 * journal through the broker sync may not have made one, so the row comes back nameless and
 * `publicName` falls through to "Trader #A1B2" (never the email, since 2026-11-15).
 *
 * ONE COPY, CALLED BY BOTH BOARDS. This lived inline in /api/leaderboard only, which is why the
 * By Session tab — the one the page was actually calling — never resolved a name at all.
 *
 * Mutates `rows` in place. NEVER RAISES and never blocks the response: a leaderboard with a plain
 * name on it is worth far more than a 502.
 */
async function fillInSignupNames(rows: any[]): Promise<void> {
  // A MISSING NAME IS THE THING TO REPAIR, and this used to require a missing EMAIL as well.
  // `user_profiles.email` is NOT NULL, so every profile row that exists has one — which made
  // `!r.full_name && !r.email` false for exactly the row it was written to fix: a profile carrying
  // an email and a blank `full_name`. Those traders were shown as the local-part of their address
  // for ever, instead of the name they signed up with. (Found by audit, 2026-09-04.)
  const missing = rows
    .filter(r => !r.full_name || !String(r.full_name).trim())
    .map(r => r.user_id)
    .filter(Boolean);
  if (missing.length === 0) return;

  try {
    // Time-box the Supabase lookup so a slow / rate-limited / unreachable Supabase can NEVER hang
    // the whole leaderboard response — that hang is what the proxy turns into a 502 "Bad Gateway",
    // which the client then fails to JSON.parse. If it does not finish in time we return with the
    // names we already have.
    await Promise.race([
      backfillProfilesFromSupabase(missing).catch(() => {}),
      new Promise<void>(resolve => setTimeout(resolve, 4000)),
    ]);
    const { rows: refreshed } = await pool.query(
      `SELECT id, full_name FROM user_profiles WHERE id = ANY($1::varchar[])`,
      [missing],
    );
    const lookup = new Map(refreshed.map((p: any) => [p.id, p]));
    for (const r of rows) {
      const p: any = lookup.get(r.user_id);
      if (!p) continue;
      if (!r.full_name || !String(r.full_name).trim()) r.full_name = p.full_name;
    }
  } catch (err: any) {
    console.warn('[leaderboard] could not resolve signup names:', err?.message ?? err);
  }
}

export async function registerRoutes(app: Express): Promise<Server> {
  addServerLog('info', 'Server', `API server started — Node ${process.version}`);
  startPriceAlertChecker();

  // ── Health check ──────────────────────────────────────────────────────────────
  app.get('/api/health', async (_req: Request, res: Response) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok', db: 'ok', ts: Date.now() });
    } catch {
      res.status(503).json({ status: 'error', db: 'unreachable', ts: Date.now() });
    }
  });

  // ── robots.txt ────────────────────────────────────────────────────────────────
  app.get('/robots.txt', (_req: Request, res: Response) => {
    res.type('text/plain').send(
      'User-agent: *\n' +
      'Allow: /\n' +
      'Disallow: /api/\n' +
      'Disallow: /admin\n' +
      'Disallow: /journal\n' +
      'Disallow: /history\n' +
      'Disallow: /analytics\n' +
      'Disallow: /accounts\n' +
      'Disallow: /assets\n' +
      'Disallow: /auth/callback\n' +
      'Disallow: /auth/reset-password\n' +
      '\n' +
      'Sitemap: https://tradeandjournal.com/sitemap.xml\n'
    );
  });

  // ── sitemap.xml ───────────────────────────────────────────────────────────────
  app.get('/sitemap.xml', async (_req: Request, res: Response) => {
    try {
      const base = 'https://tradeandjournal.com';
      const now = new Date().toISOString().split('T')[0];

      const staticUrls = [
        { loc: '/',         priority: '1.0', changefreq: 'weekly' },
        { loc: '/blog',     priority: '0.9', changefreq: 'daily'  },
        { loc: '/calendar', priority: '0.8', changefreq: 'hourly' },
        { loc: '/support',  priority: '0.5', changefreq: 'monthly'},
        { loc: '/legal',    priority: '0.3', changefreq: 'yearly' },
      ];

      let blogRows: { slug: string; updated_at?: string }[] = [];
      try {
        const r = await pool.query<{ slug: string; updated_at: string }>(
          `SELECT slug, updated_at FROM blog_posts WHERE status='Published' ORDER BY updated_at DESC LIMIT 200`
        );
        blogRows = r.rows;
      } catch { /* blog table may not exist yet */ }

      const urlsXml = [
        ...staticUrls.map(u =>
          `  <url>\n    <loc>${base}${u.loc}</loc>\n    <lastmod>${now}</lastmod>\n    <changefreq>${u.changefreq}</changefreq>\n    <priority>${u.priority}</priority>\n  </url>`
        ),
        ...blogRows.map(p =>
          `  <url>\n    <loc>${base}/blog/${p.slug}</loc>\n    <lastmod>${(p.updated_at ?? now).split('T')[0]}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.7</priority>\n  </url>`
        ),
      ].join('\n');

      const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urlsXml}\n</urlset>`;
      res.type('application/xml').send(xml);
    } catch (err: any) {
      res.status(500).send('<!-- sitemap error -->');
    }
  });

  // Count every request for real req/sec metrics
  app.use((_req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    _reqTimestamps.push(now);
    if (_reqTimestamps.length > 5000) _reqTimestamps = _reqTimestamps.slice(-2000);
    res.on('finish', () => {
      if (res.statusCode >= 500) {
        _errorCount++;
        addServerLog('error', 'HTTP', `${_req.method} ${_req.path} → ${res.statusCode}`);
      }
    });
    next();
  });

  // ── THE JOURNAL TELLS THE BROWSER, INSTEAD OF THE BROWSER ASKING ────────────────────────────────
  //
  // Held open, and the server writes down it whenever that user's journal changes. journalPush.ts
  // explains why this is server-sent events rather than a WebSocket, and the one-process caveat.
  //
  // ⚠ AUTHENTICATED BY HEADER, WHICH IS WHY THE CLIENT CANNOT USE `EventSource`. The browser's built-in
  // EventSource cannot send an Authorization header, and the usual workaround — putting the token in the
  // query string — writes it into every access log and proxy log it passes through. So the client reads
  // this with `fetch` instead (client/src/hooks/useJournalStream.ts) and `requireAuth` is unchanged.
  //
  // NO TIMEOUT ON THIS ONE. `req.setTimeout(0)` because a request that is meant to stay open for hours
  // must not be closed by the server's own idle timer.
  app.get("/api/journal/stream", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    req.setTimeout(0);
    subscribe(auth.id, res);
  });

  app.get("/api/trades", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const trades = await storage.getTrades(auth.id);
      res.json(trades);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch trades" });
    }
  });

  app.get("/api/trades/:id", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const trade = await storage.getTradeById(req.params.id);
      if (!trade || (trade as any).userId !== auth.id) {
        return res.status(404).json({ error: "Trade not found" });
      }
      res.json(trade);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch trade" });
    }
  });

  app.post("/api/trades", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const validatedData = insertTradeSchema.parse({ ...req.body, userId: auth.id });
      const trade = await storage.createTrade({ ...validatedData, userId: auth.id } as any);
      res.status(201).json(trade);
    } catch (error) {
      res.status(400).json({ error: "Invalid trade data" });
    }
  });

  app.put("/api/trades/:id", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const existing = await storage.getTradeById(req.params.id);
      if (!existing || (existing as any).userId !== auth.id) {
        return res.status(404).json({ error: "Trade not found" });
      }
      const { userId: _ignored, ...rest } = req.body ?? {};
      const trade = await storage.updateTrade(req.params.id, rest);
      if (!trade) {
        return res.status(404).json({ error: "Trade not found" });
      }
      res.json(trade);
    } catch (error) {
      res.status(500).json({ error: "Failed to update trade" });
    }
  });

  app.delete("/api/trades/:id", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const existing = await storage.getTradeById(req.params.id);
      if (!existing || (existing as any).userId !== auth.id) {
        return res.status(404).json({ error: "Trade not found" });
      }
      const success = await storage.deleteTrade(req.params.id);
      if (!success) {
        return res.status(404).json({ error: "Trade not found" });
      }
      res.status(204).send();
    } catch (error) {
      res.status(500).json({ error: "Failed to delete trade" });
    }
  });

  // --- Current user profile + login streak ---
  app.get("/api/me/profile", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const { rows: profileRows } = await pool.query(
        `SELECT id, email, role, full_name, country, plan, status, avatar_url, created_at,
                leaderboard_opt_in, leaderboard_hidden,
                subscription_status, subscription_ends_at, journal_access_ends_at, journal_access_granted_by
         FROM user_profiles WHERE id = $1 LIMIT 1`,
        [auth.id],
      );
      const profile = profileRows[0] || null;

      // Login streak = number of consecutive days (ending today, in UTC) the
      // user has logged at least one journal entry. Uses je.created_at and
      // resolves user via session for legacy NULL-user_id rows.
      const { rows: dayRows } = await pool.query(
        `SELECT DISTINCT (je.created_at AT TIME ZONE 'UTC')::date AS day
         FROM journal_entries je
         LEFT JOIN trading_sessions ts ON ts.id = je.session_id
         WHERE COALESCE(je.user_id, ts.user_id) = $1
         ORDER BY day DESC
         LIMIT 365`,
        [auth.id],
      );

      // Longest run in the last 365 days, and the recent active days, so the profile panel can show
      // the streak as something a user can check rather than a bare number. Same dayRows — no extra
      // query. NOTE: this counts days with a JOURNAL ENTRY, not days signed in; a user who logs in
      // daily but has not journalled sees 0, which reads as broken unless the UI says what it means.
      let longestStreak = 0;
      {
        const oneDayMs = 24 * 60 * 60 * 1000;
        let run = 0;
        let prev: number | null = null;
        for (const r of dayRows) {
          const d = new Date(r.day).getTime();
          run = (prev !== null && prev - d === oneDayMs) ? run + 1 : 1;
          if (run > longestStreak) longestStreak = run;
          prev = d;
        }
      }
      const activeDays = dayRows
        .slice(0, 30)
        .map((r: any) => new Date(r.day).toISOString().slice(0, 10));

      let streak = 0;
      if (dayRows.length > 0) {
        const today = new Date();
        today.setUTCHours(0, 0, 0, 0);
        const oneDay = 24 * 60 * 60 * 1000;
        let cursor = today.getTime();
        const mostRecent = new Date(dayRows[0].day).getTime();
        // Allow streak to start either today or yesterday so a user who
        // hasn't logged today yet still sees their current streak.
        if (mostRecent === cursor || mostRecent === cursor - oneDay) {
          cursor = mostRecent;
          for (const r of dayRows) {
            const d = new Date(r.day).getTime();
            if (d === cursor) {
              streak += 1;
              cursor -= oneDay;
            } else if (d < cursor) {
              break;
            }
          }
        }
      }

      res.json({
        id:          auth.id,
        email:       profile?.email ?? null,
        fullName:    profile?.full_name ?? '',
        plan:        profile?.plan   ?? 'Free',
        subscriptionStatus: profile?.subscription_status ?? 'free',
        subscriptionEndsAt: profile?.subscription_ends_at ?? null,
        journalAccessEndsAt: profile?.journal_access_ends_at ?? null,
        journalAccessGrantedBy: profile?.journal_access_granted_by ?? null,
        role:        profile?.role   ?? 'user',
        status:      profile?.status ?? 'Active',
        country:     profile?.country ?? '',
        avatarUrl:   profile?.avatar_url ?? null,
        leaderboardOptIn: profile?.leaderboard_opt_in === true,
        // Shown on the Settings page so a trader an admin removed is told why the switch does nothing.
        leaderboardRemovedByAdmin: profile?.leaderboard_hidden === true,
        loginStreak: streak,
        longestStreak,
        activeDays,
      });
    } catch (err: any) {
      console.error('[Me/Profile] Error:', err?.message);
      res.status(500).json({ error: 'Failed to load profile' });
    }
  });

  // --- Update display name ---
  app.patch("/api/me/profile", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    const { fullName } = req.body as { fullName?: string };
    if (typeof fullName !== 'string') return res.status(400).json({ error: 'fullName required' });
    const trimmed = fullName.trim().slice(0, 100);
    try {
      await pool.query(
        `UPDATE user_profiles SET full_name = $1 WHERE id = $2`,
        [trimmed, auth.id],
      );
      res.json({ fullName: trimmed });
    } catch (err: any) {
      console.error('[Me/Profile PATCH]', err?.message);
      res.status(500).json({ error: 'Failed to update profile' });
    }
  });

  // --- Avatar upload ---
  app.post("/api/me/avatar", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const { avatarUrl } = req.body;
      if (!avatarUrl || typeof avatarUrl !== 'string') {
        return res.status(400).json({ error: 'Invalid avatar data' });
      }
      // RASTER TYPES ONLY (2026-11-15). Any data:image/ was accepted, SVG included; the framing editor
      // only ever produces these, and an SVG is a document, not a photo.
      if (!/^data:image\/(png|jpeg|webp);base64,/.test(avatarUrl)) {
        return res.status(400).json({ error: 'Use a PNG, JPEG or WebP picture.' });
      }
      if (avatarUrl.length > 300000) {
        return res.status(400).json({ error: 'Image too large. Please use a smaller image.' });
      }
      await pool.query(
        `UPDATE user_profiles SET avatar_url = $1 WHERE id = $2`,
        [avatarUrl, auth.id]
      );
      res.json({ success: true, avatarUrl });
    } catch (err: any) {
      console.error('[Me/Avatar] Error:', err?.message);
      res.status(500).json({ error: 'Failed to save avatar' });
    }
  });

  // --- Remove profile photo (Settings > Profile, 2026-11-15) — own row only ---
  app.delete("/api/me/avatar", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      await pool.query(`UPDATE user_profiles SET avatar_url = NULL WHERE id = $1`, [auth.id]);
      res.json({ success: true });
    } catch (err: any) {
      console.error('[Me/Avatar DELETE] Error:', err?.message);
      res.status(500).json({ error: 'Failed to remove photo' });
    }
  });

  // --- Privacy switches (Settings > Privacy & sharing, 2026-11-15) — own row only ---
  // Only the trader's OWN switch. The admin's removal (leaderboard_hidden) is not writable here, so a
  // removed trader cannot restore themselves. Anything but a real true/false is refused: "yes", 1 and
  // null must not be read as a choice someone did not make.
  app.patch("/api/me/privacy", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    const { leaderboardOptIn } = (req.body ?? {}) as { leaderboardOptIn?: unknown };
    if (typeof leaderboardOptIn !== 'boolean') {
      return res.status(400).json({ error: 'leaderboardOptIn must be true or false' });
    }
    try {
      await pool.query(`UPDATE user_profiles SET leaderboard_opt_in = $1 WHERE id = $2`,
                       [leaderboardOptIn, auth.id]);
      res.json({ leaderboardOptIn });
    } catch (err: any) {
      console.error('[Me/Privacy PATCH]', err?.message);
      res.status(500).json({ error: 'Failed to save' });
    }
  });

  // --- Leaderboard (public — no auth required) ---
  app.get("/api/leaderboard", async (req, res) => {
    try {
      const period = (req.query.period as string) || 'all';
      let dateFilter = '';
      if (period === 'daily')   dateFilter = `AND je.created_at >= NOW() - INTERVAL '1 day'`;
      if (period === 'weekly')  dateFilter = `AND je.created_at >= NOW() - INTERVAL '7 days'`;
      if (period === 'monthly') dateFilter = `AND je.created_at >= NOW() - INTERVAL '30 days'`;

      // NOTE: rankings are per-USER, not per-session. A user may have many
      // trading sessions; we combine the performance of all their sessions
      // into a single row.
      //
      // Some legacy journal_entries rows have a NULL user_id but a valid
      // session_id, so we resolve the owning user via trading_sessions when
      // je.user_id is missing: COALESCE(je.user_id, ts.user_id).
      const { rows } = await pool.query(`
        WITH resolved AS (
          SELECT
            COALESCE(je.user_id, ts.user_id) AS user_id,
            je.profit_loss,
            je.outcome,
            je.created_at
          FROM journal_entries je
          LEFT JOIN trading_sessions ts ON ts.id = je.session_id
          WHERE je.profit_loss IS NOT NULL
            AND (je.session_id IS NULL OR ts.id IS NOT NULL)
            ${dateFilter.replace(/je\./g, 'je.')}
        )
        SELECT
          r.user_id,
          MAX(up.full_name)                                                               AS full_name,
          MAX(up.country)                                                                 AS country,
          COUNT(*)                                                                        AS total_trades,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(r.outcome,'')) IN ('win','w','profit')
                              OR (COALESCE(r.outcome,'') = '' AND r.profit_loss > 0))     AS wins,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(r.outcome,'')) IN ('loss','l')
                              OR (COALESCE(r.outcome,'') = '' AND r.profit_loss < 0))     AS losses,
          ROUND(CAST(SUM(COALESCE(r.profit_loss, 0)) AS numeric), 2)                      AS total_pnl,
          -- Canonical profit factor: grossProfit / |grossLoss|, 999 = ∞ when no losses.
          ROUND(CAST(
            CASE
              WHEN SUM(r.profit_loss) FILTER (WHERE LOWER(COALESCE(r.outcome,'')) IN ('loss','l')
                                                 OR (COALESCE(r.outcome,'') = '' AND r.profit_loss < 0)) < 0
                THEN SUM(r.profit_loss) FILTER (WHERE LOWER(COALESCE(r.outcome,'')) IN ('win','w','profit')
                                                   OR (COALESCE(r.outcome,'') = '' AND r.profit_loss > 0))
                   / ABS(SUM(r.profit_loss) FILTER (WHERE LOWER(COALESCE(r.outcome,'')) IN ('loss','l')
                                                       OR (COALESCE(r.outcome,'') = '' AND r.profit_loss < 0)))
              WHEN SUM(r.profit_loss) FILTER (WHERE LOWER(COALESCE(r.outcome,'')) IN ('win','w','profit')
                                                 OR (COALESCE(r.outcome,'') = '' AND r.profit_loss > 0)) > 0 THEN 999
              ELSE 0
            END
          AS numeric), 3)                                                                 AS profit_factor
        FROM resolved r
        LEFT JOIN user_profiles up ON up.id = r.user_id
        WHERE r.user_id IS NOT NULL
          -- "HIDE ME" MUST MEAN HIDDEN EVERYWHERE. /api/leaderboard/by-session has always honoured
          -- this and THIS query did not, so a trader an admin had hidden stayed visible on the main
          -- board — the tab the page opens on. A privacy switch that works on one tab and not the
          -- other is worse than none. (Found by audit, 2026-09-04.)
          --
          -- NOT added to /api/admin/leaderboard/entries below, which has the same shape on purpose:
          -- the admin view must still list a hidden trader, or there is no way to un-hide them.
          AND ${ON_PUBLIC_BOARD}
        GROUP BY r.user_id
        HAVING COUNT(*) >= 1
        ORDER BY SUM(COALESCE(r.profit_loss, 0)) DESC
        LIMIT 50
      `);

      await fillInSignupNames(rows);

      // Fetch sparkline data (last 10 trade PnL values) for each user
      const userIds = rows.map((r: any) => r.user_id).filter(Boolean);
      let sparklines: Record<string, number[]> = {};
      if (userIds.length > 0) {
        const placeholders = userIds.map((_: any, i: number) => `$${i + 1}`).join(',');
        // Resolve user_id via session for legacy entries with NULL user_id,
        // so the sparkline reflects all sessions belonging to the user.
        const { rows: sparkRows } = await pool.query(`
          SELECT user_id, profit_loss, created_at
          FROM (
            SELECT
              COALESCE(je.user_id, ts.user_id) AS user_id,
              je.profit_loss,
              je.created_at,
              ROW_NUMBER() OVER (
                PARTITION BY COALESCE(je.user_id, ts.user_id)
                ORDER BY je.created_at DESC
              ) AS rn
            FROM journal_entries je
            LEFT JOIN trading_sessions ts ON ts.id = je.session_id
            WHERE COALESCE(je.user_id, ts.user_id) IN (${placeholders})
              AND je.profit_loss IS NOT NULL
          ) sub
          WHERE rn <= 10
          ORDER BY user_id, created_at ASC
        `, userIds);

        for (const row of sparkRows) {
          if (!sparklines[row.user_id]) sparklines[row.user_id] = [];
          sparklines[row.user_id].push(parseFloat(row.profit_loss));
        }
      }

      function avatarFor(name: string): string {
        const parts = name.trim().split(/\s+/).filter(Boolean);
        if (parts.length >= 2) {
          return (parts[0][0] + parts[1][0]).toUpperCase();
        }
        const cleaned = name.replace(/[^A-Za-z0-9]/g, '');
        return cleaned.slice(0, 2).toUpperCase() || 'TR';
      }

      const leaderboard = rows.map((r: any, index: number) => {
        const trades   = parseInt(r.total_trades);
        const wins     = parseInt(r.wins);
        const losses   = parseInt(r.losses);
        const decisive = wins + losses;   // break-evens excluded (canonical)
        const winRate  = decisive > 0 ? Math.round((wins / decisive) * 1000) / 10 : 0;
        const rawPnl   = parseFloat(r.total_pnl) || 0;
        const pf       = parseFloat(r.profit_factor) || 0;   // 999 = ∞ sentinel
        const growth   = sparklines[r.user_id] || [0];
        const name     = publicName(r.user_id, r.full_name);

        return {
          rank:         index + 1,
          userId:       r.user_id,
          name,
          avatar:       avatarFor(name),
          country:      r.country || '',
          pnl:          rawPnl,
          winRate,
          trades,
          profitFactor: parseFloat(pf.toFixed(2)),
          growth,
        };
      });

      const totalPnl     = leaderboard.reduce((s: number, t: any) => s + t.pnl, 0);
      const avgWinRate   = leaderboard.length ? Math.round(leaderboard.reduce((s: number, t: any) => s + t.winRate, 0) / leaderboard.length) : 0;
      const totalTrades  = leaderboard.reduce((s: number, t: any) => s + t.trades, 0);

      res.json({ leaderboard, summary: { totalPnl, avgWinRate, totalTrades, activeTraders: leaderboard.length } });
    } catch (error) {
      console.error('[Leaderboard] Error:', error);
      res.status(500).json({ error: 'Failed to fetch leaderboard' });
    }
  });

  // --- Leaderboard: per-session ranking ---
  app.get("/api/leaderboard/by-session", async (req, res) => {
    try {
      // leaderboard_hidden is guaranteed by docker-migrate.sql — no per-request DDL.
      const period      = (req.query.period      as string) || 'all';
      const sessionName = (req.query.session_name as string) || '';

      let dateFilter = '';
      if (period === 'daily')   dateFilter = `AND je.created_at >= NOW() - INTERVAL '1 day'`;
      if (period === 'weekly')  dateFilter = `AND je.created_at >= NOW() - INTERVAL '7 days'`;
      if (period === 'monthly') dateFilter = `AND je.created_at >= NOW() - INTERVAL '30 days'`;

      const nameFilter = sessionName ? `AND ts.session_name = $1` : '';
      const params     = sessionName ? [sessionName] : [];

      // One row per (trading_session, user) — no cross-session aggregation.
      const { rows } = await pool.query(`
        SELECT
          ts.id                                                                              AS session_id,
          ts.session_name,
          COALESCE(je.user_id, ts.user_id)                                                   AS user_id,
          MAX(up.full_name)                                                                  AS full_name,
          MAX(up.country)                                                                    AS country,
          COUNT(*)                                                                           AS total_trades,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(je.outcome,'')) IN ('win','w','profit')
                              OR (COALESCE(je.outcome,'') = '' AND je.profit_loss > 0))      AS wins,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(je.outcome,'')) IN ('loss','l')
                              OR (COALESCE(je.outcome,'') = '' AND je.profit_loss < 0))      AS losses,
          ROUND(CAST(SUM(COALESCE(je.profit_loss, 0)) AS numeric), 2)                        AS total_pnl,
          -- Canonical profit factor: grossProfit / |grossLoss|, 999 = ∞ when no losses.
          ROUND(CAST(
            CASE
              WHEN SUM(je.profit_loss) FILTER (WHERE LOWER(COALESCE(je.outcome,'')) IN ('loss','l')
                                                  OR (COALESCE(je.outcome,'') = '' AND je.profit_loss < 0)) < 0
                THEN SUM(je.profit_loss) FILTER (WHERE LOWER(COALESCE(je.outcome,'')) IN ('win','w','profit')
                                                    OR (COALESCE(je.outcome,'') = '' AND je.profit_loss > 0))
                   / ABS(SUM(je.profit_loss) FILTER (WHERE LOWER(COALESCE(je.outcome,'')) IN ('loss','l')
                                                        OR (COALESCE(je.outcome,'') = '' AND je.profit_loss < 0)))
              WHEN SUM(je.profit_loss) FILTER (WHERE LOWER(COALESCE(je.outcome,'')) IN ('win','w','profit')
                                                  OR (COALESCE(je.outcome,'') = '' AND je.profit_loss > 0)) > 0 THEN 999
              ELSE 0
            END
          AS numeric), 3)                                                                    AS profit_factor
        FROM trading_sessions ts
        JOIN journal_entries je ON je.session_id = ts.id
        LEFT JOIN user_profiles up ON up.id = COALESCE(je.user_id, ts.user_id)
        WHERE je.profit_loss IS NOT NULL
          AND ${ON_PUBLIC_BOARD}
          ${dateFilter}
          ${nameFilter}
        GROUP BY ts.id, ts.session_name, COALESCE(je.user_id, ts.user_id)
        HAVING COUNT(*) >= 1
        ORDER BY SUM(COALESCE(je.profit_loss, 0)) DESC
        LIMIT 100
      `, params);

      // THE SAME NAME LOOKUP THE OVERALL BOARD GETS. This board had none, so a trader whose
      // `user_profiles` row carries no full name was rendered as their email local-part or
      // "Trader #A1B2" here while showing correctly on the other tab. (Found by audit, 2026-09-04.)
      await fillInSignupNames(rows);

      // Sparklines per session
      const sessionIds = rows.map((r: any) => r.session_id).filter(Boolean);
      let sparklines: Record<string, number[]> = {};
      if (sessionIds.length > 0) {
        const placeholders = sessionIds.map((_: any, i: number) => `$${i + 1}`).join(',');
        const { rows: sparkRows } = await pool.query(`
          SELECT session_id, profit_loss, created_at
          FROM (
            SELECT je.session_id, je.profit_loss, je.created_at,
              ROW_NUMBER() OVER (PARTITION BY je.session_id ORDER BY je.created_at DESC) AS rn
            FROM journal_entries je
            WHERE je.session_id IN (${placeholders}) AND je.profit_loss IS NOT NULL
          ) sub
          WHERE rn <= 10
          ORDER BY session_id, created_at ASC
        `, sessionIds);
        for (const row of sparkRows) {
          if (!sparklines[row.session_id]) sparklines[row.session_id] = [];
          sparklines[row.session_id].push(parseFloat(row.profit_loss));
        }
      }

      function avatarFor(name: string): string {
        const parts = name.trim().split(/\s+/).filter(Boolean);
        if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
        const cleaned = name.replace(/[^A-Za-z0-9]/g, '');
        return cleaned.slice(0, 2).toUpperCase() || 'TR';
      }

      const leaderboard = rows.map((r: any, index: number) => {
        const trades   = parseInt(r.total_trades);
        const wins     = parseInt(r.wins);
        const losses   = parseInt(r.losses);
        const decisive = wins + losses;   // break-evens excluded (canonical)
        const winRate  = decisive > 0 ? Math.round((wins / decisive) * 1000) / 10 : 0;
        const rawPnl   = parseFloat(r.total_pnl) || 0;
        const pf       = parseFloat(r.profit_factor) || 0;   // 999 = ∞ sentinel
        const name     = publicName(r.user_id, r.full_name);
        return {
          rank:         index + 1,
          sessionId:    r.session_id,
          sessionName:  r.session_name,
          userId:       r.user_id,
          name,
          avatar:       avatarFor(name),
          country:      r.country || '',
          pnl:          rawPnl,
          winRate,
          trades,
          profitFactor: parseFloat(pf.toFixed(2)),
          growth:       sparklines[r.session_id] || [0],
        };
      });

      const totalPnl    = leaderboard.reduce((s: number, t: any) => s + t.pnl, 0);
      const totalTrades = leaderboard.reduce((s: number, t: any) => s + t.trades, 0);
      res.json({ leaderboard, summary: { totalPnl, totalTrades, activeTraders: leaderboard.length } });
    } catch (error) {
      console.error('[Leaderboard/by-session] Error:', error);
      res.status(500).json({ error: 'Failed to fetch session leaderboard' });
    }
  });

  // ── Admin: leaderboard entries (all users incl. hidden) ───────────────────────
  app.get("/api/admin/leaderboard/entries", requireAdmin, async (_req: Request, res: Response) => {
    try {
      // Ensure the column exists even if db-init hasn't run yet in this server session
      await pool.query(`ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS leaderboard_hidden BOOLEAN DEFAULT false`).catch(() => {});
      const { rows } = await pool.query(`
        WITH resolved AS (
          SELECT
            COALESCE(je.user_id, ts.user_id) AS user_id,
            je.profit_loss,
            je.outcome,
            je.session_id
          FROM journal_entries je
          LEFT JOIN trading_sessions ts ON ts.id = je.session_id
          WHERE je.profit_loss IS NOT NULL
            AND (je.session_id IS NULL OR ts.id IS NOT NULL)
        )
        SELECT
          r.user_id,
          MAX(up.full_name)                                                                   AS full_name,
          MAX(up.email)                                                                       AS email,
          MAX(up.country)                                                                     AS country,
          COALESCE(bool_or(up.leaderboard_hidden), false)                                     AS hidden,
          COALESCE(bool_or(up.leaderboard_opt_in), false)                                     AS opted_in,
          COUNT(DISTINCT r.session_id)                                                        AS session_count,
          COUNT(*)                                                                            AS total_trades,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(r.outcome,'')) IN ('win','w','profit')
                              OR (COALESCE(r.outcome,'') = '' AND r.profit_loss > 0))         AS wins,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(r.outcome,'')) IN ('loss','l')
                              OR (COALESCE(r.outcome,'') = '' AND r.profit_loss < 0))         AS losses,
          ROUND(CAST(SUM(COALESCE(r.profit_loss, 0)) AS numeric), 2)                          AS total_pnl
        FROM resolved r
        LEFT JOIN user_profiles up ON up.id = r.user_id
        WHERE r.user_id IS NOT NULL
        GROUP BY r.user_id
        ORDER BY SUM(COALESCE(r.profit_loss, 0)) DESC
        LIMIT 500
      `);
      const mapped = rows.map((r: any) => {
        const trades   = parseInt(r.total_trades) || 0;
        const wins     = parseInt(r.wins) || 0;
        const losses   = parseInt(r.losses) || 0;
        const decisive = wins + losses;   // break-evens excluded (canonical)
        const name    = r.full_name?.trim() || r.email?.split('@')[0] || `Trader #${(r.user_id || '').slice(-4).toUpperCase()}`;
        return {
          userId: r.user_id, name, email: r.email || '', country: r.country || '',
          hidden: r.hidden === true || r.hidden === 't',
          optedIn: r.opted_in === true || r.opted_in === 't',
          sessions: parseInt(r.session_count) || 0, trades,
          winRate: decisive > 0 ? Math.round((wins / decisive) * 1000) / 10 : 0,
          pnl: parseFloat(r.total_pnl) || 0,
        };
      });
      res.json({ entries: mapped });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Admin: hide/restore user from leaderboard ─────────────────────────────────
  app.patch("/api/admin/leaderboard/:userId", requireAdmin, async (req: Request, res: Response) => {
    const { userId } = req.params;
    const { hidden } = req.body as { hidden: boolean };
    try {
      await pool.query(`ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS leaderboard_hidden BOOLEAN DEFAULT false`).catch(() => {});
      await db.update(userProfiles).set({ leaderboardHidden: hidden }).where(eq(userProfiles.id, userId));
      res.json({ ok: true, userId, hidden });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Admin: every trading session (all users) + precise per-session delete ─────
  app.get("/api/admin/sessions", requireAdmin, async (_req: Request, res: Response) => {
    try {
      const { rows } = await pool.query(`
        SELECT
          ts.id, ts.session_name, ts.user_id, ts.starting_balance, ts.status, ts.created_at,
          MAX(up.full_name) AS full_name, MAX(up.email) AS email, MAX(up.country) AS country,
          COUNT(je.id) FILTER (WHERE je.profit_loss IS NOT NULL)                               AS trades,
          COUNT(je.id)                                                                          AS entries,
          COUNT(je.id) FILTER (WHERE LOWER(COALESCE(je.outcome,'')) IN ('win','w','profit')
                                  OR (COALESCE(je.outcome,'') = '' AND je.profit_loss > 0))     AS wins,
          ROUND(CAST(COALESCE(SUM(je.profit_loss), 0) AS numeric), 2)                           AS pnl,
          MAX(je.created_at)                                                                    AS last_activity
        FROM trading_sessions ts
        LEFT JOIN user_profiles up ON up.id = ts.user_id
        LEFT JOIN journal_entries je ON je.session_id = ts.id
        GROUP BY ts.id, ts.session_name, ts.user_id, ts.starting_balance, ts.status, ts.created_at
        ORDER BY MAX(je.created_at) DESC NULLS LAST, ts.created_at DESC
      `);
      const sessions = rows.map((r: any) => {
        const trades = parseInt(r.trades) || 0;
        const wins   = parseInt(r.wins)   || 0;
        const owner  = (r.full_name && r.full_name.trim())
          || (r.email ? r.email.split('@')[0] : null) || 'Unknown';
        return {
          id: r.id, name: r.session_name, userId: r.user_id,
          owner, email: r.email, country: r.country,
          startingBalance: parseFloat(r.starting_balance) || 0,
          status: r.status, createdAt: r.created_at, lastActivity: r.last_activity,
          trades, entries: parseInt(r.entries) || 0,
          winRate: trades > 0 ? Math.round((wins / trades) * 1000) / 10 : 0,
          pnl: parseFloat(r.pnl) || 0,
        };
      });
      res.json({ sessions });
    } catch (error) {
      console.error('[Admin/sessions] Error:', error);
      res.status(500).json({ error: 'Failed to load sessions' });
    }
  });

  // Delete ONE session + its journal entries only (transactional). The owner's
  // account and their OTHER sessions are untouched — this is precise per-session,
  // not a per-user wipe.
  app.delete("/api/admin/sessions/:id", requireAdmin, async (req: Request, res: Response) => {
    try {
      const ok = await storage.deleteSession(req.params.id);
      if (!ok) return res.status(404).json({ error: 'Session not found' });
      res.json({ success: true });
    } catch (error) {
      console.error('[Admin/sessions] Delete error:', error);
      res.status(500).json({ error: 'Failed to delete session' });
    }
  });

  // --- Signal platform audit trail (signal_events) ---
  // The Python signal platform writes every stage of a signal's life here — built, validated, saved,
  // dispatched, delivered, dropped — plus `evaluated` strategy-state changes. It had NO reader
  // outside the container, which is exactly why "check the events and confirm the strategy is
  // working" could not be answered: the data existed and nothing could see it.
  //
  // requireAdmin (X-Admin-Secret header) is deliberate — these rows expose strategy internals and
  // must not sit on a public route the way /api/trading-signals does.
  /**
   * THE SYNC'S OWN AUDIT TRAIL — what happened to a trade on its way into the journal.
   *
   * His instruction, 2026-09-02: *"persist every memory that we might need either for fixes, error
   * tracing or for records. I dont want to here that we redeployed and the memory was wiped so we
   * cant know what happened."* This is how you read it back. Rows survive every deploy; the
   * container log does not.
   *
   * Same shape and same guard as /api/admin/signal-events, which solved this for signals first.
   */
  // ── HOW CLOSE ARE WE TO THE CEILING, RIGHT NOW ──────────────────────────────────────────────────
  //
  // ADDED BECAUSE THE ANSWER WAS UNREADABLE. Accounts-per-socket and pool usage were printed once, at
  // boot, into a log that holds roughly two minutes of history — so "how many users can this carry?"
  // could not be answered from a running system at all, only from a boot line nobody caught in time.
  // A capacity limit you cannot read is a capacity limit you cannot manage.
  //
  // `accounts` above `sockets` is the whole point of socket sharing: while they are equal, connections
  // still grow one-for-one with users, which is the ceiling this is all meant to remove.
  // ── FORCE ONE ACCOUNT'S PASS TO BE REPLACED, SO THE DETECTION CAN BE PROVEN ─────────────────────
  //
  // WHY THIS EXISTS. cTrader ends a single account's session whenever its pass is replaced, leaving the
  // socket healthy and that one account silently unfed (docs/OPEN.md D53). The handler for that is built
  // and deployed, but it had no way of being PROVEN, because a pass is only replaced when it is within an
  // hour of expiring (`healthWatchdog.ts:97`) and one lasts about 30 days. "Wait for it to happen" meant
  // parking the whole polling reduction for a month, which is not caution, it is drift.
  //
  // WHAT IT IS SAFE TO DO. A pass is stored PER BROKER ACCOUNT (`refreshCTraderToken` reads that row's
  // own `passwordEnc`, and the in-flight guard is keyed by account id), so replacing one account's pass
  // cannot disturb another's. `accountId` is REQUIRED and there is no default: this must never be
  // fireable at "whatever account comes first", because the signal platform reads one of them and its
  // pass is the one thing that must not be pulled out from under it.
  app.post("/api/admin/ctrader/force-token-refresh", requireAdmin, async (req: Request, res: Response) => {
    const accountId = String((req.body ?? {}).accountId ?? '').trim();
    if (!accountId) return res.status(400).json({ error: "accountId is required — this is deliberately not defaultable" });
    try {
      const { rows } = await pool.query(
        `SELECT id, platform, password_enc FROM broker_accounts WHERE id = $1`, [accountId]);
      const row = rows[0];
      if (!row) return res.status(404).json({ error: "no such broker account" });
      if (String(row.platform).toLowerCase() !== 'ctrader') {
        return res.status(400).json({ error: `account is ${row.platform}, not cTrader` });
      }
      console.log(`[admin] forcing a pass refresh for cTrader account ${accountId} — expect a `
                  + `session-lost event for this account and no other`);
      // FORCED, and through the shared record (22 Nov 2026) — the function re-reads the full account, so the whole family
      // and every process get the new token, not just this account's copy.
      const fresh = await refreshCTraderToken({ id: row.id, platform: row.platform,
                                                passwordEnc: row.password_enc } as any, { force: true });
      res.json({
        accountId,
        refreshed: fresh !== null,
        // null means the refresh pass itself is spent — that account needs re-connecting by hand, and
        // saying so is the point: it is a real state, not a transient error.
        note: fresh ? "pass replaced; cTrader should now end this account's old session"
                    : "refresh failed — the refresh pass is spent and this account needs reconnecting",
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message ?? String(err) });
    }
  });

  app.get("/api/admin/ctrader-capacity", requireAdmin, async (_req: Request, res: Response) => {
    const { readUsage } = await import("./services/ctraderUsage");
    const hub  = hubStats();
    const pool = poolStats();
    res.json({
      accounts:          hub.accounts,
      sockets:           hub.hubs,
      accountsPerSocket: hub.perHub,
      maxAccountsPerSocket: ACCOUNTS_PER_CONN,
      connectionsHeld:   pool.held,
      connectionsMax:    pool.max,
      sharingIsOn:       hub.accounts > hub.hubs,
      // The arithmetic, stated rather than left to be re-derived: how many accounts this process could
      // carry feeds for if every socket filled up. NOT a user count and NOT a tested limit — the
      // database pool (20, db.ts:65) and the 2 shared CPUs bind well before this does.
      feedCeilingIfSocketsFill: pool.max * ACCOUNTS_PER_CONN,
      // ALL THREE PROGRAMS ON THE ONE SHARED cTRADER APP (22 Nov 2026, services/ctraderUsage.ts): website, signal
      // engine and copier each report what they hold; `held` / `max` are the totals of the rows still being written.
      wholeApp:          await readUsage().catch(() => null),
    });
  });

  app.get("/api/admin/sync-events", requireAdmin, async (req: Request, res: Response) => {
    try {
      const { account, externalId, stage, since, limit = "200" } = req.query as Record<string, string>;
      const where: string[] = [];
      const params: any[] = [];
      const add = (clause: string, value: any) => { params.push(value); where.push(`${clause} $${params.length}`); };
      if (account)    add("broker_account_id =", account);
      if (externalId) add("external_id =", externalId);
      if (stage)      add("stage =", stage);
      // `since` accepts an interval like '2 hours' or an ISO timestamp; default to a day so a bare
      // call stays cheap on an append-only table.
      params.push(since && /^\d/.test(since) ? since : (since ?? '1 day'));
      where.push(/^\d{4}-/.test(since ?? '')
        ? `created_at >= $${params.length}::timestamp`
        : `created_at >= NOW() - $${params.length}::interval`);
      params.push(Math.min(parseInt(limit, 10) || 200, 1000));
      const { rows } = await pool.query(
        `SELECT id, broker_account_id, external_id, symbol, stage, detail, created_at
           FROM sync_events
          WHERE ${where.join(' AND ')}
          ORDER BY created_at DESC
          LIMIT $${params.length}`, params);
      return res.json(rows);
    } catch (error) {
      console.error('[Admin/sync-events]', error);
      return res.status(500).json({ error: 'Failed to fetch sync events' });
    }
  });

  app.get("/api/admin/signal-events", requireAdmin, async (req: Request, res: Response) => {
    try {
      const { strategy, symbol, stage, since, limit = "200" } = req.query as Record<string, string>;
      const where: string[] = [];
      const params: any[] = [];
      const add = (clause: string, value: any) => { params.push(value); where.push(`${clause} $${params.length}`); };
      if (strategy) add("strategy =", strategy);
      if (symbol)   add("symbol =", symbol);
      if (stage)    add("stage =", stage);
      // `since` accepts an interval like '2 hours' or an ISO timestamp; default to the last day so a
      // bare call is cheap on an append-only table.
      if (since && /^\d+\s+(minute|hour|day|week)s?$/.test(since)) {
        where.push(`created_at > now() - interval '${since}'`);
      } else if (since) {
        add("created_at >", since);
      } else {
        where.push(`created_at > now() - interval '1 day'`);
      }
      const n = Math.min(Math.max(parseInt(limit, 10) || 200, 1), 1000);
      params.push(n);
      const { rows } = await pool.query(
        `SELECT id, signal_id, strategy, symbol, stage, detail, created_at
           FROM signal_events
          ${where.length ? "WHERE " + where.join(" AND ") : ""}
          ORDER BY created_at DESC
          LIMIT $${params.length}`, params);
      res.json(rows);
    } catch (error) {
      console.error('[Admin/signal-events]', error);
      res.status(500).json({ error: 'Failed to fetch signal events' });
    }
  });

  /**
   * EVERY ORDER THE AUTO-TRADER SENT, AND EVERY SIGNAL IT DID NOT ACT ON — the admin Autotrade screen.
   *
   * His question, 2026-09-15: *"Is autotrader even taking trades anymore?"* It could only be answered
   * from the broker's own order history, because a refusal lived in a Telegram DM and a container log
   * line that every deploy erases. Orders come from `autotrade_orders`, each with the synced trade it
   * opened (matched on the broker's entry order id) so a closed trade shows its result. Refusals,
   * broker rejections, withdrawals and failures come from the rows
   * `signal_platform/execution/decision_log.py` writes to `signal_events`.
   */
  const AUTOTRADE_STAGES = ['autotrade_placed', 'autotrade_refused', 'autotrade_rejected',
                            'autotrade_cancelled', 'autotrade_failed', 'autotrade_offered'];
  // ── THE TRADING MODE — the Autotrade page's two switches (16 Nov 2026) ─────────────────────────
  // ONE value: off | auto | confirm (`server/lib/tradeMode.ts`). His rule: Autotrade and DM
  // confirmation are never on together. Admin only; the value is checked against the three words.
  app.get("/api/admin/trade-mode", requireAdmin, async (_req: Request, res: Response) => {
    try {
      return res.json(await readTradeMode());
    } catch (error) {
      console.error('[Admin/trade-mode]', error);
      return res.status(500).json({ error: 'Could not read the trading mode' });
    }
  });
  app.put("/api/admin/trade-mode", requireAdmin, async (req: Request, res: Response) => {
    const mode = req.body?.mode;
    if (!isTradeMode(mode)) return res.status(400).json({ error: 'mode must be off, auto or confirm' });
    try {
      const by = String((req as any).adminUser?.email || (req as any).adminUser?.id || 'admin');
      const state = await writeTradeMode(mode, by);
      console.log(`[Admin/trade-mode] set to ${mode.toUpperCase()} by ${by}`);
      return res.json(state);
    } catch (error) {
      console.error('[Admin/trade-mode]', error);
      return res.status(500).json({ error: 'Could not save the trading mode' });
    }
  });

  // ── THE ENGINE SETTINGS (19 Nov 2026) — the values he changes from time to time, moved off Coolify ─────────────
  // `server/lib/engineSettings.ts`. Admin only. PUT { name, value } saves one; value null deletes the row so the
  // Coolify / code value applies again. Only names on the shared list are accepted, each checked against it.
  app.get("/api/admin/engine-settings", requireAdmin, async (_req: Request, res: Response) => {
    try {
      const { readEngineSettings } = await import("./lib/engineSettings");
      return res.json(await readEngineSettings());
    } catch (error) {
      console.error('[Admin/engine-settings]', error);
      return res.status(500).json({ error: 'Could not read the engine settings' });
    }
  });
  app.put("/api/admin/engine-settings", requireAdmin, async (req: Request, res: Response) => {
    try {
      const { findSetting, checkValue, writeEngineSetting, readEngineSettings } = await import("./lib/engineSettings");
      const setting = findSetting(req.body?.name);
      if (!setting) return res.status(400).json({ error: 'unknown setting' });
      let value: string | null = null;
      if (req.body?.value !== null) {
        const checked = checkValue(setting, req.body?.value);
        if ('error' in checked) return res.status(400).json({ error: `${setting.label} ${checked.error}` });
        value = checked.value;
      }
      const by = String((req as any).adminUser?.email || (req as any).adminUser?.id || 'admin');
      await writeEngineSetting(setting, value, by);
      console.log(`[Admin/engine-settings] ${setting.name} ${value === null ? 'reset to default' : `= ${JSON.stringify(value)}`} by ${by}`);
      return res.json(await readEngineSettings());
    } catch (error) {
      console.error('[Admin/engine-settings]', error);
      return res.status(500).json({ error: 'Could not save the setting' });
    }
  });

  // SETTINGS VAULT RESTORE (17 Nov 2026) — `scripts/vault/restore.mjs` sends the decrypted settings TABLES here after a
  // move. Admin only. Body: { tables: { <table>: [rows] } }; only the fixed vault tables are written (`VAULT_TABLES`).
  app.post("/api/admin/vault/restore-tables", requireAdmin, async (req: Request, res: Response) => {
    try {
      const { restoreTables } = await import("./lib/settingsVault");
      const tables = (req.body && typeof req.body.tables === "object") ? req.body.tables : null;
      if (!tables) return res.status(400).json({ error: "body must be { tables: { <table>: [rows] } }" });
      return res.json({ ok: true, restored: await restoreTables(tables) });
    } catch (err: any) {
      return res.status(500).json({ ok: false, error: `${err?.name ?? "Error"}: ${String(err?.message).slice(0, 200)}` });
    }
  });

  // "Send a test card" — the live end-to-end check of DM confirmation (16 Nov 2026). Places nothing.
  app.post("/api/admin/trade-mode/test-card", requireAdmin, async (req: Request, res: Response) => {
    try {
      const by = String((req as any).adminUser?.email || (req as any).adminUser?.id || 'admin');
      const id = await requestTestCard(by);
      console.log(`[Admin/trade-mode] test card ${id} requested by ${by}`);
      return res.json({ id });
    } catch (error) {
      console.error('[Admin/trade-mode/test-card]', error);
      return res.status(500).json({ error: 'Could not request a test card' });
    }
  });

  app.get("/api/admin/autotrade", requireAdmin, async (req: Request, res: Response) => {
    try {
      // AT MOST 30 DAYS: `signal_events` is purged after 30, so a longer window would show orders whose
      // refusals had already been deleted, and read as if nothing had ever been refused.
      const days = Math.min(Math.max(parseInt(String(req.query.days ?? '14'), 10) || 14, 1), 30);
      const [orders, decisions] = await Promise.all([
        pool.query(
          `SELECT ao.order_id, ao.signal_id, ao.strategy, ao.symbol, ao.side, ao.entry_price, ao.stop_loss,
                  ao.take_profit, ao.lots, ao.placed_at, ao.filled_at, ao.fill_price, ao.status,
                  st.close_time, st.close_price, st.profit_loss
             FROM autotrade_orders ao
             LEFT JOIN LATERAL (
               SELECT close_time, close_price, profit_loss FROM synced_trades
                WHERE entry_order_id = ao.order_id
                ORDER BY close_time DESC NULLS LAST LIMIT 1
             ) st ON TRUE
            WHERE ao.placed_at >= NOW() - make_interval(days => $1::int)
            ORDER BY ao.placed_at DESC
            LIMIT 500`, [days]),
        pool.query(
          `SELECT id, signal_id, strategy, symbol, stage, detail, created_at
             FROM signal_events
            WHERE stage = ANY($1::text[]) AND created_at >= NOW() - make_interval(days => $2::int)
            ORDER BY created_at DESC
            LIMIT 1000`, [AUTOTRADE_STAGES, days]),
      ]);
      return res.json({ days, orders: orders.rows, decisions: decisions.rows });
    } catch (error) {
      console.error('[Admin/autotrade]', error);
      return res.status(500).json({ error: 'Failed to fetch autotrade orders' });
    }
  });

  // --- Leaderboard: distinct session names (for filter dropdown) ---
  app.get("/api/leaderboard/session-names", async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT ts.session_name, COUNT(DISTINCT ts.id) AS cnt
        FROM trading_sessions ts
        JOIN journal_entries je ON je.session_id = ts.id
        -- The filter dropdown is public too: it used to list the session names of hidden traders.
        LEFT JOIN user_profiles up ON up.id = COALESCE(je.user_id, ts.user_id)
        WHERE je.profit_loss IS NOT NULL
          AND ${ON_PUBLIC_BOARD}
        GROUP BY ts.session_name
        ORDER BY COUNT(DISTINCT ts.id) DESC, ts.session_name ASC
        LIMIT 100
      `);
      res.json({ sessionNames: rows.map((r: any) => r.session_name) });
    } catch (error) {
      console.error('[Leaderboard/session-names] Error:', error);
      res.status(500).json({ error: 'Failed to fetch session names' });
    }
  });

  // --- Market Session Clock (public — no auth required) ---
  // Returns the 4 standard forex sessions with live active status.
  // Used by the signal platform to determine valid trading windows.
  app.get("/api/market-sessions", (_req, res) => {
    // Session windows are computed LIVE from each financial centre's real
    // timezone, so Daylight Saving Time is always correct: London/New York shift
    // in Northern winter, Sydney shifts in Australian summer (its DST is the
    // opposite season). Local hours follow the standard forex convention
    // (08:00–17:00; Tokyo 09:00–18:00) — this keeps the page in step with Google.
    const SESSION_DEFS = [
      { name: "Sydney",   tz: "Australia/Sydney", open: 8, close: 17 },
      { name: "Tokyo",    tz: "Asia/Tokyo",       open: 9, close: 18 },
      { name: "London",   tz: "Europe/London",    open: 8, close: 17 },
      { name: "New York", tz: "America/New_York", open: 8, close: 17 },
    ];

    const now = new Date();
    // Current UTC offset (whole hours) for an IANA zone — reflects live DST.
    const offsetHours = (tz: string): number => {
      const inTz  = new Date(now.toLocaleString("en-US", { timeZone: tz }));
      const inUtc = new Date(now.toLocaleString("en-US", { timeZone: "UTC" }));
      return Math.round((inTz.getTime() - inUtc.getTime()) / 3_600_000);
    };
    const wrap = (h: number): number => ((h % 24) + 24) % 24;

    const utcHour   = now.getUTCHours() + now.getUTCMinutes() / 60;
    const dayOfWeek = now.getUTCDay();
    // Forex week: opens Sun 22:00 UTC, closes Fri 22:00 UTC; closed all Saturday.
    // (Replaces the old coarse Sat/Sun check so the Fri-22:00 close and Sun-22:00
    // reopen are exact — keeps the page and the scanner's session feed accurate.)
    const isClosed =
      dayOfWeek === 6 ||
      (dayOfWeek === 0 && utcHour < 22) ||
      (dayOfWeek === 5 && utcHour >= 22);

    const sessions = SESSION_DEFS.map(s => {
      const off      = offsetHours(s.tz);
      const openUTC  = wrap(s.open  - off);
      const closeUTC = wrap(s.close - off);
      let active = false;
      if (!isClosed) {
        active = openUTC < closeUTC
          ? utcHour >= openUTC && utcHour < closeUTC
          : utcHour >= openUTC || utcHour < closeUTC;
      }
      return { name: s.name, openUTC, closeUTC, isActive: active };
    });

    res.json({
      utcHour:   Math.round(utcHour * 100) / 100,
      isWeekend: isClosed,   // now reflects true forex-closed state, not just Sat/Sun
      anyActive: sessions.some(s => s.isActive),
      sessions,
    });
  });

  // --- Session Routes ---
  app.get("/api/sessions", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const sessions = await storage.getSessions(auth.id);
      // Tag broker-account-backed sessions so the manual-session grid can hide them
      // server-side. Doing it here (not via a separate client /api/broker-accounts query
      // that may be empty/stale at first render) is what stops broker accounts from leaking
      // into the Sessions creation page. The rows stay in /api/sessions so the per-account
      // dashboard still resolves.
      let brokerSessionIds = new Set<string>();
      try {
        const accts = await storage.getBrokerAccounts(auth.id);
        brokerSessionIds = new Set(accts.map((a: any) => a.defaultSessionId).filter(Boolean) as string[]);
      } catch { /* best-effort flag — never block the sessions list */ }
      res.json(sessions.map((s: any) => ({ ...s, brokerBacked: brokerSessionIds.has(s.id) })));
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch sessions" });
    }
  });

  app.get("/api/sessions/:id", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const session = await storage.getSessionById(req.params.id);
      if (!session || session.userId !== auth.id) {
        return res.status(404).json({ error: "Session not found" });
      }
      res.json(session);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch session" });
    }
  });

  // ── FIX 1: GET /api/sessions/:id/balance ─────────────────────────────────
  // Returns the current running balance for a session.
  // Used by useSessionBalance hook in the frontend.
  app.get("/api/sessions/:id/balance", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const session = await storage.getSessionById(req.params.id);
      if (!session || session.userId !== auth.id) {
        return res.status(404).json({ error: "Session not found" });
      }
      const summary = await getCurrentBalance(req.params.id);
      res.json(summary);
    } catch (error: any) {
      console.error("[Routes] Balance fetch error:", error);
      res.status(404).json({ error: error?.message ?? "Failed to fetch balance" });
    }
  });

  app.post("/api/sessions", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      // Always bind the session to the authenticated user — never trust a
      // client-supplied userId.
      const validatedData = insertTradingSessionSchema.parse({
        ...req.body,
        userId: auth.id,
      });
      const session = await storage.createSession({ ...validatedData, userId: auth.id });
      res.status(201).json(session);
    } catch (error) {
      console.error("[Routes] Create session error:", error);
      res.status(400).json({
        error: "Invalid session data",
        details: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.put("/api/sessions/:id", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const existing = await storage.getSessionById(req.params.id);
      if (!existing || existing.userId !== auth.id) {
        return res.status(404).json({ error: "Session not found" });
      }
      const { userId: _ignored, ...rest } = req.body ?? {};
      const session = await storage.updateSession(req.params.id, rest);
      if (!session) return res.status(404).json({ error: "Session not found" });
      res.json(session);
    } catch (error) {
      res.status(500).json({ error: "Failed to update session" });
    }
  });

  app.delete("/api/sessions/:id", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const existing = await storage.getSessionById(req.params.id);
      if (!existing || existing.userId !== auth.id) {
        return res.status(404).json({ error: "Session not found" });
      }
      const success = await storage.deleteSession(req.params.id);
      if (!success) return res.status(404).json({ error: "Session not found" });
      res.status(204).send();
    } catch (error) {
      res.status(500).json({ error: "Failed to delete session" });
    }
  });

  // --- Journal Entry Routes ---

  // Re-derive forex session + phase from a broker-local timestamp and a known UTC
  // offset, using the SAME DST-aware IANA windows as /api/market-sessions — so a
  // journaled trade's session label is correct for its own date (winter/summer)
  // and agrees with the sessions page.
  function deriveSessionFromTime(entryTime: string, brokerTzOffset: number): { sessionName: string | null; sessionPhase: string | null } {
    const dt = new Date(entryTime);
    if (isNaN(dt.getTime())) return { sessionName: null, sessionPhase: null };
    // Broker-local wall clock → true UTC instant, then label via the shared
    // DST-aware source (identical to the synced-trade journaller).
    return sessionAt(new Date(dt.getTime() - brokerTzOffset * 3_600_000))
      ?? { sessionName: null, sessionPhase: null };
  }

  app.post("/api/journal/analyze-screenshot", async (req, res) => {
    try {
      const { image, sessionId } = req.body;
      if (!image) {
        return res.status(400).json({ error: "No image provided" });
      }

      // Look up this session's stored broker timezone (if a sessionId was sent).
      let sessionBrokerTz: number | null = null;
      if (sessionId) {
        try {
          const result = await pool.query(
            `SELECT broker_timezone FROM trading_sessions WHERE id = $1 LIMIT 1`,
            [sessionId]
          );
          if (result.rows[0]?.broker_timezone != null) {
            sessionBrokerTz = parseInt(result.rows[0].broker_timezone, 10);
          }
        } catch { /* non-fatal — proceed without override */ }
      }

      // Normalize timestamps to YYYY-MM-DDTHH:MM format required by datetime-local inputs.
      // OCR pipeline returns space-separated 'YYYY-MM-DD HH:MM'; Gemini may include seconds.
      const normTs = (s: any): any => {
        if (!s || typeof s !== "string") return s;
        return s.replace(" ", "T").substring(0, 16);
      };

      // Field normalization applied to any result (OCR or Gemini).
      // Also re-derives session/phase using the session's stored broker timezone when available,
      // overriding whatever Gemini guessed from the chart image.
      const normalizeFields = (f: Record<string, any>): Record<string, any> => {
        // NO MONEY VALUES FROM ANY READER (his rule, 16 Nov 2026): *"we dont extract money values. The
        // journal requires that one enters amount he risks in every trade then it calculates the rest."*
        // ONE place for all three readers (Gemini, NVIDIA, OCR) — the P&L is calculated from his risk.
        stripMoneyFields(f);
        if (f.stopLossDistancePips == null && f.stopLossPips != null)   f.stopLossDistancePips   = f.stopLossPips;
        if (f.takeProfitDistancePips == null && f.takeProfitPips != null) f.takeProfitDistancePips = f.takeProfitPips;
        f.entryTime = normTs(f.entryTime);
        f.exitTime  = normTs(f.exitTime);
        // ⚠ THE SERVER OWNS THE SESSION WHEN IT KNOWS THE TIMEZONE, INCLUDING WHEN THE ANSWER IS
        // "none" (2026-10-26). This used to keep whatever the image reader said if the derivation
        // came back empty — so an unrecognised time left a confident label on the trade that
        // nothing here had checked. The reader is now told to return null for both and leave it
        // to this, which uses the same daylight-saving-aware windows as the synced-trade path.
        if (sessionBrokerTz !== null && f.entryTime) {
          const derived = deriveSessionFromTime(f.entryTime, sessionBrokerTz);
          f.sessionName  = canonicalSession(derived.sessionName) ?? null;
          f.sessionPhase = derived.sessionPhase ?? null;
        } else {
          // No timezone means the time cannot be placed, so nothing is claimed. Folding whatever
          // the reader returned keeps a stray spelling out of the per-session win rate.
          f.sessionName = canonicalSession(f.sessionName) ?? null;
        }
        return f;
      };

      // ── Concurrent: Gemini (primary) + Moondream (fast fallback) ─────────────
      // Both run in parallel; return whichever succeeds first. If both fail, try OCR.
      let geminiErrorMsg: string | undefined;
      let moondreamErrorMsg: string | undefined;

      const geminiPromise = isGeminiScreenshotAvailable()
        ? analyzeScreenshotWithGemini(image, sessionBrokerTz)
        : Promise.resolve({ success: false, method: "gemini", error: "GOOGLE_API_KEY not set" });

      const moondreamPromise = isMoondreamAvailable()
        ? analyzeScreenshotWithMoondream(image)
        : Promise.resolve({ success: false, method: "moondream", error: "MOONDREAM_API_KEY not set" });

      // Race: return first successful result
      let settled = false;
      const settle = (result: any, method: string) => {
        if (!settled && result.success && result.fields) {
          settled = true;
          result.fields = normalizeFields(result.fields);
          const f = result.fields;
          console.log(`[${method}] instrument:${f.instrument} direction:${f.direction} lotSize:${f.lotSize} entryPrice:${f.entryPrice} entryTime:${f.entryTime} exitTime:${f.exitTime} session:${f.sessionName}/${f.sessionPhase}`);
          return res.json({ ...result, method, confidence: "high" });
        }
        return false;
      };

      // Attach handlers for concurrent race
      const geminiHandler = geminiPromise.then((r) => {
        if (!r.success) geminiErrorMsg = `Gemini failed: ${r.error ?? "Gemini returned no data"}`;
        return settle(r, "gemini");
      });

      const moondreamHandler = moondreamPromise.then((r) => {
        if (!r.success) moondreamErrorMsg = `Moondream failed: ${r.error ?? "Moondream returned no data"}`;
        return settle(r, "moondream");
      });

      // Wait for first success, or both to complete
      await Promise.race([
        geminiHandler,
        moondreamHandler,
        Promise.all([geminiPromise, moondreamPromise]).then(() => undefined),
      ]);

      if (settled) return;

      // ── Both failed: collect errors and fall back to OCR ────────────────────
      console.error(`[Screenshot] Both primary readers failed — ${geminiErrorMsg}; ${moondreamErrorMsg} — falling back to OCR`);
      const combinedError = [geminiErrorMsg, moondreamErrorMsg].filter(Boolean).join("; ");

      // ── Fallback: local OCR pipeline ────────────────────────────────────────
      const ocrResult = await analyzeScreenshotWithOCR(image);

      if (ocrResult.success && ocrResult.fields) {
        ocrResult.fields = normalizeFields(ocrResult.fields);
        const f = ocrResult.fields;
        console.log(`[OCR] instrument:${f.instrument} entryTime:${f.entryTime} exitTime:${f.exitTime} session:${f.sessionName}/${f.sessionPhase}`);
        return res.json({ ...ocrResult, method: "ocr", confidence: "medium",
          ...(combinedError ? { warning: `${combinedError} — read by OCR instead` } : {}) });
      }

      return res.status(422).json({
        error: combinedError
          ? `${combinedError}, and OCR found no trade data either.`
          : "Screenshot analysis failed. No recognisable trade data found.",
        details: ocrResult.error,
        method: "ocr",
      });
    } catch (error) {
      console.error("[Routes] Screenshot analysis error:", error);
      res.status(500).json({ error: "Screenshot analysis service unavailable" });
    }
  });

  app.post("/api/journal/analyze-text", (req, res) => {
    const { text } = req.body;
    if (!text || typeof text !== "string") {
      return res.status(400).json({ error: "No text provided" });
    }
    const result = parseTradeText(text);
    if (!result.success) {
      return res.status(422).json({ error: "No recognisable trade fields found in the pasted text", fieldCount: 0 });
    }
    res.json(result);
  });

  app.get("/api/journal/analyze-screenshot/status", async (_req, res) => {
    try {
      const geminiAvailable = isGeminiScreenshotAvailable();
      const moondreamAvailable = isMoondreamAvailable();
      const ocrAvailable    = await isOCRAvailable();

      res.json({
        gemini: {
          available: geminiAvailable,
          provider: "Google Gemini Vision",
          note: geminiAvailable
            ? "Primary — best for full chart screenshots with timestamps and P&L panels"
            : "Set GOOGLE_API_KEY to enable Gemini vision extraction",
        },
        moondream: {
          available: moondreamAvailable,
          provider: "Moondream VLM",
          note: moondreamAvailable
            ? "Fast fallback — runs concurrently with Gemini, returns first success"
            : "Set MOONDREAM_API_KEY to enable Moondream fallback",
        },
        nvidia: {
          available: isNvidiaScreenshotAvailable(),
          provider: "NVIDIA Nemotron Vision",
          note: isNvidiaScreenshotAvailable()
            ? "Legacy backup — kept for compatibility"
            : "Set NVIDIA_API_KEY to enable the NVIDIA backup",
        },
        ocr: {
          available: ocrAvailable,
          provider: "Tesseract OCR",
          note: ocrAvailable
            ? "Final fallback — calibrated for JForex dark-theme screenshots"
            : "Tesseract or Python dependencies not installed",
        },
        activeMethod: geminiAvailable ? "gemini" : moondreamAvailable ? "moondream"
          : isNvidiaScreenshotAvailable() ? "nvidia"
          : ocrAvailable ? "ocr" : "none",
      });
    } catch (error) {
      res.status(500).json({ error: "Failed to check analysis status" });
    }
  });

  // ── Gemini connectivity test ────────────────────────────────────────────────
  // GET /api/gemini/test — sends a minimal text-only prompt to verify the API
  // key is valid and the model is reachable. Safe to call from browser or curl.
  app.get("/api/gemini/test", async (_req, res) => {
    const key = process.env.GOOGLE_API_KEY;
    if (!key) return res.status(503).json({ ok: false, error: "GOOGLE_API_KEY not set" });
    try {
      const { GoogleGenAI } = await import("@google/genai");
      const ai = new GoogleGenAI({ apiKey: key });
      const t0 = Date.now();
      const resp = await ai.models.generateContent({
        model: "gemini-3.5-flash-lite",
        config: { maxOutputTokens: 8, thinkingConfig: { thinkingBudget: 0 } },
        contents: [{ role: "user", parts: [{ text: "Reply with the single word: ok" }] }],
      });
      const elapsed = Date.now() - t0;
      const text = resp.text?.trim() ?? "";
      res.json({ ok: true, reply: text, latencyMs: elapsed, model: "gemini-3.5-flash-lite" });
    } catch (err: any) {
      res.status(502).json({ ok: false, error: err?.message ?? String(err) });
    }
  });

  app.get("/api/journal/entries", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const sessionId = req.query.sessionId as string | undefined;
      // If a sessionId is supplied, make sure the session belongs to the
      // authenticated user before returning its entries.
      if (sessionId) {
        const session = await storage.getSessionById(sessionId);
        if (!session || session.userId !== auth.id) {
          return res.json([]);
        }
      }
      const entries = await storage.getJournalEntries(auth.id, sessionId);
      res.json(entries);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch journal entries" });
    }
  });

  app.get("/api/journal/entries/:id", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const entry = await storage.getJournalEntryById(req.params.id);
      if (!entry || entry.userId !== auth.id) {
        return res.status(404).json({ error: "Journal entry not found" });
      }
      res.json(entry);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch journal entry" });
    }
  });

  // ── FIX 2: POST /api/journal/entries — wire enrichTradeWithBalance ────────
  // Before saving to DB, if profitLoss is missing/zero the server computes it
  // from riskPercent + outcome so monetary data is always correct in the DB.
  app.post("/api/journal/entries", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const decimalFields = [
        'entryPrice', 'stopLoss', 'takeProfit', 'stopLossDistance', 'takeProfitDistance',
        'lotSize', 'riskReward', 'riskPercent', 'spreadAtEntry', 'profitLoss',
        'pipsGainedLost', 'accountBalance', 'commission', 'mae', 'mfe',
        'monetaryRisk', 'potentialReward'
      ];
      // Always bind the entry to the authenticated user — never trust
      // a client-supplied userId.
      const sanitized: Record<string, any> = { ...req.body, userId: auth.id };
      for (const field of decimalFields) {
        if (sanitized[field] !== undefined && sanitized[field] !== null && sanitized[field] !== '') {
          const raw = String(sanitized[field]);
          const match = raw.match(/-?\d+(\.\d+)?/);
          sanitized[field] = match ? match[0] : null;
        }
      }

      // ── Default riskPercent to 1% when the client doesn't supply it ─────────
      // Rule: every trade must record risk. If the user leaves the field blank,
      // we default to 1% so enrichTradeWithBalance can compute monetary values.
      if (!sanitized.riskPercent || sanitized.riskPercent === 'null') {
        sanitized.riskPercent = "1";
      }

      // If a sessionId is supplied, ensure it belongs to the authenticated user.
      const sessionId = sanitized.sessionId as string | undefined;
      if (sessionId) {
        const session = await storage.getSessionById(sessionId);
        if (!session || session.userId !== auth.id) {
          return res.status(404).json({ error: "Session not found" });
        }
      }

      // ── Enrich with balance if profitLoss/accountBalance are missing ──────
      // enrichTradeWithBalance is a no-op when profitLoss is already present,
      // so this is safe to call unconditionally.
      const enriched = sessionId
        ? await enrichTradeWithBalance(sessionId, sanitized)
        : sanitized;

      // Re-sanitise any newly computed decimal fields from enrichment
      for (const field of ['profitLoss', 'accountBalance', 'monetaryRisk']) {
        if (enriched[field] !== undefined && enriched[field] !== null && enriched[field] !== '') {
          const raw = String(enriched[field]);
          const match = raw.match(/-?\d+(\.\d+)?/);
          enriched[field] = match ? match[0] : null;
        }
      }

      const validatedData = insertJournalEntrySchema.parse(enriched);
      const entry = await storage.createJournalEntry(validatedData);
      await invalidateComputeCaches(entry.sessionId ?? undefined, entry.userId ?? undefined);
      res.status(201).json(entry);
    } catch (error) {
      console.error("[Routes] Create journal entry error:", error);
      res.status(400).json({ error: "Invalid journal entry data" });
    }
  });

  app.put("/api/journal/entries/:id", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const existing = await storage.getJournalEntryById(req.params.id);
      if (!existing || existing.userId !== auth.id) {
        return res.status(404).json({ error: "Journal entry not found" });
      }

      // `releaseLock` is an INSTRUCTION, not a column — it is pulled out here so it can never reach
      // `storage.updateJournalEntry` and be written as a field. See where it is handled below.
      const { userId: _ignored, releaseLock: _release, ...rest } = req.body ?? {};
      const updates: Record<string, any> = { ...rest };

      // ── Merge JSONB blob columns instead of replacing them ──────────────
      // Drizzle's .set() on a JSONB column REPLACES the entire object. Without
      // this merge, sending `manualFields: { strategy: "X" }` from the trade
      // vault would wipe every other manual field on the entry (marketRegime,
      // volatilityState, scores, etc.), causing those trades to fall back to
      // "Unknown" in the metrics breakdowns.
      for (const blobKey of ["manualFields", "aiExtracted"] as const) {
        if (updates[blobKey] !== undefined && updates[blobKey] !== null) {
          const incoming = updates[blobKey];
          if (typeof incoming === "object" && !Array.isArray(incoming)) {
            const current = (existing as any)[blobKey];
            const base = current && typeof current === "object" && !Array.isArray(current)
              ? current
              : {};
            updates[blobKey] = { ...base, ...incoming };
          }
        }
      }

      // ── REMEMBER WHAT HE CHANGED BY HAND, so the sync stops undoing it ──────
      //
      // His report, 2026-09-05: *"i am unable to edit and make corrections to trade vault for auto
      // synced trades."* The edit was never blocked — it was OVERWRITTEN. `repairJournalDerived`
      // rebuilds fifteen fields on a synced entry from the broker's own numbers, and the sync calls
      // it from four places, so a correction survived until the next pass and then reverted. That
      // is also why a trade he re-classified as break-even kept coming back as a loss, for ever.
      //
      // The repair itself is NOT the bug — the live feed records a trade the instant it closes with
      // no open time and no original stop, and the later sweep genuinely learns them. What was
      // missing is any way to tell "this was blank and we found it out" from "he changed it on
      // purpose". This records the second kind, and only that kind.
      //
      // KEPT IN `manualFields`, which the block above already MERGES rather than replaces, so this
      // needs no new column and no migration — and it cannot be lost by a later partial edit.
      const EDITABLE = new Set<string>(EDIT_LOCKABLE_ALL);
      const touched  = Object.keys(rest).filter(k => EDITABLE.has(k));
      if (touched.length) {
        const mf   = (updates.manualFields ?? (existing as any).manualFields ?? {}) as Record<string, any>;
        const prev: string[] = Array.isArray(mf[EDIT_LOCK_KEY]) ? mf[EDIT_LOCK_KEY] : [];
        updates.manualFields = { ...mf, [EDIT_LOCK_KEY]: [...new Set([...prev, ...touched])] };
      }

      // ── AND A WAY BACK OUT OF ONE ──────────────────────────────────────────
      //
      // The lock above is doing exactly what it was built to do, and on 2026-09-05 it FROZE A
      // MISTAKE: the Trade Vault's P/L box silently saved `0` on a trade the broker says lost
      // $51.03, that zero was recorded as a deliberate correction, and from then on no sync could
      // ever put the real figure back. A lock with no release is a trap, not a feature.
      //
      // `POST { releaseLock: true }` clears the whole list, so the next sync pass re-derives every
      // broker-owned field from the broker's own numbers. It touches nothing else — his notes, tags
      // and screenshots live in the same blob and are untouched — and it is deliberately
      // all-or-nothing rather than per-field, because "put this trade back how the broker has it" is
      // the question a person actually asks.
      if ((req.body as any)?.releaseLock === true) {
        const mf = { ...((updates.manualFields ?? (existing as any).manualFields ?? {}) as Record<string, any>) };
        delete mf[EDIT_LOCK_KEY];
        updates.manualFields = mf;
      }

      // When profitLoss is being corrected, recalculate accountBalance for this entry
      // so that the equity displayed for the trade stays consistent.
      // Formula: balanceBefore = existingAccountBalance - existingProfitLoss
      //          newAccountBalance = balanceBefore + newProfitLoss
      if (updates.profitLoss !== undefined && existing.accountBalance != null) {
        const oldPnL = parseFloat(String(existing.profitLoss ?? '0')) || 0;
        const newPnL = parseFloat(String(updates.profitLoss)) || 0;
        const balanceBefore = parseFloat(String(existing.accountBalance)) - oldPnL;
        updates.accountBalance = String(Math.round((balanceBefore + newPnL) * 100) / 100);
      }

      const entry = await storage.updateJournalEntry(req.params.id, updates);
      if (!entry) return res.status(404).json({ error: "Journal entry not found" });

      await invalidateComputeCaches(entry.sessionId ?? undefined, entry.userId ?? undefined);
      res.json(entry);
    } catch (error) {
      res.status(500).json({ error: "Failed to update journal entry" });
    }
  });

  app.delete("/api/journal/entries/:id", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const existing = await storage.getJournalEntryById(req.params.id);
      if (!existing || existing.userId !== auth.id) {
        return res.status(404).json({ error: "Journal entry not found" });
      }
      // ⚠ THE WORK ITSELF LIVES IN `lib/journalDelete.ts`, shared with the bulk route below. The
      // long note that was here — why deleting has to REMEMBER the decision, and how both of his
      // instructions are satisfied at once — moved there with it, so the two routes cannot drift
      // into one marking the broker trade and the other not.
      const done = await deleteJournalEntryFully(existing);
      if (!done) {
        return res.status(404).json({ error: "Journal entry not found" });
      }
      if (done.released) {
        console.log(`[Journal] entry ${req.params.id} deleted — marked ${done.released} synced `
                    + `trade(s) as deleted on purpose; no automatic sync will re-journal them`);
      }

      await invalidateComputeCaches(existing.sessionId ?? undefined, existing.userId ?? undefined);
      res.status(204).send();
    } catch (error) {
      res.status(500).json({ error: "Failed to delete journal entry" });
    }
  });

  /**
   * DELETE SEVERAL TRADES IN ONE GO.
   *
   * His instruction, 2026-10-26: *"Tradevault should allow me to select more than one item then
   * delete them once not one by one."*
   *
   * ⚠ IT GOES THROUGH THE SAME FUNCTION AS THE SINGLE DELETE, which is the point of that function
   * existing. The part that is easy to leave out of a second delete path is the mark that says he
   * deleted these ON PURPOSE — without it the safety sweep writes every one of them back, and
   * the symptom (trades returning a quarter of an hour later) looks nothing like a bulk-delete bug.
   *
   * ⚠ OWNERSHIP IS CHECKED ON THE WHOLE BATCH BEFORE ANYTHING IS DELETED. An id that is not his is
   * not an error that stops the batch — it is simply not deleted, and the reply says how many were
   * refused, so a client bug can never quietly delete someone else's row OR silently drop his.
   *
   * The caches are cleared ONCE at the end rather than once per entry: clearing them forty times
   * for one click is how a bulk action becomes slower than the loop it replaced.
   */
  app.post("/api/journal/entries/bulk-delete", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    const ids = Array.isArray((req.body as any)?.ids) ? (req.body as any).ids as unknown[] : null;
    if (!ids || ids.length === 0) {
      return res.status(400).json({ error: "Send { ids: [...] } with at least one entry id" });
    }
    // A sane ceiling. The vault shows a page at a time, so a request naming thousands is a bug or
    // an attack, not him clicking — and either way a reply is better than a long-running delete.
    if (ids.length > 500) {
      return res.status(400).json({ error: "Too many at once — select 500 or fewer" });
    }
    try {
      const wanted = Array.from(new Set(ids.map(String)));
      const rows = await Promise.all(wanted.map(id => storage.getJournalEntryById(id)));
      const mine = rows.filter((e): e is NonNullable<typeof e> => !!e && e.userId === auth.id);
      const refused = wanted.length - mine.length;

      let deleted = 0, released = 0;
      const sessions = new Set<string | undefined>();
      for (const entry of mine) {
        // One failure must not abandon the rest — he ticked them all and expects them all gone.
        const done = await deleteJournalEntryFully(entry).catch(() => null);
        if (!done) continue;
        deleted++;
        released += done.released;
        sessions.add(entry.sessionId ?? undefined);
      }

      console.log(`[Journal] bulk delete: ${deleted} of ${wanted.length} entr(ies) removed`
                + (released ? `, ${released} synced trade(s) marked as deleted on purpose` : '')
                + (refused ? `, ${refused} not found or not this user's` : ''));

      for (const sessionId of sessions) await invalidateComputeCaches(sessionId, auth.id);
      if (!sessions.size) await invalidateComputeCaches(undefined, auth.id);

      return res.json({
        deleted,
        refused,
        released,
        message: deleted === wanted.length
          ? `Deleted ${deleted} trade${deleted === 1 ? '' : 's'}.`
          : `Deleted ${deleted} of ${wanted.length}. ${refused} could not be found.`,
      });
    } catch (error: any) {
      console.error('[Journal] bulk delete failed:', error);
      return res.status(500).json({ error: "Failed to delete the selected trades" });
    }
  });

  // ── Helper: resolve userId + sessionId for compute routes, enforcing
  // ownership. Returns null when the session does not belong to the user.
  async function resolveComputeScope(
    auth: { id: string },
    req: Request,
  ): Promise<{ entries: any[]; startingBalance?: number; sessionId?: string } | null> {
    const sessionId = req.query.sessionId as string | undefined;

    // Fast path: serve entries + startingBalance from Redis when cache is warm.
    const cacheKey = userSessionKey("entries", auth.id, sessionId);
    const cached = await cacheGet<{ entries: any[]; startingBalance?: number }>(cacheKey);
    if (cached) return { entries: cached.entries, startingBalance: cached.startingBalance, sessionId };

    // Cache miss — fetch from DB, then populate cache.
    let startingBalance: number | undefined;
    if (sessionId) {
      const session = await storage.getSessionById(sessionId);
      if (!session || session.userId !== auth.id) return null;
      startingBalance = parseFloat(session.startingBalance);
    }
    const entries = await storage.getJournalEntries(auth.id, sessionId);
    await cacheSet(cacheKey, { entries, startingBalance }, TTL_5MIN);
    return { entries, startingBalance, sessionId };
  }

  app.get("/api/metrics/compute", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const scope = await resolveComputeScope(auth, req);
      if (!scope) return res.json({ success: true, metrics: {}, entries: [] });
      const { entries, startingBalance, sessionId } = scope;

      const key = userSessionKey("metrics", auth.id, sessionId);
      // A COUNT IS NOT A VERSION. This served the cached page whenever the NUMBER of entries
      // matched — and correcting a trade changes values, not the count, so an edit stayed invisible
      // here until the 5-minute TTL expired on its own. Same defect already removed from the
      // strategy audit. `invalidateComputeCaches` clears this key on every create, update and
      // delete (including the broker sync), so the cache is still correct without the guard.
      const cached = await cacheGet<{ result: any; entryCount: number }>(key);
      if (cached) return res.json(cached.result);

      if (!entries || entries.length === 0) {
        const empty = { success: true, metrics: {} };
        await cacheSet(key, { result: empty, entryCount: 0 }, TTL_5MIN);
        return res.json(empty);
      }

      const result = await computeMetrics(entries, startingBalance);
      if (result.success) {
        await cacheSet(key, { result, entryCount: entries.length }, TTL_5MIN);
        res.json(result);
      } else {
        res.status(500).json(result);
      }
    } catch (error) {
      console.error("[Routes] Metrics computation error:", error);
      res.status(500).json({ success: false, error: "Metrics computation failed" });
    }
  });

  // Aggregated landing-view bundle — ONE round-trip for the dashboard + session
  // selector (sessions list, active session, metrics, entries). Reuses the SAME
  // auth, ownership scope, compute fn and 5-min metrics cache as the individual
  // routes, so it never double-computes and stays consistent with /api/metrics/
  // compute. The heavier analytics panels (calendar/drawdown/tf-matrix) are left
  // OUT on purpose: each spawns a 30s-cap Python subprocess, so bundling them would
  // make the dashboard wait for the slowest one. They stay lazy + background-prefetched.
  app.get("/api/dashboard", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const sessions = await storage.getSessions(auth.id);
      const scope = await resolveComputeScope(auth, req);
      if (!scope) {
        return res.json({ success: true, sessions, session: null, entries: [], metrics: { success: true, metrics: {} } });
      }
      const { entries, startingBalance, sessionId } = scope;
      const session = sessionId ? (sessions.find((s: any) => s.id === sessionId) ?? null) : null;

      // Metrics — share the metrics cache key so /api/dashboard and /api/metrics/compute never double-compute.
      let metrics: any;
      const key = userSessionKey("metrics", auth.id, sessionId);
      const cached = await cacheGet<{ result: any; entryCount: number }>(key);
      if (cached && cached.entryCount === entries.length) {
        metrics = cached.result;
      } else if (!entries || entries.length === 0) {
        metrics = { success: true, metrics: {} };
        await cacheSet(key, { result: metrics, entryCount: 0 }, TTL_5MIN);
      } else {
        const computed = await computeMetrics(entries, startingBalance);
        if (computed.success) {
          await cacheSet(key, { result: computed, entryCount: entries.length }, TTL_5MIN);
          metrics = computed;
        } else {
          // Don't ship a failed compute in the bundle — leave it null so the client
          // skips seeding and its own /api/metrics/compute query surfaces the error.
          metrics = null;
        }
      }

      res.json({ success: true, sessions, session, entries, metrics });
    } catch (error) {
      console.error("[Routes] Dashboard aggregation error:", error);
      res.status(500).json({ success: false, error: "Dashboard aggregation failed" });
    }
  });

  app.get("/api/calendar/compute", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const scope = await resolveComputeScope(auth, req);
      if (!scope) return res.json({ success: true, days: [] });
      const { entries, sessionId } = scope;

      const cacheKey = userSessionKey("calendar", auth.id, sessionId);
      const cached = await cacheGet<{ result: any; entryCount: number }>(cacheKey);
      if (cached && cached.entryCount === entries.length) return res.json(cached.result);

      if (!entries || entries.length === 0) {
        const empty = { success: true, days: [] };
        await cacheSet(cacheKey, { result: empty, entryCount: 0 }, TTL_5MIN);
        return res.json(empty);
      }

      const result = await computeCalendar(entries);
      if (result.success) {
        await cacheSet(cacheKey, { result, entryCount: entries.length }, TTL_5MIN);
        res.json(result);
      } else {
        res.status(500).json(result);
      }
    } catch (error) {
      console.error("[Routes] Calendar computation error:", error);
      res.status(500).json({ success: false, error: "Calendar computation failed" });
    }
  });

  app.get("/api/drawdown/compute", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const scope = await resolveComputeScope(auth, req);
      if (!scope) return res.json({ success: true, drawdown: {} });
      const { entries: allEntries, startingBalance, sessionId } = scope;

      // ── THE PERIOD SELECTOR (his 2026-11-03 Drawdown design) ───────────────────────────────────
      //
      // The client resolves "this month" / "this quarter" / "year to date" into a from/to pair
      // (client/src/components/drawdown/ddPeriods.ts) and this narrows the trade set before the
      // Python sees it. ⚠ WITH NO RANGE THE ARRAY IS UNTOUCHED, so "all time" — the default — is
      // exactly the request that existed before the selector, and the existing cache entry for it
      // stays valid.
      const from = asDateKey(req.query.from);
      const to   = asDateKey(req.query.to);
      const entries = filterEntriesByPeriod(allEntries, from, to);

      // ⚠ THE RANGE IS PART OF THE CACHE KEY. Without it, opening "October" and then "year to date"
      // would be served October's figures under the new label — the cache cannot tell two different
      // questions apart by entry count alone, because a narrower range can legitimately hold the
      // same number of trades.
      const periodSuffix = from || to ? `:${from ?? 'x'}:${to ?? 'x'}` : '';
      const cacheKey = userSessionKey("drawdown", auth.id, `${sessionId ?? ''}${periodSuffix}`);
      const cached = await cacheGet<{ result: any; entryCount: number }>(cacheKey);
      if (cached && cached.entryCount === entries.length) return res.json(cached.result);

      if (!entries || entries.length === 0) {
        const empty = { success: true, drawdown: {} };
        await cacheSet(cacheKey, { result: empty, entryCount: 0 }, TTL_5MIN);
        return res.json(empty);
      }

      const result = await computeDrawdown(entries, startingBalance);
      if (result.success) {
        await cacheSet(cacheKey, { result, entryCount: entries.length }, TTL_5MIN);
        res.json(result);
      } else {
        res.status(500).json(result);
      }
    } catch (error) {
      console.error("[Routes] Drawdown computation error:", error);
      res.status(500).json({ success: false, error: "Drawdown computation failed" });
    }
  });

  app.get("/api/tf-metrics/compute", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const scope = await resolveComputeScope(auth, req);
      if (!scope) return res.json({ success: true, metrics: {} });
      const { entries, startingBalance } = scope;
      if (!entries || entries.length === 0) {
        return res.json({ success: true, metrics: {} });
      }
      const result = await computeTFMetrics(entries, startingBalance);
      if (result.success) {
        res.json(result);
      } else {
        res.status(500).json(result);
      }
    } catch (error) {
      console.error("[Routes] TF metrics computation error:", error);
      res.status(500).json({ success: false, error: "TF metrics computation failed" });
    }
  });

  app.get("/api/tf-metrics/matrix", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const scope = await resolveComputeScope(auth, req);
      if (!scope) return res.json({ success: true, matrix: {} });
      const { entries, sessionId } = scope;

      const cacheKey = userSessionKey("tfmatrix", auth.id, sessionId);
      const cached = await cacheGet<{ result: any; entryCount: number }>(cacheKey);
      if (cached && cached.entryCount === entries.length) return res.json(cached.result);

      if (!entries || entries.length === 0) {
        const empty = { success: true, matrix: {}, rows: [] };
        await cacheSet(cacheKey, { result: empty, entryCount: 0 }, TTL_5MIN);
        return res.json(empty);
      }

      const result = await computeTFMatrix(entries);
      if (result.success) {
        await cacheSet(cacheKey, { result, entryCount: entries.length }, TTL_5MIN);
        res.json(result);
      } else {
        res.status(500).json(result);
      }
    } catch (error) {
      console.error("[Routes] TF matrix computation error:", error);
      res.status(500).json({ success: false, error: "TF matrix computation failed" });
    }
  });

  app.get("/api/strategy-audit/compute", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const scope = await resolveComputeScope(auth, req);
      if (!scope) return res.json({ success: true, audit: {} });
      const { entries, startingBalance, sessionId } = scope;

      // Cache the heavy (~10s) audit compute like drawdown/metrics, validated by trade
      // count, so the client can refetch on every page open cheaply (a deploy clears the
      // in-memory cache / 5-min TTL → fresh numbers without a manual cache-bust).
      const cacheKey = userSessionKey("strategy-audit", auth.id, sessionId);
      const cached = await cacheGet<{ result: any; entryCount: number }>(cacheKey);
      if (cached && cached.entryCount === entries.length) return res.json(cached.result);

      const result = await computeStrategyAudit(entries, startingBalance);
      if (result.success) {
        await cacheSet(cacheKey, { result, entryCount: entries.length }, TTL_5MIN);
        res.json(result);
      } else {
        res.status(500).json(result);
      }
    } catch (error) {
      console.error("[Routes] Strategy audit computation error:", error);
      res.status(500).json({ success: false, error: "Strategy audit computation failed" });
    }
  });

  // ── AI Engine — Analysis (disabled) ─────────────────────────────────────────
  app.get("/api/ai/analysis", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    return res.json({ success: true, analysis: {} });
  });

  // ── AI Engine — Strategy (disabled) ─────────────────────────────────────────
  app.get("/api/ai/strategy", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    return res.json({ success: true, strategy: {} });
  });

  app.get("/api/analytics", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const trades = await storage.getTrades(auth.id);
      
      const totalTrades = trades.length;
      // Harmonized classification: outcome label first, P&L sign as fallback.
      const _o = (t: any) => String(t.outcome || '').toLowerCase();
      const winningTrades = trades.filter(t => ['win','w','profit'].includes(_o(t)) || (!_o(t) && parseFloat(t.pnl) > 0));
      const losingTrades  = trades.filter(t => ['loss','l'].includes(_o(t)) || (!_o(t) && parseFloat(t.pnl) < 0));

      const totalPnL = trades.reduce((sum, t) => sum + parseFloat(t.pnl), 0);
      const averagePnL = totalTrades > 0 ? totalPnL / totalTrades : 0;
      // Canonical win rate: wins / (wins + losses) — break-evens excluded.
      const decisive = winningTrades.length + losingTrades.length;
      const winRate = decisive > 0 ? (winningTrades.length / decisive) * 100 : 0;
      
      const averageWin = winningTrades.length > 0 
        ? winningTrades.reduce((sum, t) => sum + parseFloat(t.pnl), 0) / winningTrades.length 
        : 0;
      const averageLoss = losingTrades.length > 0 
        ? losingTrades.reduce((sum, t) => sum + parseFloat(t.pnl), 0) / losingTrades.length 
        : 0;

      const analytics = {
        totalTrades,
        winningTrades: winningTrades.length,
        losingTrades: losingTrades.length,
        totalPnL: totalPnL.toFixed(2),
        averagePnL: averagePnL.toFixed(2),
        winRate: winRate.toFixed(2),
        averageWin: averageWin.toFixed(2),
        averageLoss: averageLoss.toFixed(2),
      };

      res.json(analytics);
    } catch (error) {
      res.status(500).json({ error: "Failed to calculate analytics" });
    }
  });

  app.get("/api/calendar/today", async (req, res) => {
    try {
      const events = await cacheService.getOrFetchEvents('today');
      
      const filters = {
        region: req.query.region as string | undefined,
        impactLevel: req.query.impactLevel as string | undefined,
        currency: req.query.currency as string | undefined,
      };
      
      let filteredEvents = events;
      if (filters.region) filteredEvents = filteredEvents.filter(e => e.region?.toLowerCase() === filters.region!.toLowerCase());
      if (filters.impactLevel) filteredEvents = filteredEvents.filter(e => e.impactLevel?.toLowerCase() === filters.impactLevel!.toLowerCase());
      if (filters.currency) filteredEvents = filteredEvents.filter(e => e.currency?.toLowerCase() === filters.currency!.toLowerCase());

      res.json(filteredEvents);
    } catch (error) {
      console.error('Error in /api/calendar/today:', error);
      res.json([]);
    }
  });

  app.get("/api/calendar/week", async (req, res) => {
    try {
      const events = await cacheService.getOrFetchEvents('week');
      
      const filters = {
        region: req.query.region as string | undefined,
        impactLevel: req.query.impactLevel as string | undefined,
        currency: req.query.currency as string | undefined,
      };
      
      let filteredEvents = events;
      if (filters.region) filteredEvents = filteredEvents.filter(e => e.region?.toLowerCase() === filters.region!.toLowerCase());
      if (filters.impactLevel) filteredEvents = filteredEvents.filter(e => e.impactLevel?.toLowerCase() === filters.impactLevel!.toLowerCase());
      if (filters.currency) filteredEvents = filteredEvents.filter(e => e.currency?.toLowerCase() === filters.currency!.toLowerCase());

      res.json(filteredEvents);
    } catch (error) {
      console.error('Error in /api/calendar/week:', error);
      res.json([]);
    }
  });

  app.get("/api/economic-events", async (req, res) => {
    try {
      const events = await cacheService.getOrFetchEvents('upcoming');
      
      const filters = {
        region: req.query.region as string | undefined,
        impactLevel: req.query.impactLevel as string | undefined,
        currency: req.query.currency as string | undefined,
      };
      
      let filteredEvents = events;
      if (filters.region) filteredEvents = filteredEvents.filter(e => e.region?.toLowerCase() === filters.region!.toLowerCase());
      if (filters.impactLevel) filteredEvents = filteredEvents.filter(e => e.impactLevel?.toLowerCase() === filters.impactLevel!.toLowerCase());
      if (filters.currency) filteredEvents = filteredEvents.filter(e => e.currency?.toLowerCase() === filters.currency!.toLowerCase());

      const eventsWithSentiment = filteredEvents.map(event => updateEventWithSentiment(event));
      res.json(eventsWithSentiment);
    } catch (error) {
      console.error('Error in /api/economic-events:', error);
      res.json([]);
    }
  });

  app.get("/api/economic-events/:id", async (req, res) => {
    try {
      const event = await cacheService.getEventById(req.params.id);
      if (!event) return res.status(404).json({ error: "Event not found" });
      res.json(updateEventWithSentiment(event));
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch event" });
    }
  });

  app.get("/api/economic-events/:id/analysis", async (req, res) => {
    try {
      const event = await cacheService.getEventById(req.params.id);
      if (!event) return res.status(404).json({ error: "Event not found" });
      res.json({ event: updateEventWithSentiment(event), analysis: analyzeEventSentiment(event) });
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch event analysis" });
    }
  });

  app.post("/api/economic-events", async (req, res) => {
    try {
      const validatedData = insertEconomicEventSchema.parse(req.body);
      const event = await storage.createEconomicEvent(validatedData);
      res.status(201).json(event);
    } catch (error) {
      res.status(400).json({ error: "Invalid event data" });
    }
  });

  app.put("/api/economic-events/:id", async (req, res) => {
    try {
      const event = await storage.updateEconomicEvent(req.params.id, req.body);
      if (!event) return res.status(404).json({ error: "Event not found" });
      res.json(event);
    } catch (error) {
      res.status(500).json({ error: "Failed to update event" });
    }
  });

  app.delete("/api/economic-events/:id", async (req, res) => {
    try {
      const success = await storage.deleteEconomicEvent(req.params.id);
      if (!success) return res.status(404).json({ error: "Event not found" });
      res.status(204).send();
    } catch (error) {
      res.status(500).json({ error: "Failed to delete event" });
    }
  });

  // ── Homepage economic calendar (newskeeper scraper) ──────────────────────
  app.get("/api/homepage/calendar", async (_req, res) => {
    try {
      const events = await getHomepageCalendar();
      res.json(events);
    } catch (error) {
      console.error("[homepage/calendar]", error);
      res.json([]);
    }
  });

  app.get("/api/homepage/rates", async (_req, res) => {
    try {
      const rates = await getHomepageRates();
      res.json(rates);
    } catch (error) {
      console.error("[homepage/rates]", error);
      res.json({});
    }
  });
  // ─────────────────────────────────────────────────────────────────────────

  // ── Stocks & indices (investing.com scraper) ─────────────────────────────
  app.get("/api/homepage/stocks", async (_req, res) => {
    try {
      const data = await getStocksData();
      res.json(data);
    } catch (error) {
      console.error("[homepage/stocks]", error);
      res.json({ indices: [], stocks: [] });
    }
  });

  app.get("/api/homepage/stocks/indices", async (_req, res) => {
    try {
      const data = await getStocksData();
      res.json(data.indices);
    } catch (error) {
      console.error("[homepage/stocks/indices]", error);
      res.json([]);
    }
  });

  app.get("/api/homepage/stocks/quotes", async (_req, res) => {
    try {
      const data = await getStocksData();
      res.json(data.stocks);
    } catch (error) {
      console.error("[homepage/stocks/quotes]", error);
      res.json([]);
    }
  });

  // ── Crypto market data ────────────────────────────────────────────────────
  app.get("/api/crypto/market", async (_req, res) => {
    try {
      const data = await getCryptoData();
      res.json(data.market);
    } catch (error) {
      console.error("[crypto/market]", error);
      res.json([]);
    }
  });

  app.get("/api/crypto/global", async (_req, res) => {
    try {
      const data = await getCryptoData();
      res.json(data.global);
    } catch (error) {
      console.error("[crypto/global]", error);
      res.json({});
    }
  });

  app.get("/api/crypto/fear-greed", async (_req, res) => {
    try {
      const data = await getCryptoData();
      res.json(data.fearGreed);
    } catch (error) {
      console.error("[crypto/fear-greed]", error);
      res.json({});
    }
  });

  app.get("/api/crypto/trending", async (_req, res) => {
    try {
      const data = await getCryptoData();
      res.json(data.trending);
    } catch (error) {
      console.error("[crypto/trending]", error);
      res.json([]);
    }
  });

  app.get("/api/crypto/all", async (_req, res) => {
    try {
      const data = await getCryptoData();
      res.json(data);
    } catch (error) {
      console.error("[crypto/all]", error);
      res.json({ market: [], global: {}, fearGreed: {}, trending: [] });
    }
  });
  // ─────────────────────────────────────────────────────────────────────────

  app.get("/api/interest-rates", async (req, res) => {
    try {
      let rates = await storage.getInterestRates();
      if (rates.length === 0) {
        const scrapedRates = await interestRateScraper.scrape();
        const liveRates = scrapedRates.filter(r => r.isLiveData);
        if (liveRates.length === 0) {
          return res.status(503).json({ error: "Interest rates temporarily unavailable - no live data" });
        }
        return res.json(liveRates);
      }
      res.json(rates);
    } catch (error) {
      console.error('Error fetching interest rates:', error);
      res.status(500).json({ error: "Failed to fetch interest rates" });
    }
  });

  app.get("/api/interest-rates/:currency", async (req, res) => {
    try {
      let rate = await storage.getInterestRateByCurrency(req.params.currency);
      if (!rate) {
        const scrapedRate = await interestRateScraper.getInterestRateForCurrency(req.params.currency);
        if (!scrapedRate || !scrapedRate.isLiveData) {
          return res.status(404).json({ error: "Interest rate not found for currency" });
        }
        return res.json(scrapedRate);
      }
      res.json(rate);
    } catch (error) {
      console.error('Error fetching interest rate:', error);
      res.status(500).json({ error: "Failed to fetch interest rate" });
    }
  });

  app.get("/api/interest-rates/differential/:pair", async (req, res) => {
    try {
      const pair = req.params.pair.toUpperCase();
      const [base, quote] = pair.includes('/') ? pair.split('/') : [pair.substring(0, 3), pair.substring(3, 6)];
      if (!base || !quote) return res.status(400).json({ error: "Invalid currency pair format" });
      const differential = await interestRateScraper.getInterestRateDifferential(base, quote);
      if (!differential) return res.status(404).json({ error: "Could not calculate differential for this pair" });
      res.json({
        pair: `${base}/${quote}`,
        ...differential,
        carryTradeDirection: differential.differential > 0 ? `Long ${base}/${quote}` : `Short ${base}/${quote}`,
      });
    } catch (error) {
      console.error('Error calculating interest rate differential:', error);
      res.status(500).json({ error: "Failed to calculate differential" });
    }
  });

  app.post("/api/notifications/signal", async (req, res) => {
    try {
      const signal = req.body;
      if (!signal.symbol || !signal.type || !signal.entry) {
        return res.status(400).json({ error: "Invalid signal data" });
      }
      const typeEmoji = signal.type === 'buy' ? '🟢' : '🔴';
      await notificationService.createNotification({
        type: 'trading_signal',
        title: `${typeEmoji} ${signal.symbol} - ${signal.type.toUpperCase()}`,
        message: `Strategy: ${signal.strategy} | Entry: ${signal.entry} | SL: ${signal.stopLoss} | TP: ${signal.takeProfit} | R/R: 1:${signal.riskReward}`,
        metadata: JSON.stringify(signal),
      });
      res.json({ success: true, message: "Signal notification created" });
    } catch (error) {
      console.error("Error creating signal notification:", error);
      res.status(500).json({ error: "Failed to create signal notification" });
    }
  });

  app.get("/api/notifications/status", async (req, res) => {
    try {
      // THE SERVICE CAN BE NULL, and this endpoint used to CRASH on it rather than report it. It
      // starts as null and is only assigned by a startup routine that is skipped entirely when
      // Telegram is muted, and which swallows its own errors — so a muted bot made this throw, the
      // catch below turned it into an HTTP 500, and the answer the caller wanted ("is the bot
      // active?") was exactly the fact that made it fail. Now it answers false.
      const isReady = telegramNotificationService?.isReady() ?? false;
      res.json({ telegramBotActive: isReady, message: isReady ? "Telegram notifications are active" : "Telegram bot is not configured" });
    } catch (error) {
      res.status(500).json({ error: "Failed to get notification status" });
    }
  });

  app.get("/api/notifications", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      const limit = req.query.limit ? parseInt(req.query.limit as string) : 50;
      res.json(await notificationService.getNotifications(auth.id, limit));
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch notifications" });
    }
  });

  app.get("/api/notifications/unread", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      res.json(await notificationService.getUnreadNotifications(auth.id));
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch unread notifications" });
    }
  });

  app.patch("/api/notifications/:id/read", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      await notificationService.markAsRead(req.params.id, auth.id);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to mark notification as read" });
    }
  });

  app.patch("/api/notifications/read-all", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      await notificationService.markAllAsRead(auth.id);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to mark all notifications as read" });
    }
  });

  app.delete("/api/notifications/:id", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      await notificationService.deleteNotification(req.params.id, auth.id);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to delete notification" });
    }
  });

  app.delete("/api/notifications/clear-all", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      await notificationService.clearAllNotifications(auth.id);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to clear all notifications" });
    }
  });

  app.get("/api/trading-signals", async (req, res) => {
    try {
      const { symbol, status = "active", limit = "50" } = req.query as Record<string, string>;

      // `status` accepts a comma-separated list, e.g. ?status=watching,active — the Assets panel
      // needs both in one call: 'watching' is a setup being watched for entry, 'active' is a live
      // signal. A single value behaves exactly as before.
      const statuses = status.split(",").map(s => s.trim()).filter(Boolean);
      const statusFilter = statuses.length > 1
        ? inArray(tradingSignals.status, statuses)
        : eq(tradingSignals.status, statuses[0] ?? "active");

      // THE BOARD CARRIES ONE MONTH, ENFORCED HERE TOO — not only by the 1st-of-the-month purge.
      //
      // The user's rule (2026-08-22): "let the signals expire at the end of every month." It was
      // one WEEK, resetting every Monday, until then. A scheduled job in the Python platform
      // (`signal_repo.purge_before_month_start`, 1st 00:05 UTC + once at boot) deletes the old rows,
      // and this endpoint had NO date filter at all before — so the board was only ever as correct
      // as that job. Any run it missed (a DB blip, which it logs and swallows so a purge failure can
      // never take the scanner down) left old signals on screen with nothing to correct them.
      //
      // Filtering at read time makes the DISPLAY right regardless. The purge still runs: it keeps
      // the table small. This makes the board correct even when the purge has not.
      //
      // THESE TWO IMPLEMENTATIONS OF ONE RULE MUST AGREE TO THE INSTANT — if they drift, the board
      // shows rows the purge already deleted, or hides rows it kept. `test_signal_board.py`
      // replicates this exact arithmetic and asserts it against the Python `month_start`.
      const monthStart = new Date();
      monthStart.setUTCDate(1);
      monthStart.setUTCHours(0, 0, 0, 0);
      const thisMonth = gte(tradingSignals.createdAt, monthStart);

      if (symbol) {
        // AssetPage use case: latest signal for a specific instrument
        const rows = await db.select().from(tradingSignals)
          .where(and(eq(tradingSignals.symbol, symbol), statusFilter, thisMonth))
          .orderBy(desc(tradingSignals.createdAt))
          .limit(1);
        return res.json(rows);
      }

      // Default: all matching signals ordered newest first
      const rows = await db.select().from(tradingSignals)
        .where(and(statusFilter, thisMonth))
        .orderBy(desc(tradingSignals.createdAt))
        .limit(Number(limit) || 50);
      return res.json(rows);
    } catch (err) {
      console.error("[trading-signals]", err);
      return res.status(500).json({ error: "Failed to fetch signals" });
    }
  });
  app.get("/api/trading-signals/:id", async (_req, res) => { res.status(503).json({ error: "Signal generation is disabled" }); });
  app.post("/api/trading-signals/generate", async (_req, res) => { res.status(503).json({ error: "Signal generation is disabled" }); });
  app.post("/api/trading-signals", async (_req, res) => { res.status(503).json({ error: "Signal generation is disabled" }); });
  app.patch("/api/trading-signals/:id", async (_req, res) => { res.status(503).json({ error: "Signal generation is disabled" }); });
  app.delete("/api/trading-signals/:id", async (_req, res) => { res.status(503).json({ error: "Signal generation is disabled" }); });

  app.get("/api/signal-platform/status", async (_req, res) => {
    const env = process.env;
    // cTrader is configured if client creds exist + either (a) tokens in env vars or
    // (b) ADMIN_SECRET bridge is available (Python fetches tokens from broker_accounts DB)
    const ctraderConfigured = Boolean(
      env.CTRADER_CLIENT_ID && env.CTRADER_CLIENT_SECRET && env.CTRADER_ACCOUNT_ID &&
      ((env.CTRADER_ACCESS_TOKEN && env.CTRADER_REFRESH_TOKEN) || env.ADMIN_SECRET)
    );

    // Read Python boot status file written by signal_platform/main.py.
    // NOTE: `platformStatus.ts` is the BOOT time — when Python last started — and it is NOT the
    // heartbeat. Reading it as one is a mistake already made once: it looks stale the moment the
    // container has been up a while, which is exactly what a healthy platform looks like. Liveness
    // is `heartbeat` below, which is rewritten on every scan tick.
    let platformStatus: { status: string; error: string; hint: string; ts: number } | null = null;
    try {
      const { readFileSync } = await import("fs");
      const raw = readFileSync("/app/.signal_platform_status.json", "utf8");
      platformStatus = JSON.parse(raw);
    } catch { /* file absent = Python hasn't started yet or dev mode */ }

    const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
    try {
      const [lastSignal] = await db.select({
        id: tradingSignals.id, symbol: tradingSignals.symbol,
        type: tradingSignals.type, status: tradingSignals.status,
        strategy: tradingSignals.strategy,
        confidence: tradingSignals.overallConfidence,
        createdAt: tradingSignals.createdAt,
      }).from(tradingSignals).orderBy(desc(tradingSignals.createdAt)).limit(1);

      const [{ total }] = await db.select({ total: count() })
        .from(tradingSignals).where(gte(tradingSignals.createdAt, since24h));

      const [{ active }] = await db.select({ active: count() })
        .from(tradingSignals)
        .where(and(eq(tradingSignals.status, "active"), gte(tradingSignals.createdAt, since24h)));

      // THE HEARTBEAT — is the scanner alive RIGHT NOW? Rewritten by every completed scan tick
      // (signal_platform/orchestrator/scanner.py). Until now it was written and never read back
      // except once, at Python boot, by detect_downtime() — so the one number that says whether the
      // platform is scanning was invisible to everything, and "is the heartbeat stale?" could not be
      // answered without direct DB access. `stale` uses the same 5-minute threshold Python does.
      let heartbeat: {
        beatAt: Date | null; ageSec: number | null; scans: number | null;
        lastTickMs: number | null; stale: boolean;
      } | null = null;
      let lastDowntime: { downFrom: Date; downTo: Date; seconds: number; note: string | null } | null = null;
      try {
        const [hb] = await db.select().from(platformHeartbeat).limit(1);
        if (hb) {
          const ageSec = hb.beatAt ? Math.round((Date.now() - new Date(hb.beatAt).getTime()) / 1000) : null;
          heartbeat = {
            beatAt: hb.beatAt, ageSec, scans: hb.scans,
            lastTickMs: hb.lastTickMs, stale: ageSec === null || ageSec > 300,
          };
        }
        const [dt] = await db.select({
          downFrom: platformDowntime.downFrom, downTo: platformDowntime.downTo,
          seconds: platformDowntime.seconds, note: platformDowntime.note,
        }).from(platformDowntime).orderBy(desc(platformDowntime.downFrom)).limit(1);
        lastDowntime = dt ?? null;
      } catch { /* observability must never take the status endpoint down */ }

      return res.json({
        ctraderConfigured,
        platformStatus,
        heartbeat,
        lastDowntime,
        lastSignal: lastSignal ?? null,
        signalsLast24h: Number(total),
        activeSignalsLast24h: Number(active),
        dataSource: ctraderConfigured ? "cTrader Open API" : "NOT CONFIGURED",
      });
    } catch (err) {
      return res.json({ ctraderConfigured, platformStatus, lastSignal: null, signalsLast24h: 0, activeSignalsLast24h: 0, dataSource: ctraderConfigured ? "cTrader Open API" : "NOT CONFIGURED", error: String(err) });
    }
  });

  // ── Internal cTrader token bridge (signal platform → Node) ──────────────
  // Protected by ADMIN_SECRET. Signal platform calls GET on startup to get
  // fresh tokens from broker_accounts (always kept up-to-date by Node OAuth).
  // It calls PUT when cTrader rotates the refresh token so Node stores the new one.

  const requireAdminSecret = (req: Request, res: Response, next: NextFunction) => {
    const secret = process.env.ADMIN_SECRET;
    if (!secret || req.headers['x-admin-secret'] !== secret)
      return res.status(401).json({ error: 'Unauthorized' });
    next();
  };

  /**
   * One cTrader account's credentials, refreshed if near expiry. `null` = this account cannot serve.
   *
   * SHARED BY THE PINNED AND UNPINNED PATHS ON PURPOSE. Two copies of "refresh then respond" would
   * drift, and the pinned path is the one that must never quietly behave differently.
   *
   * `account_type` IS RETURNED, AND THAT FIXES A LIVE BUG. The response carried only `is_live`, but
   * `signal_platform/execution/account.py:58` reads `environment` or `account_type` and falls back
   * to "live" — neither field existed, so the demo-only guard computed "live" and REFUSED EVERY
   * ORDER. Autotrade was switched on and would have placed nothing while blaming the account type.
   * `is_live` is kept because existing callers read it.
   */
  /** The starting balance recorded on the account's own session, or null. Never throws. */
  async function startingBalanceFor(sessionId?: string | null): Promise<number | null> {
    if (!sessionId) return null;
    try {
      const session = await storage.getSessionById(sessionId);
      const v = parseFloat(String(session?.startingBalance ?? ''));
      return Number.isFinite(v) && v > 0 ? v : null;
    } catch {
      return null;
    }
  }

  async function ctraderCredsFor(
    row: { id: string; account_type: string; password_enc: string;
           balance?: string | null; currency?: string | null;
           default_session_id?: string | null },
    creds: any,
  ): Promise<Record<string, unknown> | null> {
    if (!creds?.accessToken || !creds?.refreshToken) return null;
    let { accessToken, refreshToken } = creds;
    let tokenExpiresAt: number = creds.tokenExpiresAt ?? 0;
    if (!tokenExpiresAt || tokenExpiresAt < Date.now() + 5 * 60 * 1000) {
      // Refresh via the COALESCED path (shared with autoSyncService + the watchdog) so concurrent
      // refreshes of the same account can't rotate the token out from under each other — that race
      // handed the signal scanner an already-rotated token (CH_ACCESS_TOKEN_INVALID → crash-loop).
      const fresh = await refreshCTraderToken({ id: row.id, passwordEnc: row.password_enc } as any);
      if (!fresh) return null;
      try {
        const fc = JSON.parse(safeDecrypt(fresh.passwordEnc) ?? "{}");
        if (!fc.accessToken) return null;
        accessToken = fc.accessToken; refreshToken = fc.refreshToken;
        tokenExpiresAt = fc.tokenExpiresAt ?? tokenExpiresAt;
      } catch { return null; }
    }
    const accountType = (row.account_type ?? '').toLowerCase();
    return {
      account_id:    row.id,
      access_token:  accessToken,
      refresh_token: refreshToken,
      expires_at:    tokenExpiresAt,
      account_type:  accountType,          // what the demo-only guard actually reads
      environment:   accountType,          // the other name it looks for, so neither can miss
      is_live:       accountType !== 'demo',
      ctrader_id:    String(creds.ctraderId ?? ''),
      // WITHOUT THIS, AUTOTRADE REFUSES EVERY ORDER. `execution/account._equity` reads the first
      // positive value among equity/balance/account_equity/accountBalance; none was ever sent, so
      // it returned 0.0 and `guards.check` answered "account equity unknown" on every signal.
      // Sent under BOTH names for the same reason `account_type` and `environment` are: the reader
      // looks for several spellings and neither side should have to know which one it picks.
      balance:       row.balance != null ? Number(row.balance) : null,
      equity:        row.balance != null ? Number(row.balance) : null,
      // THE BALANCE THE ACCOUNT STARTED WITH — what autotrade sizes its risk against.
      //
      // His instruction, 2026-09-03: *"change our risk to static 2% of the starting account
      // balance."* STATIC is the point: sizing off the live balance means the money at risk drifts
      // with every win and loss, so the same setup is a different bet in a month. This is seeded
      // once when the account connects and never overwritten (storage.ts `seedSessionStartingBalance`),
      // so it is the one number that does not move.
      //
      // Null when the account has no session or the seed never ran. The Python side REFUSES to size
      // on a null rather than falling back to the live balance — a silent fallback would risk 2% of
      // something else and look identical in every log.
      starting_balance: await startingBalanceFor(row.default_session_id),
      currency:      row.currency ?? null,
    };
  }

  // THE CALLER SAYS WHICH ACCOUNT IT WANTS: ?ctrader_id=47535363
  //
  // WITHOUT A PIN THIS ENDPOINT HAS NO IDENTITY. It returned "whichever cTrader account was touched
  // most recently", across ALL users (`broker_accounts.user_id` is never filtered) — so the signal
  // platform adopted a stranger's credentials the moment their account moved. And the trigger is not
  // "someone added an account": `storage.updateBrokerAccount` and `updateBrokerAccountSyncStatus`
  // both stamp `updated_at`, and they are called from twelve places — every connect, every sync
  // start and finish, every balance read, every account edit. The scanner re-reads this every ~3
  // minutes (`ctrader_session.py:131`) while the account it AUTHENTICATES as is fixed at boot, so a
  // swap means token-from-B/identity-as-A, which cTrader rejects, and the platform crash-loops. Live,
  // with no restart. Pinning selects ONE ROW and returns its token, its account type and its id
  // together, so those can never disagree — which was the original crash-loop's actual cause.
  app.get('/api/internal/ctrader-credentials', requireAdminSecret, async (req, res) => {
    try {
      const pin = String((req.query.ctrader_id ?? '')).trim();
      if (!pin) {
        // ⚠ UNPINNED NOW REFUSES. It used to return "the most recently updated cTrader account" —
        // and that query is not scoped to any user, so with more than one person on the platform it
        // would hand the signal engine A STRANGER'S ACCOUNT, silently, under our own identity. It
        // would also move on its own: `updated_at` is stamped by every connect, every sync, every
        // balance read, so whoever touched their account last became the signal platform.
        //
        // Refusing is the same ruling the pinned branch above already makes when its account's token
        // is dead: do NOT fall through to somebody else's. Guessing which account should power the
        // signals is exactly the class of error the pin was introduced to end.
        //
        // 412 (precondition failed), not 404: the accounts exist, the SETTING is missing.
        console.error('[ctrader-credentials] REFUSED — CTRADER_SIGNAL_ACCOUNT_ID is not set, so there '
                        + 'is no way to know which account should power the signal platform. It will NOT '
                        + 'be given whichever account was touched last, which may belong to another user.');
        return res.status(412).json({
          error: 'CTRADER_SIGNAL_ACCOUNT_ID is not set — refusing to pick a cTrader account on its '
                 + 'own, because the most recently updated one may belong to a different user. Set it '
                 + 'to the ctid of the account the signal platform should use.',
          needs_setting: 'CTRADER_SIGNAL_ACCOUNT_ID',
        });
      }
      // PINNED READS MUST NOT BE LIMITED BY RECENCY. The pinned account is found by decrypting and
      // matching `ctraderId`, which SQL cannot filter on — and it is precisely the account NOT being
      // touched, so a `LIMIT 5` ordered by recency is exactly how it would be missed.
      // `balance` and `currency` are selected because AUTOTRADE CANNOT SIZE A TRADE WITHOUT THEM.
      // They were not, so `execution/account._equity` found nothing, returned 0.0, and
      // `guards.check` refused every single order with "account equity unknown" — with the kill
      // switch switched ON and everything else correct. Same shape as the `account_type` defect
      // (OPEN.md D4): a guard reading a field the endpoint never sent.
      const { rows } = await pool.query<{
        id: string; account_type: string; password_enc: string; default_session_id?: string | null;
        balance: string | null; currency: string | null;
      }>(`SELECT id, account_type, password_enc, balance, currency, default_session_id FROM broker_accounts WHERE platform = 'ctrader' ORDER BY updated_at DESC LIMIT 200`);

      for (const row of rows) {
        let creds: any;
        try {
          const plain = safeDecrypt(row.password_enc);
          if (!plain) continue;
          creds = JSON.parse(plain);
        } catch { continue; }
        if (String(creds?.ctraderId ?? '') !== pin) continue;
        const out = await ctraderCredsFor(row, creds);
        if (out) return res.json(out);
        // THE PINNED ACCOUNT EXISTS BUT ITS TOKEN IS DEAD. Do NOT fall through to another
        // account — silently trading someone else's is the whole defect this fixes.
        return res.status(409).json({
          error: `cTrader account ${pin} found but its token could not be refreshed — reconnect it`,
          ctrader_id: pin,
        });
      }
      return res.status(404).json({
        error: `no cTrader account with ctraderId ${pin} — check CTRADER_SIGNAL_ACCOUNT_ID`,
        ctrader_id: pin,
      });

    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.put('/api/internal/ctrader-credentials', requireAdminSecret, async (req, res) => {
    const { account_id, access_token, refresh_token, expires_at } = req.body as Record<string, any>;
    if (!account_id || !access_token || !refresh_token)
      return res.status(400).json({ error: 'account_id, access_token, refresh_token required' });
    try {
      const { rows } = await pool.query<{ password_enc: string }>(
        `SELECT password_enc FROM broker_accounts WHERE id = $1`, [account_id]
      );
      if (!rows.length) return res.status(404).json({ error: 'Account not found' });
      const existing = (() => { try { return JSON.parse(safeDecrypt(rows[0].password_enc) ?? '{}'); } catch { return {}; } })();
      const updated = { ...existing, accessToken: access_token, refreshToken: refresh_token, tokenExpiresAt: expires_at ?? (Date.now() + 86_400_000) };
      await pool.query(`UPDATE broker_accounts SET password_enc = $1 WHERE id = $2`, [safeEncrypt(JSON.stringify(updated)), account_id]);
      return res.json({ ok: true });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/signals/watchlist", async (_req, res) => { res.json([]); });
  app.get("/api/signals/active", async (_req, res) => { res.json([]); });
  app.post("/api/signals/:id/promote", async (_req, res) => { res.status(503).json({ error: "Signal generation is disabled" }); });
  app.post("/api/signals/:id/watchlist", async (_req, res) => { res.status(503).json({ error: "Signal generation is disabled" }); });
  app.post("/api/signals/check-outcomes", async (_req, res) => { res.json({ checked: 0, outcomes: [], message: "Signal generation is disabled" }); });
  app.get("/api/signals/monitor/status", async (_req, res) => { res.json({ status: "disabled" }); });

  app.get("/api/pending-setups", async (req, res) => {
    try {
      const filters = {
        symbol: req.query.symbol as string | undefined,
        readyForSignal: req.query.readyForSignal === 'true' ? true : undefined,
        invalidated: req.query.invalidated === 'true' ? true : false,
      };
      res.json(await storage.getPendingSetups(filters));
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch pending setups" });
    }
  });

  app.get("/api/pending-setups/:id", async (req, res) => {
    try {
      const setup = await storage.getPendingSetupById(req.params.id);
      if (!setup) return res.status(404).json({ error: "Pending setup not found" });
      res.json(setup);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch pending setup" });
    }
  });

  // ── Price Alerts ──────────────────────────────────────────────────────────────
  app.post("/api/price-alerts", async (req: Request, res: Response) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    const { symbol, assetClass = "forex", targetPrice, direction, proximityPct = "0" } = req.body as Record<string, string>;
    if (!symbol || !targetPrice || !direction) return res.status(400).json({ error: "symbol, targetPrice and direction are required" });
    if (!["above", "below"].includes(direction)) return res.status(400).json({ error: "direction must be 'above' or 'below'" });
    const parsed = parseFloat(targetPrice);
    if (isNaN(parsed) || parsed <= 0) return res.status(400).json({ error: "targetPrice must be a positive number" });
    const parsedProx = Math.max(0, Math.min(5, parseFloat(proximityPct) || 0));
    try {
      const [created] = await db.insert(priceAlerts).values({
        userId: auth.id, symbol, assetClass, targetPrice: String(parsed), direction, proximityPct: String(parsedProx),
      }).returning();
      return res.json(created);
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/price-alerts", async (req: Request, res: Response) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const symbol = req.query.symbol as string | undefined;
      let query = db.select().from(priceAlerts).where(
        symbol
          ? and(eq(priceAlerts.userId, auth.id), eq(priceAlerts.symbol, symbol))
          : eq(priceAlerts.userId, auth.id)
      );
      const results = await query;
      return res.json(results);
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.delete("/api/price-alerts/:id", async (req: Request, res: Response) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      await db.delete(priceAlerts).where(
        and(eq(priceAlerts.id, req.params.id), eq(priceAlerts.userId, auth.id))
      );
      return res.json({ ok: true });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── LIVE BROKER PRICES, for the journal ticker ────────────────────────────────────────────────
  //
  // His ask, 2026-10-11: real broker prices in the ticker, "in the journal only not landing page".
  //
  // WHERE THEY COME FROM. The signal platform already holds a live FIX quote book
  // (`signal_platform/data/fix_quotes.py`) for the instruments the strategies trade. It pushes the
  // latest bid/ask here every couple of seconds; this file keeps the newest one per symbol IN
  // MEMORY and hands it to signed-in users. Nothing is written to the database — a price is
  // worthless a second later, and a row per tick would be the most pointless table in the schema.
  //
  // ⚠ ONE FEED IN, ONE MAP OUT. Every journal user reads the same object. No browser ever opens a
  // broker connection of its own — that would multiply sockets with the user base, which is the
  // exact failure `docs/ctrader-scaling.md` exists to prevent.
  //
  // ⚠ DECLARED BEFORE `/api/prices/:symbol` BELOW, AND THAT ORDER IS LOAD-BEARING. Express matches
  // in order, so with the routes the other way round "live" is read as a SYMBOL NAME and this
  // endpoint can never be reached.
  //
  // The four stub routes below are deliberately untouched: AssetPage.tsx still calls them through
  // useFastPrice/usePrices, and changing what they return would change that page.
  type LivePrice = { bid: number; ask: number; receivedAt: number };
  const livePrices = new Map<string, LivePrice>();

  /** The platform pushes the whole book at once. Admin secret, same guard as the other internal routes. */
  app.post("/api/internal/prices", requireAdminSecret, (req: Request, res: Response) => {
    const rows = Array.isArray((req.body as any)?.prices) ? (req.body as any).prices : null;
    if (!rows) return res.status(400).json({ error: "prices[] required" });
    const now = Date.now();
    let stored = 0;
    for (const r of rows) {
      const symbol = String(r?.symbol ?? "").trim();
      const bid = Number(r?.bid), ask = Number(r?.ask);
      // A symbol the feed could not price arrives as null — skip it rather than storing a zero,
      // which would render as a real price of 0.00000.
      //
      // ⚠ `> 0`, NOT JUST `isFinite`. `Number(null)` is 0 and 0 IS finite, so a finiteness check
      // alone accepted exactly the unpriceable symbol it was written to reject — measured, it stored
      // 6 of 6 when 5 were valid. No instrument trades at or below zero, so this is also the right
      // rule and not merely a null guard.
      //
      // A crossed book (ask <= bid) is refused upstream at `fix_quotes.live_quote`
      // (signal_platform/data/fix_quotes.py:98), which is the only writer here.
      if (!symbol || !(bid > 0) || !(ask > 0)) continue;
      livePrices.set(symbol, { bid, ask, receivedAt: now });
      stored++;
    }
    return res.json({ ok: true, stored });
  });

  // ── MYFXBOOK CALENDAR: the two ends of a scrape that happens OUTSIDE this container ──────────
  //
  // The browser cannot live here. This image's own Dockerfile forbids it, because on 2026-09-07 a
  // Chrome that failed to shut down was started every 15 minutes until the box ran out of memory
  // and both this site and Coolify stopped answering. So the scrape runs in a container that EXITS,
  // and talks to these two endpoints: one to ask whether it should run at all, one to hand the
  // rows back.
  //
  // ⚠ THE DECISION LIVES HERE, NOT IN THE SCRAPER. Only the app knows what is in the calendar and
  // how often we have already asked, so only the app can say "a figure is missing" or "you have
  // had enough for today". A scraper that decided for itself would be a second copy of the rule.

  app.get("/api/internal/calendar/due", requireAdminSecret, async (_req: Request, res: Response) => {
    try {
      const d = await decideDue();
      return res.json(d);
    } catch (e: any) {
      // Never answer "due" on an error. If we cannot read the limiter, we do not get to spend a
      // six-minute browser on a guess.
      console.error("[mfb] due check failed:", e?.message ?? e);
      return res.json({ due: false, kind: null, reason: `due check failed: ${e?.message ?? e}` });
    }
  });

  app.post("/api/internal/calendar/ingest", requireAdminSecret, async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as any;
    const kind = body.kind === "release" ? "release" : "sweep";
    const runId: string | null = typeof body.runId === "string" ? body.runId : null;
    const tookMs = Number.isFinite(body.tookS) ? Math.round(body.tookS * 1000) : undefined;

    // A FAILED RUN IS STILL A RUN. It has to be recorded, or being blocked would cost nothing and
    // the backoff would never engage.
    if (body.ok !== true) {
      const error = String(body.error ?? "scraper reported failure");
      if (runId) await finishRun(runId, { ok: false, blocked: looksBlocked(error), tookMs, error });
      return res.status(202).json({ ok: false, recorded: true, blocked: looksBlocked(error) });
    }

    const events = Array.isArray(body.events) ? body.events : [];
    try {
      const stored = await ingestMyfxbookEvents(events);
      if (runId) await finishRun(runId, { ok: true, rowCount: stored.events, newCount: stored.newEvents, tookMs });
      return res.json({ ok: true, ...stored });
    } catch (e: any) {
      const error = `ingest failed: ${e?.message ?? e}`;
      if (runId) await finishRun(runId, { ok: false, tookMs, error });
      console.error("[mfb]", error);
      return res.status(500).json({ ok: false, error });
    }
  });

  /** Claim a slot. Returns the run id the scraper must hand back, so one fetch is one row. */
  app.post("/api/internal/calendar/claim", requireAdminSecret, async (req: Request, res: Response) => {
    const kind = (req.body as any)?.kind === "release" ? "release" : "sweep";
    const d = await decideDue();
    // ⚠ RE-CHECKED HERE, not trusted from the caller. The timer asked a minute ago; between then
    // and now another run could have started. The claim is the only moment that counts.
    if (!d.due) return res.status(409).json({ ok: false, reason: d.reason });
    const runId = await startRun(kind);
    return res.json({ ok: true, runId, kind: d.kind });
  });

  // ── BARCHART futures-options GREEKS & VOLATILITY (19 Nov 2026) — the same three-step shape as the calendar ──────
  // Six fetches a day (Asia / London / New York open + 5 and + 20 minutes); every rule is in `scrapers/bcLimits.ts`.
  // ⚠ SWITCHED OFF until he says otherwise (BARCHART_ENABLED, default off): `due` then answers "switched off" and the
  // claim refuses, so even an installed host timer could not run it.
  app.get("/api/internal/barchart/due", requireAdminSecret, async (_req: Request, res: Response) => {
    try {
      return res.json(await bcDecideDue());
    } catch (e: any) {
      console.error("[barchart] due check failed:", e?.message ?? e);
      return res.json({ due: false, slot: null, reason: `due check failed: ${e?.message ?? e}` });
    }
  });

  app.post("/api/internal/barchart/claim", requireAdminSecret, async (_req: Request, res: Response) => {
    const d = await bcDecideDue();                              // re-checked here, never trusted from the caller
    if (!d.due || !d.slot) return res.status(409).json({ ok: false, reason: d.reason });
    const runId = await bcStartRun(d.slot);
    return res.json({ ok: true, runId, slot: d.slot });
  });

  // THE DAY'S LEVELS — the container sends the FINISHED message (his guide applied in `server/python/barchart_levels.py`)
  // and this posts it. NOTHING IS STORED (his rule, 20 Nov 2026: "scrape the data then find what we need … then
  // immediately discard that data") — only the run record, so an open cannot run twice. A failure or a block goes to
  // HIS DM at once, never silently. The admin page's "Send the levels to my DM instead" sends them to his DM.
  app.post("/api/internal/barchart/levels", requireAdminSecret, async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as any;
    const runId: string | null = typeof body.runId === "string" ? body.runId : null;
    const tookMs = Number.isFinite(body.tookS) ? Math.round(body.tookS * 1000) : undefined;
    const dm = (process.env.WATCHDOG_CHAT_ID ?? "").trim().replace(/^"|"$/g, "");
    if (body.ok !== true || typeof body.message !== "string" || !body.message.trim()) {
      const error = String(body.error ?? "the levels run reported a failure").slice(0, 500);
      const blocked = body.blocked === true || looksBlocked(error);
      if (runId) await bcFinishRun(runId, { ok: false, blocked, tookMs, error });
      if (dm) await telegramNotificationService?.sendMessage(dm,
        `⚠️ <b>Barchart levels NOT posted</b> (${String(body.slot ?? "?")}) — ${blocked ? "Barchart refused the page" : error}`,
        { parse_mode: "HTML" }).catch(() => false);
      return res.status(202).json({ ok: false, recorded: true, blocked });
    }
    // THE NEW SCRAPER STORES ITS TABLES AND THE ENGINE POSTS THE DEALER MAP (23 Nov 2026, docs/options-levels.md) — it
    // says so with `mapped: true`, and nothing is posted here (the same levels would go out twice). The server's OLD copy
    // of the scraper sends a finished message without that flag and keeps posting exactly as before.
    if (body.mapped === true) {
      if (runId) await bcFinishRun(runId, { ok: true, tookMs });
      return res.json({ ok: true, posted: false });
    }
    const { serverSwitch } = await import("./lib/engineSettings");
    const toDm = await serverSwitch("barchart_to_dm");               // the admin page's "send to my DM instead"
    const message = body.message.slice(0, 4000);
    const sent = toDm && dm
      ? await telegramNotificationService?.sendMessage(dm, message, { parse_mode: "HTML" }).catch(() => false)
      : await telegramNotificationService?.sendToChannel(message, { parse_mode: "HTML" }).catch(() => false);
    if (runId) await bcFinishRun(runId, { ok: !!sent, tookMs, error: sent ? undefined : "Telegram refused the post" });
    return res.json({ ok: !!sent });
  });

  // PIX OPTIONS — each open's two tables (Investing.com's overnight table + Barchart's), STORED (his order 23 Nov 2026);
  // the signal engine maps them and posts the day's levels. Secret-only, strict (`server/lib/optionsSnapshot.ts`).
  app.post("/api/internal/options/snapshot", requireAdminSecret, async (req: Request, res: Response) => {
    const { parseSnapshots, storeSnapshots } = await import("./lib/optionsSnapshot");
    const got = parseSnapshots(req.body ?? {});
    if (!got.ok) return res.status(400).json({ ok: false, error: got.error });
    try {
      const n = await storeSnapshots(pool, got.runId, got.slot, got.snaps);
      return res.json({ ok: true, stored: n });
    } catch (e: any) {
      console.error("[options] snapshot not stored:", e?.message ?? e);
      return res.status(500).json({ ok: false, error: "not stored" });
    }
  });

  // THE SCRAPER'S OWN FILES, for the server's runner to fetch before each run (23 Nov 2026) — so a deploy reaches the
  // scraper without anyone copying files on the server by hand (`scripts/bc/run.sh`). Secret-only; a fixed list.
  app.get("/api/internal/options/scraper/:name", requireAdminSecret, async (req: Request, res: Response) => {
    const allowed = ["barchart_greeks.py", "barchart_parse.py", "barchart_levels.py", "barchart_message.py",
                     "sentry_options.py", "barchart_snapshot.py", "barchart_read.py", "popups.py"];
    const name = String(req.params.name ?? "");
    if (!allowed.includes(name)) return res.status(404).json({ ok: false });
    const path = await import("path");
    const fs = await import("fs/promises");
    try {
      const text = await fs.readFile(path.join(process.cwd(), "server", "python", name), "utf-8");
      return res.type("text/x-python").send(text);
    } catch {
      return res.status(404).json({ ok: false });
    }
  });

  // THE SPOT PRICE FOR THE CONVERSION (strike × spot ÷ futures) — the same live FIX quotes the journal ticker reads,
  // for the levels container, which has no user login. Secret-only, read-only, the mid of bid and ask.
  app.get("/api/internal/barchart/spot", requireAdminSecret, (req: Request, res: Response) => {
    const symbol = String(req.query.symbol ?? "");
    const p = livePrices.get(symbol);
    if (!p) return res.status(404).json({ ok: false, error: `no live price for ${symbol}` });
    return res.json({ ok: true, symbol, mid: (p.bid + p.ask) / 2, ageMs: Date.now() - p.receivedAt });
  });

  /**
   * Read by the journal ticker. REQUIRING AUTH IS WHAT MAKES THIS JOURNAL-ONLY — it is the whole
   * mechanism behind "not landing page", not a convention. The landing page keeps its static list.
   */
  app.get("/api/prices/live", async (req: Request, res: Response) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    const now = Date.now();
    // AGE IS MEASURED FROM THE PUSH, AND THAT IS ENOUGH TO SPOT A SHUT MARKET. The feed refuses to
    // hand out a quote older than 15s (`fix_quotes._FRESH_S`), so a symbol that goes quiet simply
    // stops being pushed and its age here climbs without limit. The 15s the feed allows is the only
    // error in this number, which is why the client's "market closed" threshold is minutes, not
    // seconds — see JournalHeader.tsx.
    const prices = [...livePrices.entries()].map(([symbol, p]) => ({
      symbol, bid: p.bid, ask: p.ask, ageMs: now - p.receivedAt,
    }));
    res.setHeader("Cache-Control", "no-store");
    return res.json({ prices, at: new Date(now).toISOString() });
  });

  // Price routes — not used (signal-only mode, no price streaming)
  app.get("/api/prices/status",          (_req, res) => res.json({ ok: false, mode: "signal-only" }));
  app.get("/api/prices/:symbol/candles", (_req, res) => res.status(204).end());
  app.get("/api/prices/:symbol",         (_req, res) => res.status(204).end());
  app.post("/api/prices/batch",          (_req, res) => res.json([]));

  app.get("/api/gemini/status", async (req, res) => {
    try {
      const isConfigured = isGeminiConfigured();

      // Check Python google-genai package availability
      let pythonPackage = false;
      let pythonError = "";
      try {
        const { execFileSync } = await import("child_process");
        execFileSync(PYTHON_BIN, ["-c", "from google import genai"], { timeout: 8000, stdio: "pipe" });
        pythonPackage = true;
      } catch (e: any) {
        pythonError = e?.stderr?.toString?.()?.trim() || e?.message || "google-genai not importable";
      }

      if (!isConfigured) {
        return res.json({
          configured: false,
          connected: false,
          pythonPackage,
          pythonError: pythonError || undefined,
          message: "GOOGLE_API_KEY is not set — add it to your server environment variables.",
        });
      }

      const connectionTest = await testGeminiConnection();
      res.json({
        configured: true,
        connected: connectionTest.success,
        pythonPackage,
        pythonError: pythonError || undefined,
        message: connectionTest.message,
      });
    } catch (error: any) {
      res.status(500).json({ error: error?.message || "Failed to check Gemini status" });
    }
  });

  // Free-tier usage stats — live counter of RPM / RPD consumption.
  app.get("/api/gemini/usage", (_req, res) => {
    res.json(geminiRateLimiter.getStats());
  });

  app.post("/api/gemini/validate", async (_req, res) => { res.status(503).json({ error: "Signal generation is disabled" }); });
  app.post("/api/gemini/scan",     async (_req, res) => { res.status(503).json({ error: "Signal generation is disabled" }); });
  app.post("/api/gemini/analyze",  async (_req, res) => { res.status(503).json({ error: "Signal generation is disabled" }); });
  app.post("/api/gemini/quick-scan", async (_req, res) => { res.status(503).json({ error: "Signal generation is disabled" }); });

  app.get("/api/charts/status",     async (_req, res) => { res.json({ available: false }); });
  app.post("/api/charts/generate",  async (_req, res) => { res.status(503).json({ error: "Signal generation is disabled" }); });
  app.post("/api/charts/cleanup",   async (_req, res) => { res.json({ success: true }); });

  console.log('[Server] Signal monitor: DISABLED');

  // ── Trader AI chat (disabled) ────────────────────────────────────────────────
  app.post("/api/trader-ai/chat", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    return res.json({ reply: "", chatId: null });
  });
  app.post("/api/trader-ai/chat/__disabled", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const { messages, sessionId, chatId: chatIdInput, model: modelParam } = req.body as {
        messages: Array<{ role: string; content: string }>;
        sessionId?: string;
        chatId?:   string;
        model?:    string;
      };
      if (!messages || !Array.isArray(messages) || messages.length === 0) {
        return res.status(400).json({ error: "messages array required" });
      }

      const apiKey = process.env.GOOGLE_API_KEY || "";
      if (!apiKey) {
        return res.status(503).json({ error: "GOOGLE_API_KEY is not configured on this server." });
      }

      // Verify the session, if any, belongs to the authenticated user.
      if (sessionId) {
        const session = await storage.getSessionById(sessionId);
        if (!session || session.userId !== auth.id) {
          return res.status(404).json({ error: "Session not found" });
        }
      }

      // Fetch and remap trade data for this session, scoped to the user.
      const rawTrades = await storage.getJournalEntries(auth.id, sessionId || undefined);
      const trades    = rawTrades.map((e) => remapJournalEntry(e as Record<string, any>));

      const question = messages[messages.length - 1].content;

      if (trades.length === 0) {
        return res.json({
          reply: "No trades found for this session yet. Record some trades first and I'll be able to give you data-driven analysis.",
        });
      }

      // Pre-compute metrics, drawdown, and strategy audit in parallel so the
      // AI has the same rich context as every analytics panel.
      const sessionObj   = sessionId ? await storage.getSessionById(sessionId) : null;
      const startingBal: number  = (sessionObj as any)?.startingBalance ?? 10_000;
      const brokerTzOffset: number | undefined =
        (sessionObj as any)?.brokerTimezone != null
          ? parseInt(String((sessionObj as any).brokerTimezone), 10)
          : undefined;

      const [metricsRes, drawdownRes, auditRes] = await Promise.allSettled([
        computeMetrics(rawTrades),
        computeDrawdown(rawTrades, startingBal),
        computeStrategyAudit(rawTrades, startingBal),
      ]);

      // Fix: computeMetrics returns .metrics not .result
      const metricsContext: Record<string, any> | undefined =
        metricsRes.status === "fulfilled" && metricsRes.value?.success
          ? (metricsRes.value as any).metrics
          : undefined;
      const drawdownContext: Record<string, any> | undefined =
        drawdownRes.status === "fulfilled" && (drawdownRes.value as any)?.success
          ? drawdownRes.value as any
          : undefined;
      const auditContext: Record<string, any> | undefined =
        auditRes.status === "fulfilled" && (auditRes.value as any)?.success
          ? auditRes.value as any
          : undefined;

      if (metricsRes.status === "rejected")  console.warn("[TraderAI] Metrics failed:", (metricsRes.reason as any)?.message);
      if (drawdownRes.status === "rejected") console.warn("[TraderAI] Drawdown failed:", (drawdownRes.reason as any)?.message);
      if (auditRes.status === "rejected")    console.warn("[TraderAI] Audit failed:", (auditRes.reason as any)?.message);

      // Resolve / create the persistent chat record before calling the LLM
      // so the user message is durable even if the AI call fails.
      let chatId: string | null = chatIdInput || null;
      if (chatId) {
        const existing = await getAIChat(chatId, auth.id);
        if (!existing) chatId = null;     // unknown / wrong owner — start fresh
      }
      if (!chatId) {
        const created = await createAIChat(
          auth.id,
          sessionId || null,
          titleFromQuestion(question),
        );
        chatId = created.id;
      }
      await appendAIChatMessage(chatId, "user", question);

      // Route through the warm Python QA worker — grounded in real data,
      // multi-turn aware, with metrics context for richer answers.
      try {
        const answer = await askTraderAI({
          trades,
          question,
          messages,
          metrics_context:   metricsContext,
          drawdown_context:  drawdownContext,
          audit_context:     auditContext,
          broker_timezone:   brokerTzOffset,
          model: modelParam || undefined,
        });
        await appendAIChatMessage(chatId, "model", answer ?? "");
        return res.json({ reply: answer ?? "", chatId });
      } catch (engineErr: any) {
        console.error("[TraderAI] AI worker error:", engineErr?.message);
        return res.status(500).json({
          error:  engineErr?.message || "AI engine failed",
          chatId,
        });
      }
    } catch (err: any) {
      console.error("[TraderAI] Error:", err.message);
      return res.status(500).json({ error: err.message || "AI request failed" });
    }
  });

  // ── Trader-AI chat history (CRUD) ───────────────────────────────────────────
  app.get("/api/trader-ai/chats", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const sessionId = (req.query.sessionId as string | undefined) || undefined;
      const chats = await listAIChats(auth.id, sessionId);
      return res.json({ chats });
    } catch (err: any) {
      console.error("[TraderAI] listChats error:", err.message);
      return res.status(500).json({ error: err.message || "Failed to list chats" });
    }
  });

  app.get("/api/trader-ai/chats/:id", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const chat = await getAIChat(req.params.id, auth.id);
      if (!chat) return res.status(404).json({ error: "Chat not found" });
      const messages = await getAIChatMessages(chat.id);
      return res.json({ chat, messages });
    } catch (err: any) {
      console.error("[TraderAI] getChat error:", err.message);
      return res.status(500).json({ error: err.message || "Failed to load chat" });
    }
  });

  app.post("/api/trader-ai/chats", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const { sessionId, title } = req.body as { sessionId?: string; title?: string };
      const chat = await createAIChat(
        auth.id,
        sessionId || null,
        (title && title.trim()) || "New chat",
      );
      return res.status(201).json({ chat });
    } catch (err: any) {
      console.error("[TraderAI] createChat error:", err.message);
      return res.status(500).json({ error: err.message || "Failed to create chat" });
    }
  });

  app.patch("/api/trader-ai/chats/:id", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const { title } = req.body as { title?: string };
      if (!title || !title.trim()) {
        return res.status(400).json({ error: "title is required" });
      }
      const chat = await renameAIChat(req.params.id, auth.id, title.trim());
      if (!chat) return res.status(404).json({ error: "Chat not found" });
      return res.json({ chat });
    } catch (err: any) {
      console.error("[TraderAI] renameChat error:", err.message);
      return res.status(500).json({ error: err.message || "Failed to rename chat" });
    }
  });

  app.delete("/api/trader-ai/chats/:id", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const ok = await deleteAIChat(req.params.id, auth.id);
      if (!ok) return res.status(404).json({ error: "Chat not found" });
      return res.json({ success: true });
    } catch (err: any) {
      console.error("[TraderAI] deleteChat error:", err.message);
      return res.status(500).json({ error: err.message || "Failed to delete chat" });
    }
  });

  // ════════════════════════════════════════════════════════════════════════════
  // COPY TRADING API
  // All routes under /api/copy — shares the existing PostgreSQL database.
  // The Python microservices (FastAPI on port 8001) consume the same tables.
  // ════════════════════════════════════════════════════════════════════════════

  // ── Accounts ─────────────────────────────────────────────────────────────────
  app.get("/api/copy/accounts", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      const accounts = await storage.getCopyAccounts(auth.id);
      return res.json(accounts.map(({ passwordEnc: _, ...a }) => a));
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  app.get("/api/copy/accounts/:id", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      const account = await storage.getCopyAccountById(req.params.id);
      if (!account) return res.status(404).json({ error: "Account not found" });
      if (account.userId !== auth.id) return res.status(403).json({ error: "Forbidden" });
      const { passwordEnc: _, ...safe } = account;
      return res.json(safe);
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  app.post("/api/copy/accounts", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      const { nickname, platform, brokerServer, loginId, password, role, symbolPrefix, symbolSuffix } = req.body;
      if (!loginId || !password || !role || !platform) return res.status(400).json({ error: "Missing required fields: loginId, password, role, platform" });
      const account = await storage.createCopyAccount({ nickname: nickname || loginId, platform, brokerServer, loginId, passwordEnc: safeEncrypt(password), role, symbolPrefix, symbolSuffix, userId: auth.id, isActive: true });
      const { passwordEnc: _, ...safe } = account;
      return res.status(201).json(safe);
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  app.put("/api/copy/accounts/:id", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      const existing = await storage.getCopyAccountById(req.params.id);
      if (!existing) return res.status(404).json({ error: "Account not found" });
      if (existing.userId !== auth.id) return res.status(403).json({ error: "Forbidden" });
      const { password, userId: _uid, ...rest } = req.body;
      const updates: any = { ...rest };
      if (password) updates.passwordEnc = safeEncrypt(password);
      const updated = await storage.updateCopyAccount(req.params.id, updates);
      const { passwordEnc: _, ...safe } = updated!;
      return res.json(safe);
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  app.delete("/api/copy/accounts/:id", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      const existing = await storage.getCopyAccountById(req.params.id);
      if (!existing) return res.status(404).json({ error: "Account not found" });
      if (existing.userId !== auth.id) return res.status(403).json({ error: "Forbidden" });
      return res.json({ success: await storage.deleteCopyAccount(req.params.id) });
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  // ── Masters ───────────────────────────────────────────────────────────────────
  app.get("/api/copy/masters/public", async (req, res) => {
    try {
      return res.json(await storage.getPublicMastersWithStats());
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  /** Copy-engine liveness + server config. The Python engine UPSERTs copy_engine_heartbeat
   *  every ~60s; if the beat is stale the engine is down (likely a missing secret crash-loop). */
  app.get("/api/copy/engine-status", async (req, res) => {
    try {
      const user = await verifyToken(req.headers.authorization);
      if (!user) return res.status(401).json({ error: "Unauthorized" });
      const r = await pool.query(`SELECT beat_at, masters, providers FROM copy_engine_heartbeat WHERE id = 1`);
      const beat = r.rows[0]?.beat_at ? new Date(r.rows[0].beat_at) : null;
      const ageSec = beat ? Math.round((Date.now() - beat.getTime()) / 1000) : null;
      return res.json({
        engineAlive: ageSec != null && ageSec < 180,   // beats every ~60s
        lastHeartbeat: beat, heartbeatAgeSec: ageSec,
        mastersLoaded: r.rows[0]?.masters ?? null,
        providersRunning: r.rows[0]?.providers ?? null,
        copyEngineEnabled: process.env.COPY_ENGINE_ENABLED !== "false",
        ctraderConfigured: !!process.env.CTRADER_CLIENT_ID && !!process.env.CTRADER_CLIENT_SECRET,
        copyBotConfigured: !!process.env.TELEGRAM_COPY_BOT_TOKEN,
        relayConfigured: !!process.env.TELEGRAM_API_ID && !!process.env.TELEGRAM_API_HASH,
        encryptionKeySet: !!process.env.COPY_ENCRYPTION_KEY,
      });
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  /** Trade Sync panel aggregate — ONE call shapes the whole panel (client/src/features/trade-sync).
   *  All user-scoped. Dollar PnL is only reported where it truly exists (journal trades / balances);
   *  copy rows carry no profit column, so per-trade PnL is null (the UI renders "—"), while win/loss
   *  is computed honestly from entry vs closed price direction. */
  app.get("/api/copy/overview", async (req: Request, res: Response) => {
    try {
      const user = await verifyToken(req.headers.authorization);
      if (!user) return res.status(401).json({ error: "Unauthorized" });
      const uid = user.id;

      const [own, rels, feedR, provR, studioM, kpiT, histR] = await Promise.all([
        // `copy_enabled` IS SELECTED, NOT FILTERED ON, and the filter happens where the LIST is
        // built (see `ownAccounts` below). These same rows also feed the TOTAL EQUITY KPI, and
        // filtering here would have made switching an account off shrink the money figure at the top
        // of the panel - reading as though his balance had gone somewhere. A visibility switch must
        // not move a number about how much he has.
        pool.query(`SELECT id, name, platform, balance, currency, connection_type, login_id, copy_enabled
                      FROM broker_accounts WHERE user_id = $1 ORDER BY created_at`, [uid]),
        // A DROPPED RELATIONSHIP IS GONE FROM HERE, and this ONE filter is the whole of it. Both lists
        // he sees are built from these rows - Connected accounts (`copies`) and Mirror feeds (via
        // `selfRows`) - so excluding a dropped row once removes it from both, which is what Drop
        // deleting the row used to achieve.
        //
        // `dropped_at IS NULL`, NOT `is_active = true`. There is deliberately no live-only filter
        // here, because a PAUSED relationship must still show, badged Paused - the engine auto-pauses
        // one that breaches its drawdown cap (copy_platform/risk_guard.py) and he has to be able to
        // see that happened. Dropped and paused are different states and only one of them hides.
        //
        // WHICH ACCOUNTS are on each side is selected here on purpose. Without
        // `f.broker_account_id` and `m.broker_account_id` the setup panel cannot say which of his
        // accounts is the master or which are mirrors, so it showed "no master set" while the same
        // page rendered a "Stop mirroring" button — it knew copying was on and could not say what
        // was being copied. Every column below is in docker-migrate.sql (ADD COLUMN IF NOT EXISTS),
        // which is what production actually applies; selecting one that is not there would 42703
        // and take this whole endpoint down, not just the panel.
        pool.query(`SELECT f.id, f.is_active, f.lot_mode, f.lot_multiplier, f.fixed_lot, f.risk_percent,
                           f.master_id, f.broker_account_id AS follower_account_id,
                           f.symbol_whitelist, f.active_sessions, f.max_dd_percent, f.risk_accepted,
                           m.strategy_name, m.source_type, m.require_approval,
                           m.broker_account_id AS master_account_id,
                           m.user_id AS master_user_id
                      FROM copy_followers f JOIN copy_masters m ON m.id = f.master_id
                     WHERE f.user_id = $1 AND f.dropped_at IS NULL
                     ORDER BY f.created_at DESC`, [uid]),
        // EVERY ACTION OF EACH COPIED TRADE (open, stop moves, partial closes, close) — folded into ONE row per trade
        // by `lib/copyFeed` below. Shown one row per ACTION until 22 Nov, so one trade with six stop moves read as eight
        // identical trades in the Mirror feed, Recent activity and History. 300 actions = enough for the latest trades.
        pool.query(`SELECT cf.id, cf.follower_id, cf.symbol, cf.action, cf.volume, cf.entry_price, cf.closed_price,
                           cf.event_type, COALESCE(cf.executed_at, cf.created_at) AS at,
                           EXTRACT(EPOCH FROM (cf.executed_at - ctm.created_at)) * 1000 AS ms,
                           ctm.external_id AS master_key, ba.name AS account,
                           m.strategy_name AS source
                      FROM copy_trades_follower cf
                      JOIN copy_followers f ON f.id = cf.follower_id AND f.user_id = $1
                      LEFT JOIN copy_trades_master ctm ON ctm.id = cf.master_trade_id
                      LEFT JOIN copy_masters m ON m.id = f.master_id
                      LEFT JOIN broker_accounts ba ON ba.id = f.broker_account_id
                     WHERE cf.status = 'executed'
                     ORDER BY COALESCE(cf.executed_at, cf.created_at) DESC LIMIT 300`, [uid]),
        pool.query(`SELECT m.id, m.strategy_name, m.source_type, m.trading_style, m.require_approval,
                           (SELECT COUNT(*) FROM copy_followers cf2 WHERE cf2.master_id = m.id AND cf2.is_active) AS followers
                      FROM copy_masters m
                     WHERE m.is_public = true AND m.is_active = true AND m.user_id <> $1
                     ORDER BY followers DESC, m.created_at DESC LIMIT 30`, [uid]),
        // EVERY master, not one. His instruction, 2026-09-29: *"list all the ctrader accounts that
        // user has so that he can choose which ones to list to public to be followed... I should be
        // able to list and unlist all of them."* This read `LIMIT 1`, so however many accounts he
        // had, the Provider studio could only ever describe ONE — and which one was decided by
        // `created_at DESC`, not by him.
        //
        // `broker_account_id` is selected because it is the JOIN KEY: each account's own listing
        // state hangs off it, and without it a per-account switch has nothing to read.
        pool.query(`SELECT m.id, m.broker_account_id, m.strategy_name, m.description,
                           m.is_public, m.require_approval
                      FROM copy_masters m
                     WHERE m.user_id = $1 AND m.source_type NOT IN ('telegram', 'telegram_user')
                       AND COALESCE(m.description, '') <> 'Self-copy source'
                     ORDER BY m.created_at DESC`, [uid]),
        pool.query(`SELECT COALESCE(SUM(pnl), 0) AS today
                      FROM trades WHERE user_id = $1 AND created_at >= date_trunc('day', now())`, [uid]),
        // EVERY column qualified: copy_trades_follower and copy_followers BOTH have created_at,
        // so an unqualified reference is ambiguous and Postgres errors the whole endpoint out.
        pool.query(`SELECT COUNT(*) FILTER (WHERE cf.closed_price IS NOT NULL) AS closed,
                           COUNT(*) FILTER (WHERE cf.closed_price IS NOT NULL AND
                             ((cf.action = 'BUY'  AND cf.closed_price > cf.entry_price) OR
                              (cf.action = 'SELL' AND cf.closed_price < cf.entry_price))) AS won,
                           COUNT(*) FILTER (WHERE COALESCE(cf.executed_at, cf.created_at) >= date_trunc('day', now())) AS today
                      FROM copy_trades_follower cf
                      JOIN copy_followers f ON f.id = cf.follower_id AND f.user_id = $1
                     WHERE cf.status = 'executed'`, [uid]),
      ]);

      const myMaster = studioM.rows[0] ?? null;
      // ⚠ THE STUDIO'S ACCOUNT LIST IS NOT `ownAccounts` AND MUST NOT BECOME IT. `ownAccounts` is
      // filtered on `copy_enabled` (his copier gate, added the same morning), so an account he had
      // switched OFF for self-copying would silently disappear from the Provider studio as well —
      // straight against *"list all the ctrader accounts that user has"*. Two questions, two lists,
      // built from the same rows.
      const masterFor = new Map<string, any>();
      for (const m of studioM.rows) if (m.broker_account_id) masterFor.set(m.broker_account_id, m);
      const [reqsR, folsR] = myMaster
        ? await Promise.all([
            // PENDING FOLLOW REQUESTS — three clauses, each stopping a different false positive.
            //
            // This used to be "any inactive follower on any master I own", which meant HIS OWN
            // ACCOUNTS appeared in Provider Studio as strangers asking to follow him the moment he
            // pressed Stop mirroring, since stopping sets exactly that flag.
            //
            //  • f.user_id <> m.user_id  — HIM copying HIMSELF is not a customer. Keyed on who owns
            //                              the two rows, NOT on the 'Self-copy source' marker: that
            //                              marker is written by only one of the two paths that build
            //                              a self-copy, and his real data does not carry it.
            //  • require_approval        — only a master with a queue can have one
            //  • deployed_at IS NULL     — never started, so it is waiting rather than paused; every
            //                              path that creates an ACTIVE follower stamps deployed_at,
            //                              and the subscribe path deliberately does not.
            pool.query(`SELECT f.id, f.user_id, f.lot_mode, f.lot_multiplier, f.fixed_lot, f.risk_percent, f.created_at
                          FROM copy_followers f JOIN copy_masters m ON m.id = f.master_id
                         WHERE m.user_id = $1 AND f.is_active = false
                           AND f.user_id <> m.user_id
                           AND m.require_approval = true
                           AND f.deployed_at IS NULL
                           -- DECLINED REQUESTS LEAVE THE QUEUE. Decline marks the row retired rather
                           -- than deleting it (it could not delete it - audit rows point at it), so
                           -- without this the declined request would sit in the queue for ever and the
                           -- button would look like it had done nothing.
                           AND f.dropped_at IS NULL
                         ORDER BY f.created_at DESC LIMIT 20`, [uid]),
            // ACTIVE FOLLOWERS + AUM — him copying himself is excluded, or mirroring his own $9,999
            // account into his own $1,000 account reports him as a provider with a follower and
            // $1,000 under management. Same key as above (`f.user_id <> m.user_id`) rather than the
            // 'Self-copy source' marker, which his real relationship does not carry: it was built
            // through the Provider Studio, so the marker version excluded nothing at all.
            pool.query(`SELECT f.id, f.user_id, f.lot_mode, f.lot_multiplier, f.fixed_lot, f.risk_percent, f.created_at,
                           (SELECT COALESCE(SUM(ba.balance::numeric), 0) FROM broker_accounts ba WHERE ba.id = f.broker_account_id) AS bal
                          FROM copy_followers f JOIN copy_masters m ON m.id = f.master_id
                         WHERE m.user_id = $1 AND f.is_active = true
                           AND f.user_id <> m.user_id
                         ORDER BY f.created_at DESC LIMIT 50`, [uid]),
          ])
        : [{ rows: [] }, { rows: [] }] as any[];

      const num = (v: any) => (v == null ? 0 : Number(v));
      const lotTag = (r: any) =>
        r.lot_mode === 'fixed' ? `${num(r.fixed_lot).toFixed(2)} fixed`
        : r.lot_mode === 'risk' ? `${num(r.risk_percent)}% risk`
        : `${num(r.lot_multiplier || 1).toFixed(1)}x lot`;
      const ago = (d: any) => {
        const s = Math.max(0, (Date.now() - new Date(d).getTime()) / 1000);
        return s < 90 ? `${Math.round(s)}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago`
          : s < 129600 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`;
      };
      const short = (id: string) => `Trader ${String(id).slice(0, 6)}`;
      // The copy ACTIONS, and the copied TRADES they fold into (one row per follower × master trade).
      const feedActions: CopyAction[] = feedR.rows.map((r: any) => ({
        followerId: String(r.follower_id), masterKey: r.master_key != null ? String(r.master_key) : null,
        event: String(r.event_type || ''), side: String(r.action || ''), symbol: String(r.symbol || ''),
        volume: num(r.volume), entry: r.entry_price != null ? num(r.entry_price) : null,
        closed: r.closed_price != null ? num(r.closed_price) : null, at: r.at,
        ms: r.ms != null ? num(r.ms) : null, account: r.account ?? null,
      }));
      const copiedTrades = foldTrades(feedActions);
      // EVERY account, switched on for the copier or not - this is "how much I have", not "how much
      // the copier is driving". Narrowing it to the copier-enabled ones is the bug described above.
      const equity = own.rows.reduce((a: number, r: any) => a + num(r.balance), 0);
      const active = rels.rows.filter((r: any) => r.is_active);
      const closed = num(histR.rows[0]?.closed), won = num(histR.rows[0]?.won);

      // THE SAVED SELF-COPY SETUP, so the panel can show what he actually configured.
      //
      // "SELF-COPY" MEANS THE MASTER IS ALSO HIS — not that a particular endpoint created it.
      // This first shipped keyed on `description = 'Self-copy source'`, the marker
      // `POST /api/copy/self-copy` stamps. It restored nothing for him, and the live data says why:
      // his only cTrader master is named "My signal service" — the Provider Studio's default — so
      // he built the relationship through `POST /api/copy/masters` instead, and no master carrying
      // that marker exists at all. Keying on how a row was CREATED was the mistake; two paths build
      // the same thing, and a rename through the studio erases the marker anyway.
      //
      // `rels` is already restricted to his own followers, so "the master is his too" is exactly
      // the question. Telegram masters are excluded because they read a channel and have no broker
      // account to mirror from.
      //
      // PAUSED RELATIONSHIPS ARE INCLUDED: pressing Stop sets is_active=false and keeps the rows,
      // so filtering to active ones here would blank the panel the moment he stopped mirroring and
      // leave him unable to see, or restart, what he had set up.
      const selfRows = rels.rows.filter((r: any) =>
        r.master_user_id === uid && String(r.source_type ?? '').toLowerCase() !== 'telegram');
      // ⚠ THIS USED TO REPORT ONE MASTER AND WAS WRONG THE MOMENT THERE WERE TWO. It took
      // `selfRows[0]`'s master and listed EVERY follower under it:
      //
      //     masterBrokerAccountId:  s0.master_account_id
      //     mirrorBrokerAccountIds: selfRows.map(r => r.follower_account_id)
      //
      // With A→B and D→E saved, the panel was told "A copies to B and E". E has never copied A.
      // That is a misreport, not merely an under-report, and the panel restored its state from it.
      //
      // HIS RULE, 2026-09-26: *"I have master A copied by slave B and master D copied by slave E...
      // 1 slave can have more than 1 master."* One row per LINK is the only shape that can say
      // that, and the rows already carry both sides.
      const s0 = selfRows[0] ?? null;
      const selfCopy = s0 ? {
        links: selfRows
          .filter((r: any) => r.master_account_id && r.follower_account_id)
          .map((r: any) => ({
            followerId:        r.id,
            masterAccountId:   r.master_account_id,
            followerAccountId: r.follower_account_id,
            isActive:          !!r.is_active,
            lotMode:           r.lot_mode ?? null,
            lotMultiplier:     r.lot_multiplier ?? null,
            fixedLot:          r.fixed_lot ?? null,
            riskPercent:       r.risk_percent ?? null,
          })),
        // The last-used settings, so a NEW link starts from what he chose last rather than from a
        // hardcoded default. Not a property of any one link.
        defaults: {
          lotMode:        s0.lot_mode ?? null,
          lotMultiplier:  s0.lot_multiplier ?? null,
          fixedLot:       s0.fixed_lot ?? null,
          riskPercent:    s0.risk_percent ?? null,
          maxDdPercent:   s0.max_dd_percent ?? null,
          symbolWhitelist: s0.symbol_whitelist ?? [],
          activeSessions:  s0.active_sessions ?? [],
          riskAccepted:   !!s0.risk_accepted,
        },
      } : null;

      return res.json({
        kpis: {
          totalEquity: equity, todayPnl: num(kpiT.rows[0]?.today),
          activeCopies: active.length, masters: new Set(rels.rows.map((r: any) => r.master_id)).size,
          tradesToday: num(histR.rows[0]?.today),
        },
        copies: rels.rows.map((r: any, i: number) => ({
          id: i + 1, followerId: r.id, masterId: r.master_id,
          name: r.strategy_name || 'Copy relationship',
          handle: r.source_type === 'telegram' ? 'Telegram' : (r.source_type || 'cTrader'),
          tag: lotTag(r), pnl: null, status: r.is_active ? 'live' : 'paused',
        })),
        // ONE ROW PER COPIED TRADE, not per action (22 Nov 2026, `lib/copyFeed`).
        feed: copiedTrades.slice(0, 12).map((t, i) => ({
          id: i + 1, side: t.side, symbol: t.symbol, account: t.account, lot: t.lot.toFixed(2),
          entry: t.entry != null ? String(t.entry) : null, close: t.close != null ? String(t.close) : null,
          status: t.status, stopMoves: t.stopMoves,
          ms: t.copyMs != null ? Math.min(99_999, Math.max(0, Math.round(t.copyMs))) : null,
          time: ago(t.updatedAt),
        })),
        // Each action named for what it was — it said "Copied SELL GBPUSD 1.20 lot" for a stop move too.
        activity: activityLines(feedActions, 6).map((a) => ({ text: a.text, time: ago(a.at) })),
        // ONLY ACCOUNTS SWITCHED ON FOR THE COPIER. His instruction, 2026-09-29: "If that button is
        // not enabled the account does not appear in copier." This one list feeds BOTH steps of the
        // setup form - "copy from" and "copy into" - so filtering it once removes a switched-off
        // account from both sides, which is what "does not appear" has to mean.
        //
        // `!== false` rather than `=== true`, so a row written before the column existed (NULL) is
        // still offered. Otherwise every account he owns would vanish from the copier on deploy day
        // and he would have to switch four of them back on to get where he already was.
        ownAccounts: own.rows.filter((r: any) => r.copy_enabled !== false).map((r: any) => ({
          id: r.id, name: r.name, platform: r.platform,
          broker: r.connection_type === 'api' ? 'API-connected' : 'Manual',
          balance: r.balance != null ? `$${num(r.balance).toLocaleString()}` : '—',
          connected: r.connection_type === 'api' && !String(r.login_id || '').startsWith('pending_'),
          loginId: r.login_id, isCtrader: String(r.platform).toLowerCase() === 'ctrader',
        })),
        providers: provR.rows.map((r: any) => ({
          id: r.id, name: r.strategy_name || 'Provider', handle: `@${(r.source_type || 'ctrader')}`,
          verified: false, rating: 0, winRate: 0, monthlyReturn: '—',
          followers: String(r.followers ?? 0),
          risk: ['scalp', 'hft'].includes(r.trading_style) ? 'High' : ['swing', 'position'].includes(r.trading_style) ? 'Low' : 'Medium',
          requireApproval: !!r.require_approval,
        })),
        followStatus: Object.fromEntries(rels.rows.map((r: any) => [r.master_id, {
          followerId: r.id,
          status: (!r.is_active && r.require_approval) ? 'pending' : 'following',
        }])),
        studio: {
          // ONE ENTRY PER ACCOUNT HE OWNS, each carrying its own listing state. `apiConnected` is
          // reported rather than used to hide anything: `register-as-provider` refuses a non-API
          // platform, so the row shows the reason instead of vanishing and inviting "where did it
          // go". `listed` is the ONE field the marketplace joins on (`is_public`).
          accounts: own.rows.map((r: any) => {
            const m = masterFor.get(r.id) ?? null;
            return {
              id: r.id, name: r.name, platform: r.platform, loginId: r.login_id,
              balance: r.balance != null ? `$${num(r.balance).toLocaleString()}` : '—',
              apiConnected: r.connection_type === 'api'
                            && !String(r.login_id || '').startsWith('pending_'),
              masterId:    m?.id ?? null,
              listed:      !!m?.is_public,
              serviceName: m?.strategy_name || r.name || '',
              description: m?.description || '',
            };
          }),
          master: myMaster ? {
            id: myMaster.id, serviceName: myMaster.strategy_name || '', strategyDesc: myMaster.description || '',
            listed: !!myMaster.is_public,
          } : null,
          stats: {
            aum: folsR.rows.reduce((a: number, r: any) => a + num(r.bal), 0),
            activeFollowers: folsR.rows.length, ret30d: '—', avgRating: '—',
          },
          requests: reqsR.rows.map((r: any) => ({
            id: r.id, name: short(r.user_id), handle: `@${String(r.user_id).slice(0, 8)}`,
            allocation: lotTag(r), time: ago(r.created_at),
          })),
          followers: folsR.rows.map((r: any) => ({
            id: r.id, name: short(r.user_id), handle: `@${String(r.user_id).slice(0, 8)}`,
            allocation: lotTag(r), joined: ago(r.created_at),
          })),
        },
        history: {
          // One row per copied TRADE (it listed every stop move as a trade until 22 Nov).
          trades: copiedTrades.map((t, i) => ({
            id: i + 1, date: t.openedAt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
            symbol: t.symbol, side: t.side, lot: t.lot.toFixed(2), source: t.account, pnl: null,
          })),
          stats: {
            winRate: closed ? `${Math.round((100 * won) / closed)}%` : '—',
            profitFactor: '—', maxDrawdown: '—', totalTrades: String(closed),
          },
        },
        mirroring: active.length > 0,
        selfCopy,
      });
    } catch (err: any) { console.error('[copy/overview]', err); return res.status(500).json({ error: "Internal server error" }); }
  });

  /**
   * "Does this broker account belong to you?" — the check the copy endpoints never made.
   *
   * `POST /api/copy/masters` and `POST /api/copy/followers` passed the whole request body to the
   * database and only overwrote `userId`. Neither looked at `brokerAccountId`, and the PUTs let you
   * swap it in afterwards. Nothing downstream re-checks either: the copy engine takes the row at its
   * word, decrypts that account's credentials and trades it (copy_platform/engine.py `_load_masters`).
   *
   * So a logged-in stranger could name SOMEONE ELSE'S account and either publish it as a master —
   * streaming that person's positions to themselves — or point a FOLLOWER row at it, which places
   * copied orders on that person's money. The account id needed for it was being handed out by
   * `GET /api/copy/providers`, which had no login check at all.
   *
   * Returns the account on success, or null after having already sent the response.
   */
  const requireOwnBrokerAccount = async (
    userId: string, brokerAccountId: unknown, res: Response,
  ): Promise<BrokerAccount | null> => {
    const id = typeof brokerAccountId === 'string' ? brokerAccountId.trim() : '';
    if (!id) { res.status(400).json({ error: "brokerAccountId is required" }); return null; }
    const account = await storage.getBrokerAccountById(id);
    // 404 rather than 403 for someone else's account: a "forbidden" would confirm the id exists.
    if (!account || account.userId !== userId) { res.status(404).json({ error: "Not found" }); return null; }
    return account;
  };

  /** Provider marketplace — accounts offered for copying, plus the caller's own.
   *
   *  REQUIRES A LOGIN. It did not, and `getProviderDirectory` had no owner filter, so this returned
   *  every connected account in the system — with its `brokerAccountId` and the owner's user id —
   *  to anyone who asked. See the note on `getProviderDirectory` (storage.ts) for the scope fix.
   *  Only accounts whose owner enabled copying carry a masterId (followable). */
  app.get("/api/copy/providers", async (req, res) => {
    try {
      const user = await verifyToken(req.headers.authorization);
      if (!user) return res.status(401).json({ error: "Unauthorized" });
      return res.json(await storage.getProviderDirectory(user.id));
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  app.get("/api/copy/masters", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      return res.json(await storage.getCopyMasters(auth.id));
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  app.get("/api/copy/masters/:id", async (req, res) => {
    try {
      const user = await verifyToken(req.headers.authorization);
      if (!user) return res.status(401).json({ error: "Unauthorized" });
      const master = await storage.getCopyMasterById(req.params.id);
      if (!master) return res.status(404).json({ error: "Master not found" });
      if (master.userId === user.id) return res.json(master);
      if (!master.isPublic) return res.status(404).json({ error: "Master not found" });
      // A stranger looking at the marketplace gets the SHOP WINDOW, not the record. The full row
      // carries the owner's user id, notification email and notification preferences, and it was
      // being returned in full to anyone, with no login at all.
      const { userId: _u, notifEmail: _e, notifPrefs: _p, brokerAccountId: _b, accountId: _a,
              ...listing } = master as any;
      return res.json(listing);
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  app.post("/api/copy/masters", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      const { userId: _uid, ...rest } = req.body;
      // You may only publish an account you own — see `requireOwnBrokerAccount`.
      //
      // A Telegram master genuinely has no broker account (it reads a channel, it does not connect
      // to a broker), so presence is only required for the rest. Ownership is still enforced on
      // whatever IS supplied — that is the security property, and it does not depend on this
      // exemption. Telegram sources are normally created through /api/copy/telegram-follow.
      const isTelegramSource = String(rest.sourceType ?? '').toLowerCase() === 'telegram';
      if (!(isTelegramSource && rest.brokerAccountId == null)
          && !await requireOwnBrokerAccount(auth.id, rest.brokerAccountId, res)) return;
      // Parse rather than spread: anything not in the schema is DROPPED instead of written.
      const parsed = insertCopyMasterSchema.safeParse({ ...rest, userId: auth.id });
      if (!parsed.success) return res.status(400).json({ error: "Invalid master", details: parsed.error.issues });
      return res.status(201).json(await storage.createCopyMaster(parsed.data));
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  app.put("/api/copy/masters/:id", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      const existing = await storage.getCopyMasterById(req.params.id);
      if (!existing) return res.status(404).json({ error: "Master not found" });
      if (existing.userId !== auth.id) return res.status(403).json({ error: "Forbidden" });
      const { userId: _uid, ...rest } = req.body;
      // Owning the master is NOT enough: an edit can re-point it at another user's account.
      if (rest.brokerAccountId !== undefined
          && !await requireOwnBrokerAccount(auth.id, rest.brokerAccountId, res)) return;
      const parsed = insertCopyMasterSchema.partial().safeParse(rest);
      if (!parsed.success) return res.status(400).json({ error: "Invalid master", details: parsed.error.issues });
      const updated = await storage.updateCopyMaster(req.params.id, parsed.data);
      return res.json(updated);
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  app.delete("/api/copy/masters/:id", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      const existing = await storage.getCopyMasterById(req.params.id);
      if (!existing) return res.status(404).json({ error: "Master not found" });
      if (existing.userId !== auth.id) return res.status(403).json({ error: "Forbidden" });
      return res.json({ success: await storage.deleteCopyMaster(req.params.id) });
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  // ── Telegram source ───────────────────────────────────────────────────────────
  app.get("/api/copy/masters/:masterId/telegram", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      const src = await storage.getTelegramSource(req.params.masterId);
      if (!src) return res.status(404).json({ error: "No Telegram source configured" });
      const { apiHashEnc: _, ...safe } = src as any;
      return res.json(safe);
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  app.put("/api/copy/masters/:masterId/telegram", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      const { apiHashEnc: _, ...safe } = await storage.upsertTelegramSource({ ...req.body, masterId: req.params.masterId }) as any;
      return res.json(safe);
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  // ── Subscribe to a public signal provider ────────────────────────────────────
  // POST body: { accountId, lotMode?, lotMultiplier?, fixedLot?, riskPercent? }
  app.post("/api/copy/masters/:masterId/subscribe", async (req: Request, res: Response) => {
    try {
      const user = await verifyToken(req.headers.authorization);
      if (!user) return res.status(401).json({ error: "Unauthorized" });

      const { masterId } = req.params;
      const { accountId, brokerAccountId, lotMode, lotMultiplier, fixedLot, riskPercent } = req.body;

      if (!accountId && !brokerAccountId) return res.status(400).json({ error: "accountId or brokerAccountId is required" });

      // Verify master exists and is publicly visible
      const masterRow = await pool.query<{
        id: string; is_public: boolean; is_active: boolean; require_approval: boolean; strategy_name: string | null;
      }>(`SELECT id, is_public, is_active, require_approval, strategy_name FROM copy_masters WHERE id = $1`, [masterId]);

      if (!masterRow.rows.length) return res.status(404).json({ error: "Master not found" });
      const master = masterRow.rows[0];
      // Both flags required — disabling copy sets is_active=false, which must block new subscribers
      // holding a stale masterId (the directory already hides such masters).
      if (!master.is_public || !master.is_active) return res.status(403).json({ error: "This provider isn't available for copying" });

      // Prevent duplicate subscriptions (match on whichever account ref was supplied —
      // brokerAccountId for OAuth/API accounts, accountId for legacy copy_accounts).
      const dupCol = brokerAccountId ? "broker_account_id" : "account_id";
      // A DROPPED SUBSCRIPTION DOES NOT COUNT AS A DUPLICATE. Without `dropped_at IS NULL` the 409
      // below would fire on a relationship he had already dropped, and following that provider with
      // that account again would be refused for ever with "Already subscribed".
      const existing = await pool.query(
        `SELECT id FROM copy_followers
          WHERE master_id = $1 AND user_id = $2 AND ${dupCol} = $3 AND dropped_at IS NULL`,
        [masterId, user.id, brokerAccountId || accountId],
      );
      if (existing.rows.length) return res.status(409).json({ error: "Already subscribed with this account" });

      // The engine only mirrors a follower with risk_accepted=true; honour the caller's
      // explicit acceptance instead of hardcoding false (which silently never copies).
      const riskAccepted = req.body?.riskAccepted === true;
      const follower = await storage.createCopyFollower({
        userId:           user.id,
        accountId:        brokerAccountId ? undefined : accountId,
        brokerAccountId:  brokerAccountId || undefined,
        masterId,
        lotMode:       lotMode       || "mult",
        lotMultiplier: lotMultiplier || "1.0",
        fixedLot:      fixedLot      || null,
        riskPercent:   riskPercent   || "1.0",
        isActive:      !master.require_approval,  // auto-activate unless approval required
        riskAccepted,
      } as any);

      return res.status(201).json({
        follower,
        requiresApproval: master.require_approval,
        message: master.require_approval
          ? "Subscription submitted — awaiting provider approval"
          : riskAccepted
            ? "Subscribed — trades will start copying within 60 seconds"
            : "Subscribed — accept the risk disclosure to start copying",
      });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── Followers ─────────────────────────────────────────────────────────────────
  app.get("/api/copy/followers", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      const { masterId } = req.query as { masterId?: string };
      return res.json(await storage.getCopyFollowers(auth.id, masterId));
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  app.get("/api/copy/followers/:id", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      const follower = await storage.getCopyFollowerById(req.params.id);
      if (!follower) return res.status(404).json({ error: "Follower not found" });
      if (follower.userId !== auth.id) return res.status(403).json({ error: "Forbidden" });
      return res.json(follower);
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  app.post("/api/copy/followers", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      const { userId: _uid, ...rest } = req.body;
      // The account copied ONTO. Unchecked, this placed real orders on a stranger's account.
      if (!await requireOwnBrokerAccount(auth.id, rest.brokerAccountId, res)) return;
      const parsed = insertCopyFollowerSchema.safeParse({ ...rest, userId: auth.id });
      if (!parsed.success) return res.status(400).json({ error: "Invalid follower", details: parsed.error.issues });
      return res.status(201).json(await storage.createCopyFollower(parsed.data));
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  app.put("/api/copy/followers/:id", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      const existing = await storage.getCopyFollowerById(req.params.id);
      if (!existing) return res.status(404).json({ error: "Follower not found" });
      if (existing.userId !== auth.id) return res.status(403).json({ error: "Forbidden" });
      const { userId: _uid, ...rest } = req.body;
      // Same trap as the master PUT: an edit can re-point the copy target at another user's account.
      if (rest.brokerAccountId !== undefined
          && !await requireOwnBrokerAccount(auth.id, rest.brokerAccountId, res)) return;
      const parsed = insertCopyFollowerSchema.partial().safeParse(rest);
      if (!parsed.success) return res.status(400).json({ error: "Invalid follower", details: parsed.error.issues });
      return res.json(await storage.updateCopyFollower(req.params.id, parsed.data));
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  /**
   * DROP - retire the relationship. This is the copier's "Drop" button.
   *
   * IT USED TO DELETE THE ROW AND THAT IS WHY IT FAILED. His report: *"Why is this account not
   * dropping?"* Production answered `violates foreign key constraint
   * copy_execution_logs_follower_id_fkey`. Two tables point at this row -
   * `copy_trades_follower.follower_id` and `copy_execution_logs.follower_id` - and neither clears
   * itself, so the database refuses to delete it. Drop therefore only ever worked on a relationship
   * that had never copied a trade and never logged anything, which is one that was never used.
   *
   * NOW IT MARKS THE ROW RETIRED. `droppedAt` takes it out of every list (see /api/copy/overview) and
   * `isActive: false` is what actually stops the copying - the engine only mirrors for
   * `is_active = true` (`copy_platform/dispatcher.py`). The trades it copied and the audit trail stay,
   * which is the point: they are what the history tab and the win-rate figure are computed from, so
   * deleting them would have rewritten his past numbers because he tidied a list.
   *
   * STILL A DELETE FROM THE CLIENT'S POINT OF VIEW - same method, same URL, and its message ("dropped
   * - it no longer copies from its master") is still true, so nothing on the page had to change.
   *
   * BRINGING IT BACK: pick the same pair in the setup form and press Start. That path clears the mark
   * (see /api/copy/self-copy), which it MUST - a row set live again while still marked would copy
   * trades with nothing on screen saying so, and silent copying is worse than a visible error.
   */
  app.delete("/api/copy/followers/:id", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      const existing = await storage.getCopyFollowerById(req.params.id);
      if (!existing) return res.status(404).json({ error: "Follower not found" });
      if (existing.userId !== auth.id) return res.status(403).json({ error: "Forbidden" });
      await storage.updateCopyFollower(req.params.id, { isActive: false, droppedAt: new Date() } as any);
      // Tell the engine now instead of letting it find out on its 60s poll, the same as every other
      // path that changes what it should be copying.
      await pool.query("SELECT pg_notify('copy_change', 'follower-dropped')").catch(() => {});
      return res.json({ success: true, dropped: true });
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  // ── Deploy — persists full wizard config and queues the bridge start ──────────
  app.post("/api/copy/deploy", async (req, res) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      const userId = auth.id;
      const { role, accountConfig, masterConfig, followerConfig, telegramConfig } = req.body;
      if (!role) return res.status(400).json({ error: "role is required" });

      // API/OAuth platforms (cTrader, etc.) connect on the Accounts page and are wired
      // via register-as-provider / register-as-follower / self-copy — never this legacy
      // copy_accounts path, which stores a typed password the engine can't trade with.
      if (API_PLATFORMS.has(String(accountConfig?.platform || "").toLowerCase())) {
        return res.status(400).json({ error: "Connect this platform on the Accounts page, then enable copying — the credential form doesn't work for API/OAuth platforms." });
      }

      // 1. Save broker account
      const ac = accountConfig || {};
      const account = await storage.createCopyAccount({
        nickname:     ac.nickname || ac.loginId || "My Account",
        platform:     ac.platform || "MT5",
        brokerServer: ac.brokerServer,
        loginId:      ac.loginId || "unknown",
        passwordEnc:  ac.password ? safeEncrypt(ac.password) : "",
        role:         role === "provider" ? "master" : "follower",
        symbolPrefix: ac.symbolPrefix,
        symbolSuffix: ac.symbolSuffix,
        userId,
        isActive:     true,
      });

      let masterRecord: any = null;
      let followerRecord: any = null;

      // 2. Master record for provider / self / telegram roles
      if (["provider", "self", "telegram"].includes(role)) {
        masterRecord = await storage.createCopyMaster({
          userId,
          accountId:       account.id,
          sourceType:      role === "telegram" ? "telegram" : "mt5",
          strategyName:    masterConfig?.strategyName,
          description:     masterConfig?.description,
          tradingStyle:    masterConfig?.tradingStyle,
          primaryMarket:   masterConfig?.primaryMarket,
          // PRIVATE UNLESS ASKED FOR (2026-09-29). This read `?? true`, so a caller that simply
          // did not mention the field published the account to every other user.
          isPublic:        masterConfig?.isPublic === true,
          requireApproval: masterConfig?.requireApproval ?? false,
          showOpenTrades:  masterConfig?.showOpenTrades ?? true,
          isActive:        true,
        });
        if (role === "telegram" && telegramConfig) {
          // Remap apiHash → apiHashEnc (schema field name) and encrypt it.
          // The wizard sends { apiHash, apiId, phoneNumber, channelName, ... }
          // The schema expects { apiHashEnc, apiId, phoneNumber, channelName, ... }
          const { apiHash, ...tgRest } = telegramConfig;
          await storage.upsertTelegramSource({
            ...tgRest,
            masterId:   masterRecord.id,
            apiHashEnc: apiHash ? safeEncrypt(apiHash) : undefined,
          });
        }
      }

      // 3. Follower record for follower / self roles
      if (["follower", "self"].includes(role)) {
        const fc = followerConfig || {};
        followerRecord = await storage.createCopyFollower({
          userId,
          accountId:       account.id,
          masterId:        fc.masterId || masterRecord?.id,
          lotMode:         fc.lotMode || "mult",
          lotMultiplier:   fc.lotMultiplier || "1.0",
          fixedLot:        fc.fixedLot,
          riskPercent:     fc.riskPercent || "1.0",
          direction:       fc.direction || "same",
          symbolWhitelist: fc.symbolWhitelist,
          symbolBlacklist: fc.symbolBlacklist,
          maxOpenTrades:   fc.maxOpenTrades || 10,
          tradeDelaySec:   fc.tradeDelaySec || 0,
          pauseInactive:   fc.pauseInactive ?? true,
          pauseOnDD:       fc.pauseOnDD ?? true,
          maxDdPercent:    fc.maxDdPercent,
          maxDailyLoss:    fc.maxDailyLoss,
          isActive:        true,
          riskAccepted:    fc.riskAccepted ?? false,
          deployedAt:      new Date(),
        });
      }

      return res.status(201).json({
        success:  true,
        role,
        account:  { id: account.id },
        master:   masterRecord   ? { id: masterRecord.id }   : null,
        follower: followerRecord ? { id: followerRecord.id } : null,
        message:  "Configuration saved. Start the Python bridge service to begin copying.",
      });
    } catch (err: any) {
      console.error("[CopyTrade] Deploy error:", err.message);
      return res.status(500).json({ error: err.message });
    }
  });

  // ── Trade history & execution logs ────────────────────────────────────────────
  app.get("/api/copy/trades/master/:masterId", async (req, res) => {
    try {
      const user = await verifyToken(req.headers.authorization);
      if (!user) return res.status(401).json({ error: "Unauthorized" });
      // A provider's track record is public ONLY if the provider published it. This took the id
      // straight from the URL with no login and no check, so a private or self-copy master's
      // whole trade history was readable by anyone who had its id.
      const master = await storage.getCopyMasterById(req.params.masterId);
      if (!master) return res.status(404).json({ error: "Master not found" });
      if (!master.isPublic && master.userId !== user.id) return res.status(404).json({ error: "Not found" });
      return res.json(await storage.getCopyMasterTrades(req.params.masterId, parseInt(req.query.limit as string) || 100));
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  app.get("/api/copy/trades/follower/:followerId", async (req, res) => {
    try {
      const user = await verifyToken(req.headers.authorization);
      if (!user) return res.status(401).json({ error: "Unauthorized" });
      // YOUR copied trades are yours. Unauthenticated, this served any user's trade history to
      // anyone holding a follower id — and follower ids are handed out by the copy UI.
      const follower = await storage.getCopyFollowerById(req.params.followerId);
      if (!follower || follower.userId !== user.id) return res.status(404).json({ error: "Not found" });
      return res.json(await storage.getCopyFollowerTrades(req.params.followerId, parseInt(req.query.limit as string) || 100));
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  app.get("/api/copy/logs/:followerId", async (req, res) => {
    try {
      const user = await verifyToken(req.headers.authorization);
      if (!user) return res.status(401).json({ error: "Unauthorized" });
      // Execution logs carry broker error messages and refusal reasons for that account — the
      // most revealing rows in the copy tables, and they were readable without logging in.
      const follower = await storage.getCopyFollowerById(req.params.followerId);
      if (!follower || follower.userId !== user.id) return res.status(404).json({ error: "Not found" });
      return res.json(await storage.getCopyExecutionLogs(req.params.followerId, parseInt(req.query.limit as string) || 200));
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  // ── Telegram journal: executed Telegram trades with manual outcome ────────────
  app.get("/api/copy/telegram-journal", async (req: Request, res: Response) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      const limit = Math.min(parseInt(req.query.limit as string) || 200, 500);
      const { rows } = await pool.query(
        `SELECT ctf.id, ctf.follower_id, ctf.master_trade_id, ctf.external_id,
                ctf.symbol, ctf.action, ctf.event_type, ctf.volume,
                ctf.entry_price, ctf.stop_loss, ctf.take_profit, ctf.closed_price,
                ctf.status, ctf.error_message, ctf.executed_at, ctf.created_at,
                ctf.manual_outcome, ctm.source, ctm.raw_payload, cf.user_id
         FROM copy_trades_follower ctf
         JOIN copy_trades_master   ctm ON ctm.id = ctf.master_trade_id
         JOIN copy_followers       cf  ON cf.id  = ctf.follower_id
         WHERE ctm.source = 'telegram'
           AND ctf.status = 'executed'
           AND cf.user_id = $1
         ORDER BY ctf.created_at DESC
         LIMIT $2`,
        [auth.id, limit],
      );
      return res.json(rows);
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  // Mark a telegram trade as win / loss / clear
  app.patch("/api/copy/telegram-journal/:id/outcome", async (req: Request, res: Response) => {
    try {
      const user = await verifyToken(req.headers.authorization);
      if (!user) return res.status(401).json({ error: 'Unauthorized' });
      const { id } = req.params;
      const { outcome } = req.body as { outcome: 'win' | 'loss' | null };
      if (outcome !== 'win' && outcome !== 'loss' && outcome !== null) {
        return res.status(400).json({ error: 'outcome must be win, loss, or null' });
      }
      // AN UNAUTHENTICATED WRITE, until now. No login, no ownership test — anyone could mark any
      // user's copied trade a win or a loss, which is the number their own performance is judged on.
      // The ownership test rides in the UPDATE's WHERE clause rather than a separate SELECT, so
      // there is no gap between checking and writing.
      const { rowCount } = await pool.query(
        `UPDATE copy_trades_follower ctf
            SET manual_outcome = $1
           FROM copy_followers cf
          WHERE ctf.id = $2 AND ctf.follower_id = cf.id AND cf.user_id = $3`,
        [outcome, id, user.id]
      );
      if (!rowCount) return res.status(404).json({ error: 'Not found' });
      return res.json({ ok: true, id, outcome });
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  // Telegram win-rate stats for a user
  app.get("/api/copy/telegram-journal/stats", async (req: Request, res: Response) => {
    try {
      const auth = await requireAuth(req, res);
      if (!auth) return res.status(401).json({ error: "Unauthorized" });
      const { rows } = await pool.query(
        `SELECT
           COUNT(*)                                              AS total,
           COUNT(*) FILTER (WHERE ctf.manual_outcome = 'win')   AS wins,
           COUNT(*) FILTER (WHERE ctf.manual_outcome = 'loss')  AS losses,
           COUNT(*) FILTER (WHERE ctf.manual_outcome IS NULL)   AS unmarked
         FROM copy_trades_follower ctf
         JOIN copy_trades_master   ctm ON ctm.id = ctf.master_trade_id
         JOIN copy_followers       cf  ON cf.id  = ctf.follower_id
         WHERE ctm.source = 'telegram'
           AND ctf.status = 'executed'
           AND cf.user_id = $1`,
        [auth.id],
      );
      const r = rows[0];
      const marked = Number(r.wins) + Number(r.losses);
      return res.json({
        total:    Number(r.total),
        wins:     Number(r.wins),
        losses:   Number(r.losses),
        unmarked: Number(r.unmarked),
        winRate:  marked > 0 ? +((Number(r.wins) / marked) * 100).toFixed(1) : null,
      });
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  // ── Admin: aggregated copy-trading overview ──────────────────────────────────
  app.get("/api/admin/copy/all-trades", requireAdmin, async (_req: Request, res: Response) => {
    try {
      const { rows } = await pool.query(`
        SELECT
          ctf.id,
          ctf.symbol,
          ctf.action,
          ctf.event_type,
          ctf.volume,
          ctf.entry_price,
          ctf.stop_loss,
          ctf.take_profit,
          ctf.closed_price,
          ctf.status,
          ctf.error_message,
          ctf.executed_at,
          ctf.created_at,
          ctf.manual_outcome,
          ctm.source,
          cf.user_id  AS follower_user_id,
          cm.user_id  AS master_user_id,
          cm.strategy_name,
          cm.source_type,
          CASE WHEN cf.user_id = cm.user_id THEN true ELSE false END AS is_self_copy
        FROM copy_trades_follower ctf
        JOIN copy_trades_master  ctm ON ctm.id  = ctf.master_trade_id
        JOIN copy_followers      cf  ON cf.id   = ctf.follower_id
        JOIN copy_masters        cm  ON cm.id   = cf.master_id
        WHERE ctf.status = 'executed'
        ORDER BY ctf.created_at DESC
        LIMIT 500
      `);
      return res.json(rows);
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  /** EVERY COPY DECISION, WITH ITS REASON — the Activity tab on Sync Performance.
   *
   *  His ask, 2026-09-20: *"a tab that records all the log activities of every slave account — when
   *  trade was copied, trade was not copied and with the reason it wasnt copied, so that when we
   *  want to fix something we know exactly where the problem is."*
   *
   *  NOTHING NEW IS RECORDED FOR THIS. The engine already writes every decision to
   *  `copy_execution_logs` through one helper (`copy_platform/dispatcher.py:_log`), successes
   *  included — that is how the 19-day silent no-copy was diagnosed. This is the window onto it.
   *
   *  The joins are what make a row readable on its own: WHICH slave account (not a uuid), which
   *  provider, and which trade it was about. All LEFT joins — a log line must still show when the
   *  trade row it refers to has been cleaned up, because the lines with no trade are often the
   *  interesting ones.
   */
  // THE DELAY OF EVERY COPY (21 Nov 2026, docs/copy-realtime-plan.md step 9): the broker's own time on the follower's
  // confirming event minus its time on the master's event, stored per copy job by the copy engine (copy_jobs.delay_ms).
  // Today's median and worst, and the last 20 copies. Read-only; admin only.
  app.get("/api/admin/copy/delay", requireAdmin, async (_req: Request, res: Response) => {
    try {
      const today = await pool.query(`
        SELECT COUNT(*)::int AS copies,
               (PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY delay_ms))::int AS median_ms,
               MAX(delay_ms)::int AS worst_ms
          FROM copy_jobs
         WHERE delay_ms IS NOT NULL AND created_at >= date_trunc('day', NOW())`);
      const recent = await pool.query(`
        SELECT j.created_at, j.event_type, j.delay_ms, ba.name AS account, ba.login_id
          FROM copy_jobs j
          LEFT JOIN copy_followers  f  ON f.id  = j.follower_id
          LEFT JOIN broker_accounts ba ON ba.id = f.broker_account_id
         WHERE j.delay_ms IS NOT NULL
         ORDER BY j.created_at DESC
         LIMIT 20`);
      res.json({ today: today.rows[0] ?? { copies: 0, median_ms: null, worst_ms: null }, recent: recent.rows });
    } catch (err: any) {
      // A missing table (engine not yet started on this database) is an empty answer, not a failure.
      if (String(err?.code) === "42P01") return res.json({ today: { copies: 0, median_ms: null, worst_ms: null }, recent: [] });
      res.status(500).json({ error: "Could not read the copy delays" });
    }
  });

  app.get("/api/admin/copy/activity", requireAdmin, async (req: Request, res: Response) => {
    try {
      const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? "200"), 10) || 200, 1), 500);
      const follower = String(req.query.follower ?? "").trim();
      const event = String(req.query.event ?? "").trim();
      const where: string[] = [];
      const args: any[] = [];
      if (follower) { args.push(follower); where.push(`l.follower_id = $${args.length}`); }
      if (event)    { args.push(event.toUpperCase()); where.push(`UPPER(l.event) = $${args.length}`); }
      args.push(limit);
      const { rows } = await pool.query(`
        SELECT
          l.id, l.created_at, l.level, l.event, l.message,
          l.follower_id, l.trade_id,
          ba.name        AS slave_account,
          ba.login_id    AS slave_login,
          ba.platform    AS slave_platform,
          f.lot_mode, f.is_active AS follower_active,
          m.strategy_name, m.source_type,
          t.symbol, t.action, t.event_type, t.volume, t.entry_price, t.stop_loss
        FROM copy_execution_logs l
        LEFT JOIN copy_followers   f  ON f.id  = l.follower_id
        LEFT JOIN broker_accounts  ba ON ba.id = f.broker_account_id
        LEFT JOIN copy_masters     m  ON m.id  = f.master_id
        LEFT JOIN copy_trades_master t ON t.id = l.trade_id
        ${where.length ? "WHERE " + where.join(" AND ") : ""}
        ORDER BY l.created_at DESC
        LIMIT $${args.length}
      `, args);
      return res.json(rows);
    } catch (err: any) { console.error("[copy-activity]", err); return res.status(500).json({ error: "Internal server error" }); }
  });

  // ══════════════════════════════════════════════════════════════════════════════════════════════
  // ── TEMPORARY MAINTENANCE — REMOVE AFTER USE. Added 2026-09-27; tracked in docs/OPEN.md. ────
  //
  // WHY IT EXISTS. Until 2026-09-27 a position closed in several take-profits was journalled as
  // SEVERAL trades, one per piece, each carrying only its own slice of the size. That is fixed, but
  // the rows already written cannot heal themselves: a journal row is keyed on its closing deal and
  // the corrected single row would be keyed on the LAST piece — the very key one of the wrong rows
  // already holds — so the sync sees it, says "already had", and skips for ever
  // (`brokerSyncService.ts:135`).
  //
  // DELIBERATELY DUMB. It deletes ONLY the broker ids it is handed, on ONE account. No scanning, no
  // heuristics, no "find everything that looks wrong" — automatic deletion of trade records is not
  // something to build on a hunch. He named the ids; this removes exactly those.
  //
  // A HAND EDIT IS NEVER DELETED. `repair.EDIT_LOCK_KEY` marks fields he has corrected himself, and
  // the rule in that file is that a hand edit beats the broker FOR EVER. A row carrying one is
  // skipped and reported, not removed.
  app.post("/api/admin/journal/forget-trades", requireAdmin, async (req: Request, res: Response) => {
    const { brokerAccountId, externalIds } = req.body as { brokerAccountId?: string; externalIds?: string[] };
    if (!brokerAccountId || !Array.isArray(externalIds) || externalIds.length === 0) {
      return res.status(400).json({ error: "brokerAccountId and a non-empty externalIds[] are required" });
    }
    const removed: any[] = [], kept: any[] = [], missing: string[] = [];
    for (const ext of externalIds.map(String)) {
      const row: any = await storage.getSyncedTradeByExternal(brokerAccountId, ext);
      if (!row) { missing.push(ext); continue; }
      let entry: any = null;
      if (row.journalEntryId) {
        try { entry = await storage.getJournalEntryById(row.journalEntryId); } catch { entry = null; }
      }
      const edited = entry?.manualFields?.[EDIT_LOCK_KEY];
      if (Array.isArray(edited) && edited.length > 0) {
        kept.push({ externalId: ext, reason: `hand-edited (${edited.join(', ')}) — left alone` });
        continue;
      }
      if (row.journalEntryId) { try { await storage.deleteJournalEntry(row.journalEntryId); } catch { /* already gone */ } }
      await storage.deleteSyncedTrade(row.id);
      console.log(`[maintenance] forgot synced trade ${ext} (${row.symbol}) on ${brokerAccountId} — `
                  + `journal entry ${row.journalEntryId ?? 'none'}; the next sweep will re-record the position`);
      removed.push({ externalId: ext, symbol: row.symbol, journalEntryId: row.journalEntryId ?? null });
    }
    res.json({ removed, kept, missing,
               note: "the next broker sweep re-records these positions from the broker's own deals" });
  });

  // TEMPORARY DIAGNOSTIC — REMOVE BEFORE LAUNCH. Added 2026-09-20; tracked in docs/OPEN.md.
  //
  // WHY IT EXISTS. He reported the slave account copying none of his trades, and from outside the
  // container that could not be diagnosed at all: DATABASE_URL resolves only inside Docker, and the
  // only admin view of copy trades (`/all-trades` above) returns SUCCESSFUL copies, so "the engine
  // never saw the trade", "it saw it and had nobody to send it to" and "it tried and the broker
  // refused" all look identical — an empty list. This reads the engine's own tables so the three can
  // be told apart.
  //
  // HE ASKED FOR A BACK DOOR; THIS IS THE ADMIN KEY INSTEAD. `requireAdmin` already accepts the
  // `x-admin-secret` header, which is what every diagnostic read already uses, so nothing is harder —
  // but an unauthenticated route on a public site would hand anyone who found it his broker account
  // numbers and his trade history. Shutting it at launch: set COPY_DIAG_ENABLED=false (it 404s), or
  // delete this block, which is why it is fenced by these two banners.
  //
  // NOTHING SECRET IS RETURNED: no `password_enc`, no token, nothing decrypted. The account NUMBER
  // comes from `broker_accounts.login_id`, which is the number he sees in cTrader.
  app.get("/api/admin/copy/diagnostics", requireAdmin, async (_req: Request, res: Response) => {
    if (process.env.COPY_DIAG_ENABLED === "false") return res.status(404).json({ error: "Not found" });
    try {
      const [beat, masters, followers, mTrades, fTrades, logs, accts] = await Promise.all([
        pool.query(`SELECT beat_at, masters, providers FROM copy_engine_heartbeat WHERE id = 1`),
        // `is_public` IS THE ONE FIELD THAT ANSWERS "can anyone else see this account". His question,
        // 2026-09-29: *"can anyone see these accounts and copy them if they sign in to their own
        // accounts not mine?"* The provider directory joins on `is_public = true AND is_active =
        // true` (storage.getProviderDirectory), so without it here the question cannot be answered
        // from this endpoint at all — which is exactly where it was asked.
        pool.query(`SELECT m.id, m.source_type, m.strategy_name, m.is_active, m.is_public, m.user_id,
                           m.broker_account_id,
                           b.platform, b.name AS account_name, b.login_id AS ctrader_account,
                           b.account_type, b.is_active AS account_active,
                           b.balance, b.currency, b.last_sync_at, b.sync_status,
                           (b.password_enc IS NOT NULL) AS has_credentials
                      FROM copy_masters m
                 LEFT JOIN broker_accounts b ON b.id = m.broker_account_id
                  ORDER BY m.created_at DESC`),
        pool.query(`SELECT f.id, f.master_id, f.user_id, f.is_active, f.risk_accepted,
                           f.lot_mode, f.lot_multiplier, f.fixed_lot, f.risk_percent, f.direction,
                           f.max_open_trades, f.trade_delay_sec, f.symbol_whitelist,
                           f.symbol_blacklist, f.pause_on_dd, f.max_dd_percent, f.max_daily_loss,
                           f.deployed_at, f.broker_account_id,
                           -- dropped_at DECIDES WHETHER THIS LINK EXISTS AT ALL, and it was
                           -- missing from this list. Reading the response, an absent field looks
                           -- exactly like a null one, so a retired follower read as a live one
                           -- and I reported it as such. A diagnostic that omits the field the
                           -- state turns on is worse than no diagnostic.
                           -- NO BACKTICKS IN HERE: this SQL sits inside a JS template literal, so
                           -- one backtick ends the string and the file stops compiling. It did.
                           f.dropped_at,
                           b.platform, b.name AS account_name, b.login_id AS ctrader_account,
                           b.account_type, b.is_active AS account_active,
                           b.balance, b.currency, b.last_sync_at, b.sync_status,
                           (b.password_enc IS NOT NULL) AS has_credentials
                      FROM copy_followers f
                 LEFT JOIN broker_accounts b ON b.id = f.broker_account_id
                  ORDER BY f.created_at DESC`),
        // stop_loss and take_profit decide the risk-% sizing (dispatcher.py: sl_pips needs BOTH the
        // entry and the stop), so they are the fields that say WHY a copy was skipped.
        pool.query(`SELECT id, master_id, external_id, source, symbol, action, event_type, volume,
                           entry_price, stop_loss, take_profit, closed_price, status, created_at
                      FROM copy_trades_master ORDER BY created_at DESC LIMIT 30`),
        pool.query(`SELECT id, master_trade_id, follower_id, external_id, symbol, action, event_type,
                           volume, entry_price, closed_price, status, error_message, retry_count,
                           executed_at, created_at
                      FROM copy_trades_follower ORDER BY created_at DESC LIMIT 30`),
        pool.query(`SELECT id, follower_id, trade_id, level, event, message, created_at
                      FROM copy_execution_logs ORDER BY created_at DESC LIMIT 50`),
        // EVERY account and whether the copier offers it, so "why is this account not in the copier"
        // is one read instead of a guess. The two queries above only reach accounts that are already
        // a master or a follower, which are exactly the ones the question is never about.
        pool.query(`SELECT id, name, platform, connection_type, copy_enabled
                      FROM broker_accounts ORDER BY created_at DESC LIMIT 50`),
      ]);
      const at = beat.rows[0]?.beat_at ? new Date(beat.rows[0].beat_at) : null;
      return res.json({
        note: "TEMPORARY diagnostic — remove before launch (docs/OPEN.md)",
        engine: {
          lastHeartbeat: at,
          heartbeatAgeSec: at ? Math.round((Date.now() - at.getTime()) / 1000) : null,
          alive: at ? Date.now() - at.getTime() < 180_000 : false,
          mastersLoaded: beat.rows[0]?.masters ?? null,
          providersRunning: beat.rows[0]?.providers ?? null,
          copyEngineEnabled: process.env.COPY_ENGINE_ENABLED !== "false",
          encryptionKeySet: !!process.env.COPY_ENCRYPTION_KEY,
          ctraderConfigured: !!process.env.CTRADER_CLIENT_ID && !!process.env.CTRADER_CLIENT_SECRET,
        },
        counts: {
          masterTradesTotal: (await pool.query(`SELECT COUNT(*)::int AS n FROM copy_trades_master`)).rows[0].n,
          followerTradesTotal: (await pool.query(`SELECT COUNT(*)::int AS n FROM copy_trades_follower`)).rows[0].n,
          executionLogTotal: (await pool.query(`SELECT COUNT(*)::int AS n FROM copy_execution_logs`)).rows[0].n,
        },
        masters: masters.rows,
        followers: followers.rows,
        masterTrades: mTrades.rows,
        followerTrades: fTrades.rows,
        executionLog: logs.rows,
        brokerAccounts: accts.rows,
      });
    } catch (err: any) {
      console.error("[copy-diagnostics]", err);
      return res.status(500).json({ error: err.message });
    }
  });
  // ══ END TEMPORARY DIAGNOSTIC ══════════════════════════════════════════════════════════════════

  app.get("/api/admin/copy/overview", requireAdmin, async (_req: Request, res: Response) => {
    try {
      const [mastersRes, followersRes, tgStatsRes, selfCopyRes] = await Promise.all([
        pool.query(`
          SELECT
            m.id, m.strategy_name, m.source_type, m.trading_style, m.primary_market,
            m.is_active, m.created_at, m.user_id,
            COUNT(DISTINCT f.id) FILTER (WHERE f.is_active = true)::int  AS follower_count,
            COUNT(t.id) FILTER (WHERE t.event_type = 'close')::int       AS total_trades,
            COUNT(t.id) FILTER (
              WHERE t.event_type = 'close'
                AND t.closed_price IS NOT NULL AND t.entry_price IS NOT NULL
                AND ((t.action='BUY' AND t.closed_price::numeric>t.entry_price::numeric)
                  OR (t.action='SELL' AND t.closed_price::numeric<t.entry_price::numeric))
            )::int AS win_count,
            GREATEST(1,FLOOR(EXTRACT(EPOCH FROM (NOW()-m.created_at))/2592000))::int AS months_active
          FROM copy_masters m
          LEFT JOIN copy_followers f ON f.master_id = m.id
          LEFT JOIN copy_trades_master t ON t.master_id = m.id
          GROUP BY m.id ORDER BY m.created_at DESC
        `),
        pool.query(`
          SELECT
            cf.id, cf.user_id, cf.master_id, cf.lot_mode, cf.lot_multiplier,
            cf.risk_percent, cf.direction, cf.max_open_trades, cf.pause_on_dd,
            cf.is_active, cf.deployed_at, cf.created_at,
            cm.strategy_name, cm.source_type,
            CASE WHEN cf.user_id = cm.user_id THEN true ELSE false END AS is_self_copy
          FROM copy_followers cf
          JOIN copy_masters cm ON cm.id = cf.master_id
          ORDER BY cf.created_at DESC
        `),
        pool.query(`
          SELECT
            COUNT(*)                                              AS total,
            COUNT(*) FILTER (WHERE ctf.manual_outcome='win')     AS wins,
            COUNT(*) FILTER (WHERE ctf.manual_outcome='loss')    AS losses,
            COUNT(*) FILTER (WHERE ctf.manual_outcome IS NULL)   AS unmarked
          FROM copy_trades_follower ctf
          JOIN copy_trades_master ctm ON ctm.id = ctf.master_trade_id
          WHERE ctm.source = 'telegram' AND ctf.status = 'executed'
        `),
        pool.query(`
          SELECT COUNT(*)::int AS self_copy_count
          FROM copy_followers cf
          JOIN copy_masters cm ON cm.id = cf.master_id
          WHERE cf.user_id = cm.user_id AND cf.is_active = true
        `),
      ]);

      const tg = tgStatsRes.rows[0];
      const tgMarked = Number(tg.wins) + Number(tg.losses);

      return res.json({
        masters:        mastersRes.rows,
        followers:      followersRes.rows,
        selfCopyCount:  selfCopyRes.rows[0]?.self_copy_count ?? 0,
        telegramStats: {
          total:    Number(tg.total),
          wins:     Number(tg.wins),
          losses:   Number(tg.losses),
          unmarked: Number(tg.unmarked),
          winRate:  tgMarked > 0 ? +((Number(tg.wins) / tgMarked) * 100).toFixed(1) : null,
        },
      });
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  // ── Broker Account Sync ───────────────────────────────────────────────────────
  // All routes require a valid Supabase JWT (Authorization: Bearer <token>).
  // Data is strictly isolated per userId extracted from the JWT.

  /** List the calling user's broker accounts (passwords stripped). */
  app.get("/api/broker-accounts", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });

    try {
      const accounts = await storage.getBrokerAccounts(user.id);
      // `copyEnabled` IS NOW THE ACCOUNT'S OWN COLUMN, not a guess from its master row.
      //
      // It used to be derived: true when the account had an active copy_masters row. That made the
      // icon report a SIDE EFFECT of the switch rather than the switch, and it could not express
      // "use this account in the copier as a MIRROR only" at all - being offered required being
      // registered as a master, which also lists it publicly as followable.
      //
      // Reading a stored column also means the icon survives a reload without a second query that
      // could fail and silently blank every account's state.
      // Never return encrypted password to client
      const safe = accounts.map(({ passwordEnc: _, ...a }) => ({ ...a, copyEnabled: a.copyEnabled !== false }));
      return res.json(safe);
    } catch (e: any) {
      console.error("[broker-accounts] fetch failed:", e);
      return res.status(500).json({ error: "Failed to load accounts" });
    }
  });

  /** Add a broker account. Encrypts password before storing. */
  app.post("/api/broker-accounts", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });

    const { name, loginId, password, server, platform, accountType, connectionType, currency } = req.body as {
      name: string; loginId: string; password?: string; server?: string;
      platform: string; accountType?: string; connectionType?: string; currency?: string;
    };

    if (!name || !loginId || !platform) {
      return res.status(400).json({ error: "name, loginId, and platform are required" });
    }

    // THE ACCOUNT LIMIT, ON THE SERVER (22 Nov 2026, sync plan step 8). The page showed "N/20" and nothing
    // enforced it. This is the ONLY place a broker account row is created (`storage.createBrokerAccount` has
    // no other caller), so one check here covers every way in. The number is the admin setting.
    const { serverInt } = await import("./lib/engineSettings");
    const limit = await serverInt("max_accounts_per_user");
    const held = (await storage.getBrokerAccounts(user.id)).length;
    if (held >= limit) {
      return res.status(403).json({ error: `You have ${held} accounts connected — the most allowed is ${limit}. `
                                         + `Delete one you no longer use to add another.`, limit });
    }

    const passwordEnc = password ? encrypt(password) : null;
    const webhookToken = randomBytes(24).toString('hex');

    try {
      // Auto-create a trading session for this broker account so auto-journaled
      // trades are immediately visible in all session-filtered views.
      const startingBal = req.body.startingBalance ?? '0.00';
      const session = await storage.createSession({
        userId:          user.id,
        sessionName:     name,
        startingBalance: String(parseFloat(String(startingBal)).toFixed(2)),
        status:          'active',
      });

      const account = await storage.createBrokerAccount({
        userId:           user.id,
        name,
        loginId,
        passwordEnc,
        server,
        platform,
        accountType:      accountType    ?? 'demo',
        connectionType:   connectionType ?? 'webhook',
        currency:         currency       ?? 'USD',
        webhookToken,
        defaultSessionId: session.id,
        syncStatus:       'pending',
      });

      const { passwordEnc: _, ...safe } = account;

      // For API-connected accounts (non-webhook), kick off a background full-history sync immediately.
      if (API_PLATFORMS.has(platform.toLowerCase()) && platform.toLowerCase() !== 'ctrader') {
        syncAccount(account).catch(() => {});
      }

      return res.status(201).json({ ...safe, webhookUrl: `/api/broker/webhook/${webhookToken}`, sessionId: session.id });
    } catch (err: any) {
      console.error('[BrokerAccount Create]', err.code ?? '', err.constraint ?? '', err.detail ?? '', err.message);
      const detail = err.detail || err.constraint || err.code;
      return res.status(500).json({ error: detail ? `${err.message} (${detail})` : err.message });
    }
  });

  /** Update a broker account (rename, change type, etc.). */
  app.put("/api/broker-accounts/:id", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });

    const account = await storage.getBrokerAccountById(req.params.id);
    if (!account || account.userId !== user.id) return res.status(404).json({ error: "Not found" });

    const { name, server, accountType, currency, password } = req.body as Record<string, string>;
    const updates: Record<string, unknown> = {};
    if (name)        updates.name        = name;
    if (server)      updates.server      = server;
    if (currency)    updates.currency    = currency;
    if (password)    updates.passwordEnc = encrypt(password);

    // ⚠ DEMO OR LIVE IS THE BROKER'S FACT, NOT A FIELD. His instruction, 2026-10-26: *"request
    // ctrader for account status as Demo or Live. This will prevent users from editing but display
    // real status."*
    //
    // It is refused rather than quietly dropped, so a client that still sends it is told why
    // instead of appearing to succeed and showing the old value back. Every sync now re-reads it
    // from cTrader (`services/accountTypeSync.ts`), which is what makes refusing it safe: the
    // value cannot get stuck wrong with no way to correct it.
    //
    // ONLY cTRADER. An EA or manually-added account has no API to ask, so there the person
    // entering it is the only source there is and the field stays theirs.
    const verdict = accountTypeEdit(account.platform, account.accountType, accountType);
    if (verdict === 'refuse') {
      return res.status(400).json({
        error: "Demo or Live comes from cTrader itself and cannot be changed here. "
             + "It is re-read from the broker on every sync.",
      });
    }
    if (verdict === 'apply') updates.accountType = accountType;

    const updated = await storage.updateBrokerAccount(req.params.id, updates as any);
    const { passwordEnc: _, ...safe } = updated!;
    return res.json(safe);
  });

  /** Delete a broker account (cascades to synced trades). */
  /**
   * LOG AN ACCOUNT OUT — and keep everything it has recorded.
   *
   * His instruction, 2026-10-26: *"when i logout account, its data is not errased and when i log
   * it back in it is not autosynced from scratch, the data is restored from where we left and only
   * new data or trades that were made when it was logged out are journaled."*
   *
   * This is NOT the delete below, and the two must stay apart: delete is for getting rid of an
   * account, this is for signing out of one. The reasoning and the exact list of what survives is
   * in `services/accountDisconnect.ts`.
   */
  app.post("/api/broker-accounts/:id/disconnect", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });

    const account = await storage.getBrokerAccountById(req.params.id);
    if (!account || account.userId !== user.id) return res.status(404).json({ error: "Not found" });

    try {
      const out = await disconnectAccount(req.params.id);
      if (!out.ok) return res.status(404).json({ error: "Account not found" });
      // SAY WHAT WAS KEPT, rather than leaving him to trust it. The client shows this, and it is
      // also the line that makes a broken log-out visible instead of silent.
      return res.json({
        success: true,
        resumeFrom: out.keptLastSyncAt,
        message: out.keptLastSyncAt
          ? `Logged out. Your trades and journal are kept — reconnecting picks up from ${out.keptLastSyncAt}.`
          : `Logged out. Your trades and journal are kept.`,
      });
    } catch (e: any) {
      console.error("[broker-disconnect] failed:", e);
      return res.status(500).json({ error: e?.message || "Failed to log the account out" });
    }
  });

  app.delete("/api/broker-accounts/:id", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });

    const account = await storage.getBrokerAccountById(req.params.id);
    if (!account || account.userId !== user.id) return res.status(404).json({ error: "Not found" });

    try {
      try { removeCTraderAccount(req.params.id); }   // tear down any live feed first
      catch (e) { console.error("[broker-delete] feed teardown failed (non-fatal):", e); }

      // Core delete — the ONLY step allowed to fail the request.
      const ok = await storage.deleteBrokerAccount(req.params.id);   // cascades synced_trades
      if (!ok) return res.status(404).json({ error: "Account not found" });

      // Everything below is best-effort cleanup. A cleanup failure must NEVER make a
      // successful delete look failed (the bug: an unhandled throw here 500'd the whole
      // request even though the account was already gone).
      try {
        await pool.query("DELETE FROM copy_followers WHERE broker_account_id = $1", [req.params.id]);
        await pool.query("DELETE FROM copy_masters   WHERE broker_account_id = $1", [req.params.id]);
        await pool.query(
          `DELETE FROM copy_masters WHERE source_type IN ('telegram', 'telegram_user') AND user_id = $1
             AND NOT EXISTS (SELECT 1 FROM copy_followers cf WHERE cf.master_id = copy_masters.id)`,
          [account.userId],
        );
        await pool.query("DELETE FROM telegram_signal_sources WHERE master_id NOT IN (SELECT id FROM copy_masters)");
        await pool.query("SELECT pg_notify('copy_change', '')");
      } catch (e) { console.error("[broker-delete] copy cascade cleanup failed (non-fatal):", e); }

      // Its auto-created session + that session's journal entries.
      try {
        if (account.defaultSessionId) await storage.deleteSession(account.defaultSessionId);
      } catch (e) { console.error("[broker-delete] session cleanup failed (non-fatal):", e); }

      return res.json({ success: true });
    } catch (e: any) {
      console.error("[broker-delete] failed:", e);
      return res.status(500).json({ error: e?.message || "Failed to delete account" });
    }
  });

  /** Get raw synced trades for an account. */
  app.get("/api/broker-accounts/:id/trades", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });

    const account = await storage.getBrokerAccountById(req.params.id);
    if (!account || account.userId !== user.id) return res.status(404).json({ error: "Not found" });

    const trades = await storage.getSyncedTrades(req.params.id, parseInt(String(req.query.limit)) || 200);
    return res.json(trades);
  });

  /**
   * EA Webhook — receives closed trades from an MT5/MT4 Expert Advisor.
   *
   * The EA posts JSON to:
   *   POST /api/broker/webhook/:token
   *
   * Payload (single trade or array):
   * {
   *   externalId: "12345678",
   *   symbol: "EURUSD",
   *   direction: "buy",        // buy|sell|Long|Short
   *   lots: 0.10,
   *   openPrice: 1.08500,
   *   closePrice: 1.09000,
   *   stopLoss: 1.08000,
   *   takeProfit: 1.09500,
   *   openTime: "2024-01-15T08:00:00Z",   // ISO string or Unix seconds
   *   closeTime: "2024-01-15T14:00:00Z",
   *   profit: 50.00,
   *   commission: -1.50,
   *   swap: 0,
   *   comment: "EA trade"
   * }
   *
   * No auth header needed — the secret token in the URL authenticates the EA.
   */
  app.post("/api/broker/webhook/:token", async (req: Request, res: Response) => {
    const account = await storage.getBrokerAccountByWebhookToken(req.params.token);
    if (!account) return res.status(401).json({ error: "Invalid webhook token" });
    if (!account.isActive) return res.status(403).json({ error: "Account is inactive" });

    const body = req.body;
    const trades = Array.isArray(body) ? body : [body];

    if (trades.length === 0) return res.json({ created: 0, duplicates: 0, journaled: 0 });
    if (trades.length > 500) return res.status(400).json({ error: "Max 500 trades per request" });

    try {
      await storage.updateBrokerAccount(account.id, { syncStatus: 'syncing' });
      const result = await processIncomingTrades(account.id, account.userId, trades);
      return res.json(result);
    } catch (err: any) {
      await storage.updateBrokerAccount(account.id, { syncStatus: 'error', lastSyncError: err.message });
      return res.status(500).json({ error: err.message });
    }
  });

  /**
   * Manual sync trigger (for API-connected accounts in future).
   * Currently marks the account as syncing and returns instructions.
   */
  app.post("/api/broker-accounts/:id/sync", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });

    const account = await storage.getBrokerAccountById(req.params.id);
    if (!account || account.userId !== user.id) return res.status(404).json({ error: "Not found" });

    if (account.connectionType === 'webhook') {
      return res.json({
        message: "This account uses EA webhook sync. Trades are pushed automatically when your EA closes a position.",
        webhookUrl: `/api/broker/webhook/${account.webhookToken}`,
        connectionType: 'webhook',
      });
    }

    if (!API_PLATFORMS.has(account.platform.toLowerCase())) {
      return res.status(400).json({ error: `No API adapter for platform: ${account.platform}` });
    }

    try {
      // PRESSING SYNC MUST TELL HIM WHAT HAPPENED. This fired the sync un-awaited and answered
      // "started in background" in 252ms, throwing the result and any error away — so on 02 Sep he
      // pressed it, got a success, and no trade appeared, with nothing anywhere to say why. A
      // manual sync is a QUESTION ("did it get my trades?") and it now returns the answer.
      //
      // `deep: true` because this is the button someone presses when a trade is MISSING: it should
      // look back a week, not the two hours the timer uses.
      //
      // Bounded, so a slow broker cannot hold the request open: past the cap the sync carries on in
      // the background and the reply says exactly that rather than pretending it finished.
      const outcome = await Promise.race([
        // `manual: true` — THE ONLY CALLER THAT SETS IT. This is him pressing the button, so a trade
        // whose journal entry he deleted is rebuilt rather than left alone: his 2026-09-06 rule
        // (*"i deleted auto synced data and tried to sync again for them to be recalculated"*) kept
        // intact, while the daily sweep, the live feed and the missed-close watcher respect the
        // deletion. Every other caller omits it and therefore behaves as a timer.
        syncAccount(account, { deep: true, manual: true }),
        new Promise<null>(r => setTimeout(() => r(null), 30_000)),
      ]);

      if (outcome === null) {
        return res.json({ message: 'Still syncing — it is taking longer than 30s and will finish in the background.',
                          platform: account.platform, pending: true });
      }
      if (outcome.skipped) {
        return res.status(400).json({ error: outcome.skipped, platform: account.platform });
      }
      if (!outcome.ok) {
        return res.status(502).json({ error: outcome.error ?? 'Sync failed', platform: account.platform });
      }
      return res.json({
        message: outcome.fetched
          ? `${outcome.fetched} closed trade(s) found — ${outcome.created} newly recorded, `
            + `${outcome.duplicates} already had`
            + (outcome.healed ? `, ${outcome.healed} added to your journal (they were stored but `
                                + `had no entry)` : '')
            // "given their missing open time" was true when the open time was the only thing filled
            // in, and became wrong the moment a second was added — it now covers the close time, the
            // risk as placed, how far the trade ran each way, and the order type. The same stale
            // wording was already corrected in the server log and missed here.
            + (outcome.backfilled ? `, ${outcome.backfilled} detail(s) filled in that the live feed `
                                    + `could not supply` : '')
            // A CORRECTION IS NOT A BACKFILL. This is a value that was WRONG and has been overwritten
            // — a direction stored the wrong way round, or a P&L with the wrong sign. He needs to be
            // told, because he may already have read the trade as it was.
            + (outcome.corrected ? `, ${outcome.corrected} corrected (a stored value the broker's `
                                   + `own records disproved)` : '')
            + '.'
          : 'Synced — the broker reported no closed trades in the last 7 days.',
        platform: account.platform, ...outcome,
      });
    } catch (err: any) {
      await storage.updateBrokerAccount(account.id, { syncStatus: 'error', lastSyncError: (err.message ?? 'Sync failed').slice(0, 255) });
      return res.status(500).json({ error: err.message ?? 'Sync failed' });
    }
  });

  /**
   * SYNC ALL ON THE SERVER (22 Nov 2026, sync plan step 7). One click queues every account of this user;
   * the server syncs them one after another and pushes each step to his open tabs, so he can leave the
   * page. One run per user — a second click gets the run already going (`alreadyRunning`).
   */
  app.post("/api/broker-accounts/sync-all", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    try {
      return res.status(202).json(await startSyncAll(user.id));
    } catch (err: any) {
      return res.status(500).json({ error: err.message ?? 'Could not start Sync All' });
    }
  });

  /** The most accounts this user may connect (admin setting `max_accounts_per_user`) — for the page's counter. */
  app.get("/api/broker-accounts/limit", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    const { serverInt } = await import("./lib/engineSettings");
    return res.json({ limit: await serverInt("max_accounts_per_user") });
  });

  /**
   * THIS ACCOUNT'S SYNC LOG (22 Nov 2026, sync plan step 8) — the page's "Sync logs": what each sync found,
   * recorded, skipped or failed on, newest first, from `sync_events`. His own account only (404 otherwise,
   * never 403, so an id cannot be probed). The detail lines are written by the sync for him to read.
   */
  app.get("/api/broker-accounts/:id/sync-log", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    const account = await storage.getBrokerAccountById(req.params.id);
    if (!account || account.userId !== user.id) return res.status(404).json({ error: "Not found" });
    const rows = await db.select({ at: syncEvents.createdAt, stage: syncEvents.stage, symbol: syncEvents.symbol,
                                   detail: syncEvents.detail })
      .from(syncEvents).where(eq(syncEvents.brokerAccountId, account.id))
      .orderBy(desc(syncEvents.createdAt)).limit(100);
    return res.json({ events: rows });
  });

  /** Where this user's Sync All is — for a page opened while one runs, or just after. null = none. */
  app.get("/api/broker-accounts/sync-all", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    return res.json({ run: syncAllStatus(user.id) });
  });

  /**
   * RE-SYNC EVERYTHING — the whole history, ignoring the last-sync mark.
   *
   * His ask, 2026-10-26: *"a functioning button that enables one to sync the entire data from
   * ctrader account again if for some reasons that is required. That button bypasses account sync
   * memory that discards data that had been deleted from the journal."*
   *
   * ⚠ IT IS A SEPARATE ROUTE FROM `/sync` ON PURPOSE. The everyday Sync looks back a week; this
   * one fetches two years and rebuilds journal entries he deleted. Sharing one endpoint behind a
   * flag would mean the heavy behaviour was one forgotten parameter away from the ordinary button.
   *
   * ⚠ `manual: true` IS WHAT BYPASSES THE DELETED-TRADE MEMORY, and the everyday Sync already sets
   * it (`brokerSyncService.ts` clears the "deleted on purpose" mark when it is set). What is new
   * here is only `full: true` — the reach. Said plainly because the two are easy to confuse.
   *
   * Nothing is duplicated: trades are matched on the broker's own ticket, so one already in the
   * journal is left exactly as it is.
   */
  app.post("/api/broker-accounts/:id/resync-all", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });

    const account = await storage.getBrokerAccountById(req.params.id);
    if (!account || account.userId !== user.id) return res.status(404).json({ error: "Not found" });

    if (account.connectionType === 'webhook') {
      return res.status(400).json({ error: "This account's trades are pushed by its EA, so there is "
                                        + "no history to fetch back." });
    }
    if (!API_PLATFORMS.has(account.platform.toLowerCase())) {
      return res.status(400).json({ error: `No API adapter for platform: ${account.platform}` });
    }
    if (account.isActive === false) {
      return res.status(400).json({ error: "This account is logged out — reconnect it first." });
    }

    try {
      // Same bounded wait as the everyday Sync: two years of history is the slowest thing this
      // app asks a broker for, and a request held open indefinitely is worse than one that says
      // honestly that the work continues without it.
      const outcome = await Promise.race([
        syncAccount(account, { full: true, manual: true, deep: true }),
        new Promise<null>(r => setTimeout(() => r(null), 30_000)),
      ]);

      if (outcome === null) {
        return res.json({ pending: true, platform: account.platform,
                          message: 'Still fetching two years of history — it is running in the '
                                 + 'background and your journal will fill in as it goes.' });
      }
      if (outcome.skipped) {
        return res.status(400).json({ error: outcome.skipped, platform: account.platform });
      }
      if (!outcome.ok) {
        return res.status(500).json({ error: outcome.error ?? 'Re-sync failed', platform: account.platform });
      }
      return res.json({
        platform: account.platform, ...outcome,
        message: outcome.fetched
          ? `Re-synced two years: ${outcome.fetched} closed trade(s) from the broker — `
            + `${outcome.created} newly recorded, ${outcome.duplicates} already had`
            + (outcome.journaled ? `, ${outcome.journaled} written into your journal` : '')
            + (outcome.healed ? `, ${outcome.healed} repaired` : '')
            + '.'
          : 'Re-synced two years — the broker reported no closed trades at all in that window.',
      });
    } catch (err: any) {
      await storage.updateBrokerAccount(account.id,
        { syncStatus: 'error', lastSyncError: (err.message ?? 'Re-sync failed').slice(0, 255) });
      return res.status(500).json({ error: err.message ?? 'Re-sync failed' });
    }
  });

  /** Refresh balance for a cTrader account — refreshes token if expired, then fetches live balance. */
  app.post("/api/broker-accounts/:id/refresh-balance", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });

    const account = await storage.getBrokerAccountById(req.params.id);
    if (!account || account.userId !== user.id) return res.status(404).json({ error: "Not found" });
    if (account.platform.toLowerCase() !== 'ctrader') return res.status(400).json({ error: "Only cTrader accounts support balance refresh" });

    let creds: any;
    try { creds = JSON.parse(safeDecrypt(account.passwordEnc) ?? '{}'); } catch { return res.status(400).json({ error: "Invalid credentials" }); }
    if (!creds.accessToken || !creds.ctraderId) return res.status(400).json({ error: "No cTrader credentials stored" });

    try {
      // Refresh access token if expired (or within 60s of expiry) — with the ISSUING app's creds
      // THROUGH THE ONE RENEWAL PATH (22 Nov 2026). This renewed the token directly and wrote it onto this account only —
      // rotating the shared ticket for every sibling account and every process without the shared record knowing.
      if (!creds.tokenExpiresAt || Date.now() > creds.tokenExpiresAt - 60_000) {
        const fresh = await refreshCTraderToken(account);
        if (!fresh) return res.status(502).json({ error: "The cTrader sign-in could not be renewed — reconnect the account" });
        creds = JSON.parse(safeDecrypt(fresh.passwordEnc) ?? '{}');
      }

      const isLive = account.accountType?.toLowerCase() !== 'demo';
      const bal = await fetchCTraderBalance(creds.accessToken, creds.ctraderId, isLive, creds.app);
      if (!bal) return res.status(502).json({ error: "Balance fetch failed — check logs" });

      await storage.updateBrokerAccount(account.id, factsToColumns(bal, account.currency));
      // Carry it to the account's session too — see storage.seedSessionStartingBalance.
      await storage.seedSessionStartingBalance(account.id, bal.balance);
      return res.json({ balance: bal.balance, currency: bal.currency });
    } catch (err: any) {
      console.error(`[cTrader] refresh-balance error: ${err.message}`);
      return res.status(502).json({ error: err.message });
    }
  });

  // ── cTrader OAuth2 flow ───────────────────────────────────────────────────────

  /** Returns whether cTrader OAuth env vars are configured. */
  app.get("/api/broker/ctrader/configured", (_req: Request, res: Response) => {
    return res.json({ configured: !!(process.env.CTRADER_CLIENT_ID && process.env.CTRADER_CLIENT_SECRET) });
  });

  /** Step 1: redirect user to cTrader authorization page. */
  app.get("/api/broker/ctrader/connect", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });

    const accountId = String(req.query.accountId ?? '');
    if (!accountId) return res.status(400).json({ error: "accountId required" });

    // Ownership check — prevent CSRF-style token hijack across accounts
    const acctToConnect = await storage.getBrokerAccountById(accountId);
    if (!acctToConnect || acctToConnect.userId !== user.id) return res.status(403).json({ error: "Account not found" });

    // Clear abandoned OAuth placeholders from earlier failed/closed attempts (login_id 'pending_…'),
    // so they don't pile up in the account list. Never touches the current attempt or real accounts.
    pool.query(
      `DELETE FROM broker_accounts WHERE user_id = $1 AND lower(platform) = 'ctrader'
         AND login_id LIKE 'pending_%' AND id <> $2 AND created_at < now() - interval '5 minutes'`,
      [user.id, accountId],
    ).catch(() => {});

    try {
      _pruneCtMaps();
      const popup   = req.query.popup === '1';   // popup mode → callback postMessages instead of redirecting
      const nonce   = randomBytes(16).toString('hex');
      const expiry  = Date.now() + 10 * 60 * 1000;
      _ctNonces.set(nonce, { accountId, expiry, popup });
      // Persist nonce to DB — callback can verify freshness even after server restart
      const existingRaw = safeDecrypt(acctToConnect.passwordEnc);
      const existingCreds = existingRaw ? (() => { try { return JSON.parse(existingRaw); } catch { return {}; } })() : {};
      await storage.updateBrokerAccount(accountId, {
        passwordEnc: safeEncrypt(JSON.stringify({ ...existingCreds, oauthNonce: nonce, oauthNonceExpiry: expiry, oauthPopup: popup })),
      });
      const url = getCTraderAuthUrl(nonce);
      // Cookie value = nonce:accountId so callback can detect stale cookies from old OAuth attempts.
      // sameSite=lax + path='/' ensures it arrives on the Spotware → callback redirect.
      res.cookie('ct_pending', `${nonce}:${accountId}`, { httpOnly: true, maxAge: 600000, sameSite: 'lax', path: '/' });
      return res.json({ url });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // Nonce map: each OAuth "Connect" click generates a unique nonce stored here.
  // Fixes race condition when two users connect simultaneously, and is safe after a server restart
  // (user just retries — their original OAuth code would be consumed on the dead nonce anyway).
  const _ctNonces = new Map<string, { accountId: string; expiry: number; popup?: boolean }>();

  function _pruneCtMaps() {
    const now = Date.now();
    Array.from(_ctNonces).forEach(([k, v]) => { if (v.expiry < now) _ctNonces.delete(k); });
  }

  function _parseCookie(cookieHeader: string | undefined, name: string): string | undefined {
    for (const part of (cookieHeader ?? '').split(';')) {
      const [k, ...rest] = part.trim().split('=');
      if (k === name) return decodeURIComponent(rest.join('='));
    }
  }

  let _signalPlatformPending = false;

  /** Signal-platform token setup — visit once to get Coolify env var values. */
  app.get("/api/admin/ctrader/signal-platform-setup", (req: Request, res: Response) => {
    // THE SECRET MUST EXIST BEFORE IT CAN BE MATCHED. With ADMIN_SECRET unset this read
    // `undefined !== undefined` -> false, so the check passed and the route was OPEN — and with
    // ?debug=1 it prints the cTrader client id and redirect URI. Every other guard in this file
    // tests presence first; `requireAdminSecret` above is the correct shape.
    // (Found by audit, 2026-09-04.)
    const adminSecret = process.env.ADMIN_SECRET;
    if (!adminSecret || req.query.secret !== adminSecret) return res.status(401).send('Unauthorized');
    try {
      // LEGACY app on purpose: the signal platform's own tokens must be issued under ITS app,
      // never the Journal Trade Sync app — the two quotas are separated by design.
      const authUrl = getCTraderAuthUrl('signal_platform', 'legacy');
      const clientId    = process.env.CTRADER_CLIENT_ID    || '(NOT SET)';
      const redirectUri = process.env.CTRADER_REDIRECT_URI || '(NOT SET)';
      if (req.query.debug === '1') {
        return res.send(`<!DOCTYPE html><html><head><title>cTrader Setup Debug</title>
<style>body{font-family:monospace;padding:40px;background:#0d1117;color:#e6edf3}
pre{background:#161b22;padding:20px;border-radius:8px;border:1px solid #30363d;white-space:pre-wrap;word-break:break-all}
a{color:#58a6ff}</style></head><body>
<h2 style="color:#58a6ff">cTrader Setup — Debug Info</h2>
<pre>CTRADER_CLIENT_ID:    ${clientId}
CTRADER_REDIRECT_URI: ${redirectUri}
Auth URL:
${authUrl}</pre>
<p><a href="${authUrl}">Click here to proceed to Spotware consent page &rarr;</a></p>
</body></html>`);
      }
      _signalPlatformPending = true;
      return res.redirect(authUrl);
    } catch (err: any) {
      return res.status(500).send(`<pre style="font-family:monospace;padding:40px;background:#0d1117;color:#f85149">Error: ${err.message}\n\nCTRADER_CLIENT_ID:    ${process.env.CTRADER_CLIENT_ID || '(NOT SET)'}\nCTRADER_REDIRECT_URI: ${process.env.CTRADER_REDIRECT_URI || '(NOT SET)'}</pre>`);
    }
  });

  /** Return from the cTrader OAuth callback. In popup mode, render a tiny page that
   *  postMessages the result to the opener (the Trade Sync wizard) and closes — so the user
   *  never leaves the page they started from. Otherwise, the existing Accounts-page redirect. */
  function ctReturn(res: Response, popup: boolean, kind: 'connected' | 'select' | 'error', value: string) {
    if (popup) {
      const msg = {
        source:    'ctrader-oauth',
        status:    kind,
        accountId: kind === 'error' ? '' : value,
        token:     kind === 'select' ? value : '',
        error:     kind === 'error' ? value : '',
      };
      const json  = JSON.stringify(msg).replace(/</g, '\\u003c');   // can't break out of <script>
      const label = kind === 'error' ? 'cTrader connection failed — you can close this window.'
                                     : 'Connected — you can close this window.';
      return res.send(`<!doctype html><html><head><meta charset="utf-8"><title>cTrader</title></head>`
        + `<body style="background:#06070a;color:#cfd6df;font-family:ui-monospace,Menlo,Consolas,monospace;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;font-size:13px;letter-spacing:.04em">`
        + `<div>${label}</div>`
        + `<script>(function(){try{if(window.opener)window.opener.postMessage(${json},window.location.origin);}catch(e){}setTimeout(function(){try{window.close()}catch(e){}},250);})();</script>`
        + `</body></html>`);
    }
    if (kind === 'connected') return res.redirect('/journal?tab=accounts&ctrader_connected=1');
    if (kind === 'select')    return res.redirect(`/journal?tab=accounts&ctrader_select=${encodeURIComponent(value)}`);
    return res.redirect(`/journal?tab=accounts&ctrader_error=${encodeURIComponent(value)}`);
  }

  /** Step 2: OAuth callback — exchange code, store tokens, fetch cTrader accounts. */
  app.get("/api/broker/ctrader/callback", async (req: Request, res: Response) => {
    const { code, state: nonce, error: oauthError } = req.query as Record<string, string>;

    if (oauthError) {
      const earlyPopup = nonce ? !!_ctNonces.get(nonce)?.popup : false;
      return ctReturn(res, earlyPopup, 'error', oauthError);
    }

    // Resolve broker account ID.
    // Cookie value = "nonce:accountId" — nonce binds it to a specific OAuth attempt so stale
    // cookies from previous attempts are rejected even if the server restarted (nonce is also
    // persisted to DB in the connect route for restart-safe verification).
    const cookieRaw      = _parseCookie(req.headers.cookie, 'ct_pending') ?? '';
    const sepIdx         = cookieRaw.indexOf(':');
    const cookieNonce    = sepIdx > 0 ? cookieRaw.slice(0, sepIdx) : '';
    const cookieAcctId   = sepIdx > 0 ? cookieRaw.slice(sepIdx + 1) : cookieRaw;

    // Fast path: nonce map is populated (server hasn't restarted)
    const pending = nonce ? _ctNonces.get(nonce) : undefined;
    let resolvedAccountId = pending?.accountId || '';
    let isPopup = !!pending?.popup;

    // Restart-safe path: verify cookie nonce against DB-persisted nonce
    if (!resolvedAccountId && cookieNonce && cookieAcctId) {
      const dbAcct = await storage.getBrokerAccountById(cookieAcctId);
      if (dbAcct) {
        const saved = (() => { try { return JSON.parse(safeDecrypt(dbAcct.passwordEnc) ?? '{}'); } catch { return {}; } })();
        if (saved.oauthNonce === cookieNonce && saved.oauthNonceExpiry > Date.now()) {
          resolvedAccountId = cookieAcctId;
          isPopup = !!saved.oauthPopup;
        }
      }
    }

    const isSignalPlatform = nonce === 'signal_platform' || _signalPlatformPending;

    if (!code || (!resolvedAccountId && !isSignalPlatform)) {
      if (resolvedAccountId) {
        try {
          const acct = await storage.getBrokerAccountById(resolvedAccountId);
          if (acct && String(acct.loginId || '').startsWith('pending_')) await storage.deleteBrokerAccount(resolvedAccountId);
        } catch { /* ignore */ }
      }
      return ctReturn(res, isPopup, 'error', 'missing_code_or_expired');
    }
    // Consume both storage entries
    res.clearCookie('ct_pending', { path: '/' });
    if (pending) _ctNonces.delete(nonce);

    // Signal platform setup flow — display tokens for copying to Coolify
    if (isSignalPlatform) {
      _signalPlatformPending = false;
      try {
        const tokens = await exchangeCodeForTokens(code, 'legacy');   // signal platform stays on ITS app
        return res.send(`<!DOCTYPE html><html><head><title>Signal Platform Tokens</title>
<style>body{font-family:monospace;padding:40px;background:#0d1117;color:#e6edf3}
pre{background:#161b22;padding:20px;border-radius:8px;border:1px solid #30363d;white-space:pre-wrap;word-break:break-all}
h2{color:#58a6ff}</style></head><body>
<h2>cTrader Signal Platform Tokens</h2>
<p>Copy these two values into Coolify environment variables:</p>
<pre>CTRADER_ACCESS_TOKEN=${tokens.accessToken}

CTRADER_REFRESH_TOKEN=${tokens.refreshToken}</pre>
<p style="color:#8b949e">You can close this page once copied. Tokens auto-refresh — you will only need to repeat this if you revoke the app in the cTrader portal.</p>
</body></html>`);
      } catch (err: any) {
        return res.status(500).send(`Token exchange failed: ${err.message}`);
      }
    }

    try {
      // NEW connects go on the Journal Trade Sync app (when configured) so a user's history
      // backfill / refreshes can never eat the signal platform's quota. The tokens are bound to
      // this app, so `app` is recorded in the stored creds and every later call reuses it.
      const oauthApp   = newConnectApp();
      const tokens     = await exchangeCodeForTokens(code, oauthApp);
      const ctAccounts = await getCTraderAccounts(tokens.accessToken, oauthApp);

      // If multiple accounts, store choices in DB and redirect to selection UI
      // (DB storage survives server restarts; token = brokerAccountId is already a secret UUID)
      if (ctAccounts.length > 1) {
        // The list itself carries no broker / balance / currency — ask each account (step 6).
        await describeAccounts(tokens.accessToken, ctAccounts, oauthApp);
        const pendingCreds = JSON.stringify({
          multiPending: true,
          app: oauthApp,
          accounts: ctAccounts.map(a => ({
            ctidTraderAccountId: String(a.ctidTraderAccountId),
            traderLogin:         String(a.traderLogin),
            brokerName:          a.brokerName,
            isLive:              a.isLive,
            balance:             a.balance,
            currency:            a.currency,
            accessToken:         tokens.accessToken,
            refreshToken:        tokens.refreshToken,
            expiresIn:           tokens.expiresIn,
          })),
          expiry: Date.now() + 10 * 60 * 1000,
        });
        await storage.updateBrokerAccount(resolvedAccountId, { passwordEnc: safeEncrypt(pendingCreds), syncStatus: 'pending' });
        return ctReturn(res, isPopup, 'select', resolvedAccountId);
      }

      // Single account — link directly
      const ct          = ctAccounts[0];
      const ctraderId   = String(ct?.ctidTraderAccountId ?? '');
      const traderLogin = String(ct?.traderLogin ?? ctraderId);
      const credJson = JSON.stringify({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, ctraderId, tokenExpiresAt: Date.now() + (tokens.expiresIn * 1000), app: oauthApp });

      // ONE SIGN-IN, ONE SHARED TOKEN RECORD. Even with a single account today, the record is
      // what a LATER sign-in attaches its siblings to — and it is the only thing that renews.
      const owner = (await storage.getBrokerAccountById(resolvedAccountId))?.userId ?? '';

      // ⚠ SIGN BACK INTO THE ACCOUNT THAT ALREADY HOLDS THE HISTORY, rather than making a second
      // one. Pressing Reconnect already passes the existing account's id, so this is for the other
      // route in: using "Add account" again for a login he already has. Without it that login gets
      // a brand-new row — no synced trades, no `last_sync_at` — and the first sweep re-imports the
      // whole history and journals it a second time (`autoSyncService.ts:301-302`). The old row
      // and everything attached to it would just sit there, stranded.
      let targetId = resolvedAccountId;
      const adopt = owner ? await findAccountToAdopt(owner, 'ctrader', traderLogin, resolvedAccountId) : null;
      if (adopt) {
        targetId = adopt.id;
        console.log(`[cTrader OAuth] login ${traderLogin} already exists — signing back into that `
                  + `account (${adopt.id.slice(0, 8)}) and keeping its history. Last sync `
                  + `${adopt.lastSyncAt ? adopt.lastSyncAt.toISOString() : 'never'}.`);
      }

      if (owner) {
        const made = await createTokenRecord(owner, oauthApp, {
          accessToken: tokens.accessToken, refreshToken: tokens.refreshToken,
          tokenExpiresAt: Date.now() + (tokens.expiresIn * 1000),
        }, [targetId]);
        if (!made) console.warn('[cTrader OAuth] could not create the shared token record — the '
                              + 'account still works from its own copy, but siblings will not share it');
      }

      await storage.updateBrokerAccount(targetId, {
        loginId:     traderLogin,
        // THIS IS THE MOMENT THE ACCOUNT BECOMES API-CONNECTED, AND IT WAS NEVER RECORDED.
        // `connection_type` defaults to 'webhook' (shared/schema.ts) and nothing in the whole
        // cTrader OAuth flow ever changed it — so an account finished OAuth, held live tokens, and
        // was still filed as a webhook account. THREE things test for exactly 'api' and all three
        // therefore refused it in silence: the 15-minute sync sweep (`getAllApiAccounts`), the live
        // push feed (`ctraderRealtime.openFeed`), and the feed's boot-time subscriber list. That is
        // the whole of "it has not autorecorded anything since yesterday" — nothing errored,
        // nothing ran.
        connectionType: 'api',
        passwordEnc: safeEncrypt(credJson),
        accountType: ct.isLive ? 'live' : 'demo',
        balance:     ct.balance != null ? String(ct.balance) : undefined,
        currency:    ct.currency || undefined,
        syncStatus:  'pending',
        lastSyncError: null as any,
        // SWITCHED BACK ON. Logging out sets this false so the sweep, the live feed and the
        // missed-close watcher all leave the account alone; signing in is what turns it back on.
        // Without this line a reconnected account would look connected and record nothing.
        // ⚠ `lastSyncAt` is NOT reset here — it is what makes the sweep fetch only the stretch he
        // was logged out for instead of the whole history.
        isActive: true,
      });

      // If a second row was created just to run this sign-in, it has served its purpose and must
      // not be left behind as a duplicate account in his list.
      if (targetId !== resolvedAccountId) {
        try { await storage.deleteBrokerAccount(resolvedAccountId); }
        catch (e: any) { console.error('[cTrader OAuth] could not clear the placeholder row: ' + (e?.message ?? e)); }
      }

      const freshAccount = await storage.getBrokerAccountById(targetId);
      if (freshAccount) {
        // Fetch balance first (PT_ACCOUNTS_RES never includes it), then sync.
        // Sequential — not concurrent — so both don't race on the same WS rate limit.
        (async () => {
          try {
            const creds = JSON.parse(safeDecrypt(freshAccount.passwordEnc) ?? '{}');
            if (!creds.accessToken || !creds.ctraderId) return;
            const isLive = freshAccount.accountType?.toLowerCase() !== 'demo';
            const bal = await fetchCTraderBalance(creds.accessToken, creds.ctraderId, isLive, creds.app);
            if (bal !== null) {
              await storage.updateBrokerAccount(freshAccount.id, factsToColumns(bal, freshAccount.currency));
              await storage.seedSessionStartingBalance(freshAccount.id, bal.balance);
              console.log(`[cTrader] balance updated on connect: ${bal.balance} ${bal.currency}`);
            }
          } catch (e: any) {
            console.error(`[cTrader] balance fetch on connect failed: ${e.message}`);
          }
          // Kick off trade sync AFTER balance fetch completes to avoid concurrent WS rate limiting
          syncAccount(freshAccount).catch(() => {});
        })().catch(() => {});
        // Open the persistent live feed so future trades record the instant they close
        addCTraderAccount(freshAccount.id);
      }

      // The id the client is told about is the one that now holds the account — which, after an
      // adoption, is NOT the row the sign-in started on.
      return ctReturn(res, isPopup, 'connected', targetId);
    } catch (err: any) {
      const cause = (err.cause as any)?.code ?? (err.cause as any)?.message ?? '';
      console.error('[cTrader OAuth]', err.message, cause, err.cause ?? '');
      const detail = cause ? `${err.message} (${cause})` : err.message;
      // Don't leave a half-created 'pending_' placeholder stuck as "Pending" in the account list.
      try {
        const acct = await storage.getBrokerAccountById(resolvedAccountId);
        if (acct && String(acct.loginId || '').startsWith('pending_')) await storage.deleteBrokerAccount(resolvedAccountId);
      } catch { /* ignore */ }
      return ctReturn(res, isPopup, 'error', detail);
    }
  });

  /** Return pending cTrader account choices for the account-picker UI (DB-backed, survives restart). */
  app.get("/api/broker/ctrader/pending-accounts", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    const token = String(req.query.token ?? '');
    if (!token) return res.status(400).json({ error: 'token required' });
    const acct = await storage.getBrokerAccountById(token);
    if (!acct || acct.userId !== user.id) return res.status(410).json({ error: 'Selection expired. Please reconnect.' });
    let pending: any;
    try { pending = JSON.parse(safeDecrypt(acct.passwordEnc) ?? '{}'); } catch { return res.status(410).json({ error: 'Selection expired.' }); }
    if (!pending?.multiPending || pending.expiry < Date.now()) return res.status(410).json({ error: 'Selection expired. Please reconnect.' });
    return res.json({ accounts: (pending.accounts as any[]).map(a => ({
      ctidTraderAccountId: a.ctidTraderAccountId,
      traderLogin:         a.traderLogin,
      brokerName:          a.brokerName,
      isLive:              a.isLive,
      balance:             a.balance,
      currency:            a.currency,
    })) });
  });

  /** Finalize cTrader account selection when user has multiple accounts. */
  app.post("/api/broker/ctrader/select-account", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    const { token, ctidTraderAccountId } = req.body as { token: string; ctidTraderAccountId: string };
    if (!token || !ctidTraderAccountId) return res.status(400).json({ error: 'token and ctidTraderAccountId required' });
    const acct = await storage.getBrokerAccountById(token);
    if (!acct || acct.userId !== user.id) return res.status(410).json({ error: 'Selection expired. Please reconnect.' });
    let pending: any;
    try { pending = JSON.parse(safeDecrypt(acct.passwordEnc) ?? '{}'); } catch { return res.status(410).json({ error: 'Selection expired.' }); }
    if (!pending?.multiPending || pending.expiry < Date.now()) return res.status(410).json({ error: 'Selection expired. Please reconnect.' });
    const chosen = (pending.accounts as any[]).find(a => String(a.ctidTraderAccountId) === String(ctidTraderAccountId));
    if (!chosen) return res.status(400).json({ error: 'Account not in selection list' });
    const credJson = JSON.stringify({ accessToken: chosen.accessToken, refreshToken: chosen.refreshToken, ctraderId: chosen.ctidTraderAccountId, tokenExpiresAt: Date.now() + ((chosen.expiresIn ?? 3600) * 1000), app: pending.app });
    // ⚠ THE RECORD COVERS EVERY ACCOUNT THAT SIGN-IN RETURNED, not only the one he picked. cTrader
    // issued ONE token for the whole cTID, so the accounts he did NOT pick are covered by it too —
    // and attaching them here is what lets a later renewal keep them alive instead of each one
    // being refused in turn. Accounts he has not linked yet simply have no row to attach, which is
    // why this matches on the cTrader id he already has rows for.
    // ⚠ SAME RULE AS THE SINGLE-ACCOUNT PATH: sign back into the account that already holds the
    // history instead of starting a second one for the same login. Leaving it out here would mean
    // the fix worked for a one-account sign-in and silently did not for a multi-account one —
    // which is the shape of bug this codebase has been bitten by before.
    //
    // It is settled BEFORE the shared token record, because the record has to name the account
    // that will actually be renewed — naming a row that is about to be deleted would leave the
    // real account covered by nothing.
    const chosenLogin = String(chosen.traderLogin ?? chosen.ctidTraderAccountId);
    const adopt = await findAccountToAdopt(user.id, 'ctrader', chosenLogin, token);
    const targetId = adopt?.id ?? token;
    if (adopt) {
      console.log(`[cTrader OAuth] login ${chosenLogin} already exists — signing back into that `
                + `account (${adopt.id.slice(0, 8)}) and keeping its history. Last sync `
                + `${adopt.lastSyncAt ? adopt.lastSyncAt.toISOString() : 'never'}.`);
    }
    const siblingRows = await pool.query<{ id: string; password_enc: string }>(
      "SELECT id, password_enc FROM broker_accounts WHERE user_id = $1 AND platform = 'ctrader'",
      [user.id]);
    const coveredCtids = new Set((pending.accounts as any[]).map(a => String(a.ctidTraderAccountId)));
    const attachIds = [targetId];
    for (const row of siblingRows.rows) {
      if (row.id === token || row.id === targetId) continue;
      try {
        const c = JSON.parse(safeDecrypt(row.password_enc) ?? '{}');
        if (c?.ctraderId && coveredCtids.has(String(c.ctraderId))) attachIds.push(row.id);
      } catch { /* an unreadable blob is not a sibling we can prove — leave it alone */ }
    }
    const made = await createTokenRecord(user.id, String(pending.app ?? 'legacy'), {
      accessToken: chosen.accessToken, refreshToken: chosen.refreshToken,
      tokenExpiresAt: Date.now() + ((chosen.expiresIn ?? 3600) * 1000),
    }, attachIds);
    if (!made) console.warn('[cTrader OAuth] could not create the shared token record for this sign-in');
    if (attachIds.length > 1) {
      console.log(`[cTrader OAuth] one sign-in now covers ${attachIds.length} linked account(s) — `
                + `renewing any one of them keeps the rest alive`);
    }
    await storage.updateBrokerAccount(targetId, {
      loginId:     chosenLogin,
      connectionType: 'api',      // see the note in the OAuth callback — this was the missing line
      passwordEnc: safeEncrypt(credJson),
      accountType: chosen.isLive ? 'live' : 'demo',
      balance:     chosen.balance != null ? String(chosen.balance) : undefined,
      currency:    chosen.currency || undefined,
      syncStatus:  'pending',
      lastSyncError: null as any,
      // Switched back on — see the note on the same line in the single-account path. `lastSyncAt`
      // is left exactly as it was, so the sweep fetches only the stretch he was logged out for.
      isActive: true,
    });
    if (targetId !== token) {
      try { await storage.deleteBrokerAccount(token); }
      catch (e: any) { console.error('[cTrader OAuth] could not clear the placeholder row: ' + (e?.message ?? e)); }
    }
    const freshAccount = await storage.getBrokerAccountById(targetId);
    if (freshAccount) {
      syncAccount(freshAccount).catch(() => {});
      addCTraderAccount(freshAccount.id);   // start instant live feed for the chosen account
      // Fetch real balance immediately — PT_ACCOUNTS_RES never includes balance
      (async () => {
        try {
          const creds = JSON.parse(safeDecrypt(freshAccount.passwordEnc) ?? '{}');
          if (!creds.accessToken || !creds.ctraderId) return;
          const bal = await fetchCTraderBalance(creds.accessToken, creds.ctraderId, freshAccount.accountType?.toLowerCase() !== 'demo', creds.app);
          if (bal !== null) {
            await storage.updateBrokerAccount(freshAccount.id, factsToColumns(bal, freshAccount.currency));
            await storage.seedSessionStartingBalance(freshAccount.id, bal.balance);
            console.log(`[cTrader] balance updated on select: ${bal.balance} ${bal.currency}`);
          } else {
            console.warn(`[cTrader] balance fetch returned null on select for account ${freshAccount.id}`);
          }
        } catch (e: any) { console.error(`[cTrader] balance fetch error on select: ${e.message}`); }
      })().catch(() => {});
    }
    return res.json({ ok: true });
  });

  /** Get the EA webhook URL for an account. */
  app.get("/api/broker-accounts/:id/webhook-url", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });

    const account = await storage.getBrokerAccountById(req.params.id);
    if (!account || account.userId !== user.id) return res.status(404).json({ error: "Not found" });

    return res.json({
      webhookUrl: `${req.protocol}://${req.get('host')}/api/broker/webhook/${account.webhookToken}`,
      token: account.webhookToken,
    });
  });

  /**
   * Register a connected broker account as a copy-trading signal provider.
   * Creates (or returns existing) copy_masters row linked to the broker account.
   * The Python copy engine picks it up within 60 s and starts the cTrader listener.
   */
  app.post("/api/broker-accounts/:id/register-as-provider", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });

    const account = await storage.getBrokerAccountById(req.params.id);
    if (!account || account.userId !== user.id) return res.status(404).json({ error: "Not found" });
    if (!API_PLATFORMS.has(account.platform.toLowerCase())) {
      return res.status(400).json({ error: "Only API-connected accounts can be signal providers" });
    }

    const b = req.body as Record<string, any>;
    const toList = (v: any) => Array.isArray(v) ? v
      : (v ? String(v).split(',').map((s: string) => s.trim()).filter(Boolean) : null);
    const meta = {
      strategyName:      b.strategyName ?? account.name,
      description:       b.description  ?? '',
      tradingStyle:      b.tradingStyle ?? 'intraday',
      primaryMarket:     b.primaryMarket ?? 'fx',
      // PRIVATE UNLESS ASKED FOR (2026-09-29). `!== false` meant "public unless you argue", which
      // is the wrong way round for a switch that shows one person's account to everybody.
      isPublic:          b.isPublic === true,
      requireApproval:   b.requireApproval === true,
      showOpenTrades:    b.showOpenTrades !== false,
      maxLotSize:        (b.maxLotSize != null && b.maxLotSize !== '') ? String(b.maxLotSize) : null,
      provMaxOpenTrades: b.provMaxOpenTrades ? parseInt(b.provMaxOpenTrades) : null,
      typicalSl:         b.typicalSl ? parseInt(b.typicalSl) : null,
      typicalTp:         b.typicalTp ? parseInt(b.typicalTp) : null,
      typicalSymbols:    toList(b.typicalSymbols),
      allowedSessions:   toList(b.allowedSessions),
      notifEmail:        b.notifEmail || null,
      notifPrefs:        b.notifPrefs ?? null,
    };

    // Already registered → refresh metadata (so editing strategy info sticks) and keep it active.
    const existing = await storage.getCopyMasterByBrokerAccountId(account.id);
    if (existing) {
      const updated = await storage.updateCopyMaster(existing.id, { ...meta, isActive: true } as any);
      return res.json({ master: updated ?? existing, created: false });
    }

    const master = await storage.createCopyMaster({
      userId:          user.id,
      brokerAccountId: account.id,
      sourceType:      account.platform.toLowerCase(),
      isActive:        true,
      ...meta,
    } as any);

    return res.status(201).json({ master, created: true });
  });

  /**
   * ONE SWITCH: "use this account in the copier."
   *
   * HIS INSTRUCTION, 2026-09-29: *"Can you add a button here that user can click to be listed in the
   * copier list of accounts that can be copied and also to enable that account to copy another in
   * copier. If that button is not enabled the account does not appear in copier."*
   *
   * So the one press does BOTH halves of that sentence:
   *   1. `broker_accounts.copy_enabled` - whether the copier offers this account AT ALL, on either
   *      side. That is the gate the switch was missing: `/api/copy/overview` filters its account
   *      list on it, so OFF removes the account from the "copy from" step AND the "copy into" step.
   *   2. the public `copy_masters` row - whether OTHER people can follow it in the marketplace,
   *      which is what this endpoint already did.
   *
   * ⚠ IT DOES NOT TEAR DOWN LINKS THAT ALREADY EXIST. Switching an account off hides it from the
   * setup form; relationships built on it keep mirroring. Ending one of those is Drop, in Connected
   * accounts. A visibility toggle that silently stopped live copying would be a far bigger action
   * than the button claims to be - and there would be nothing on screen saying it had happened.
   */
  app.post("/api/broker-accounts/:id/copy-listing", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    const account = await storage.getBrokerAccountById(req.params.id);
    if (!account || account.userId !== user.id) return res.status(404).json({ error: "Not found" });

    const enabled = req.body?.enabled !== false;
    const requireApproval = req.body?.requireApproval === true;
    let master = await storage.getCopyMasterByBrokerAccountId(account.id);

    // THE GATE IS SET FOR EVERY ACCOUNT, whatever it is connected by. It used to 400 here for
    // anything not API-connected, which would leave those rows permanently visible in the copier
    // with no switch able to reach them - his rule would hold for some of his accounts and not
    // others, which is worse than not having it.
    await storage.updateBrokerAccount(account.id, { copyEnabled: enabled });

    // THE MARKETPLACE HALF IS STILL API-ONLY, because the engine has to read the master's fills to
    // have anything to copy, and it can only do that over an API connection. A manual account
    // therefore gets the gate and no public listing - not an error.
    if (!API_PLATFORMS.has(account.platform.toLowerCase())) {
      return res.json({ enabled, listed: false, reason: "Only API-connected accounts can be followed by others" });
    }

    // ⚠ THIS BUTTON NO LONGER PUBLISHES ANYTHING (2026-09-29). It used to set `isPublic: true`, so
    // switching an account on for HIS OWN copier also showed it to every other user of the platform.
    //
    // HIS RULING: *"Every ctrader account added by a logged in user remains private by default until
    // the user sets it to public."* Turning on his own copier is not the user setting it to public,
    // so the two were one click and are now separate concerns: this button owns `copy_enabled`, and
    // `is_public` is left exactly as it is — untouched on an existing row, and private on a new one
    // by the column's own default.
    //
    // THERE IS DELIBERATELY NO PUBLISH BUTTON YET. His words in the same message: *"We will build
    // the components that enable other users to follow a public account later."*
    if (enabled) {
      if (master) {
        master = await storage.updateCopyMaster(master.id, { isActive: true, requireApproval });
      } else {
        master = await storage.createCopyMaster({
          userId: user.id, brokerAccountId: account.id, sourceType: account.platform.toLowerCase(),
          strategyName: account.name, description: '', tradingStyle: 'intraday', primaryMarket: 'fx',
          isPublic: false, requireApproval, showOpenTrades: true, isActive: true,
        });
      }
      return res.json({ enabled: true, master });
    }
    if (master) await storage.updateCopyMaster(master.id, { isActive: false });
    return res.json({ enabled: false });
  });

  /**
   * Register a connected broker account as a copy-trading FOLLOWER of a master.
   * Creates (or returns existing) copy_followers row linked to the broker account.
   * The follower account places the copied orders, so it must be connected with
   * trading access (cTrader OAuth). The engine picks it up via NOTIFY / 60s poll.
   */
  app.post("/api/broker-accounts/:id/register-as-follower", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });

    const account = await storage.getBrokerAccountById(req.params.id);
    if (!account || account.userId !== user.id) return res.status(404).json({ error: "Not found" });
    if (!API_PLATFORMS.has(account.platform.toLowerCase())) {
      return res.status(400).json({ error: "Only API-connected accounts can copy trades" });
    }

    const b = req.body as Record<string, any>;
    if (!b.masterId) return res.status(400).json({ error: "masterId is required" });

    const master = await storage.getCopyMasterById(b.masterId);
    if (!master) return res.status(404).json({ error: "Master not found" });
    // A follower can join a public master, or the user's own master (self-copy).
    if (!master.isPublic && master.userId !== user.id) {
      return res.status(403).json({ error: "This provider is not public" });
    }
    if ((master as any).brokerAccountId === account.id) {
      return res.status(400).json({ error: "An account cannot copy itself" });
    }

    // Idempotent — one follower row per (account, master)
    const existing = await storage.getCopyFollowerByBrokerAccountAndMaster(account.id, b.masterId);
    if (existing) return res.json({ follower: existing, created: false });

    const follower = await storage.createCopyFollower({
      userId:          user.id,
      brokerAccountId: account.id,
      masterId:        b.masterId,
      lotMode:         b.lotMode       || "mult",
      lotMultiplier:   b.lotMultiplier || "1.0",
      fixedLot:        b.fixedLot      ?? null,
      riskPercent:     b.riskPercent   || "1.0",
      direction:       b.direction     || "same",
      symbolWhitelist: b.symbolWhitelist ?? null,
      symbolBlacklist: b.symbolBlacklist ?? null,
      maxOpenTrades:   b.maxOpenTrades ?? 10,
      tradeDelaySec:   b.tradeDelaySec ?? 0,
      pauseInactive:   b.pauseInactive ?? true,
      pauseOnDD:       b.pauseOnDD ?? true,
      maxDdPercent:    b.maxDdPercent ?? null,
      maxDailyLoss:    b.maxDailyLoss ?? null,
      isActive:        master.requireApproval ? false : true,
      riskAccepted:    b.riskAccepted ?? false,
      deployedAt:      new Date(),
    } as any);

    // Notify both parties (self-copy uses /api/copy/self-copy and stays silent).
    const provName = master.strategyName || 'an account';
    notificationService.createNotification({
      userId: user.id, type: 'update',
      title:   master.requireApproval ? '⏳ Copy request sent' : '✅ Now copying',
      message: master.requireApproval
        ? `Your request to copy ${provName} was sent — awaiting the provider's approval.`
        : `You're now copying ${provName}. Trades will mirror in real time.`,
    }).catch(() => {});
    if (master.userId && master.userId !== user.id) {
      notificationService.createNotification({
        userId: master.userId, type: 'update',
        title:   master.requireApproval ? '🔔 New copy request' : '🔔 New follower',
        message: master.requireApproval
          ? `A trader requested to copy your account "${provName}" — approve them in your provider dashboard.`
          : `A trader started copying your account "${provName}".`,
      }).catch(() => {});
    }

    return res.status(201).json({
      follower, created: true,
      requiresApproval: master.requireApproval,
      message: master.requireApproval
        ? "Copy request submitted — awaiting provider approval"
        : "Copying — trades will mirror within seconds",
    });
  });

  /**
   * Self-copy: mirror one of the user's own accounts (source) onto another (target).
   * Creates/returns a private master for the source + a follower for the target.
   * Both carry broker_account_id (OAuth) — no legacy copy_accounts row. Idempotent.
   */
  app.post("/api/copy/self-copy", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });

    const b = req.body as Record<string, any>;
    const { sourceBrokerAccountId, targetBrokerAccountId } = b;
    if (!sourceBrokerAccountId || !targetBrokerAccountId) {
      return res.status(400).json({ error: "sourceBrokerAccountId and targetBrokerAccountId are required" });
    }
    if (sourceBrokerAccountId === targetBrokerAccountId) {
      return res.status(400).json({ error: "Source and target must be different accounts" });
    }

    const source = await storage.getBrokerAccountById(sourceBrokerAccountId);
    const target = await storage.getBrokerAccountById(targetBrokerAccountId);
    if (!source || source.userId !== user.id) return res.status(404).json({ error: "Source account not found" });
    if (!target || target.userId !== user.id) return res.status(404).json({ error: "Target account not found" });
    if (!API_PLATFORMS.has(source.platform.toLowerCase()) || !API_PLATFORMS.has(target.platform.toLowerCase())) {
      return res.status(400).json({ error: "Both accounts must be API-connected (OAuth)" });
    }

    // ── WHY THERE IS NO RING CHECK HERE ANY MORE ─────────────────────────────────────────────
    //
    // I ADDED ONE ON 2026-09-26 AND IT WAS WRONG. It refused to create B->A when A->B already
    // existed — it banned the ARRANGEMENT. He corrected it the next day: *"a master can be a slave
    // to a slave account and slave can be a master... I dint mean they can copy the same trade."*
    // The arrangement is fine; it is the TRADE that must not go round.
    //
    // HIS RULE, IN HIS WORDS: *"a trade can only be copied directly from the master which is the
    // origin. A slave that copied a trade from a master cannot act as a master for another slave
    // for the trade it copied. A master can only be copied if the trade originated from it."*
    //
    // So the rule lives where the TRADE is, not where the link is made:
    // `copy_platform/providers/ctrader.py` ignores any order carrying the copier's own mark, so a
    // copy is never copied again. That makes a ring harmless by construction — a trade takes one
    // hop and stops — and it leaves him free to wire the accounts however he likes.
    //
    // The only structural rule left here is the one he named: an account cannot copy itself.

    // 1. Private master from the source account (idempotent)
    let master = await storage.getCopyMasterByBrokerAccountId(source.id);
    if (!master) {
      master = await storage.createCopyMaster({
        userId:          user.id,
        brokerAccountId: source.id,
        sourceType:      source.platform.toLowerCase(),
        strategyName:    `${source.name} (self-copy)`,
        description:     'Self-copy source',
        tradingStyle:    'intraday',
        primaryMarket:   'fx',
        isPublic:        false,
        requireApproval: false,
        showOpenTrades:  false,
        isActive:        true,
      });
    }

    // 2. Follower from the target account (idempotent)
    let follower = await storage.getCopyFollowerByBrokerAccountAndMaster(target.id, master.id);
    if (!follower) {
      follower = await storage.createCopyFollower({
        userId:          user.id,
        brokerAccountId: target.id,
        masterId:        master.id,
        lotMode:         b.lotMode       || "mult",
        lotMultiplier:   b.lotMultiplier || "1.0",
        fixedLot:        b.fixedLot      ?? null,
        riskPercent:     b.riskPercent   || "1.0",
        direction:       b.direction     || "same",
        symbolWhitelist: b.symbolWhitelist ?? null,
        symbolBlacklist: b.symbolBlacklist ?? null,
        // The panel's "allowed sessions" choice. `sessionFilter` is the on/off switch the engine
        // reads first — without it an empty list and "all four sessions" are indistinguishable.
        sessionFilter:   b.sessionFilter ?? false,
        activeSessions:  b.activeSessions ?? null,
        maxOpenTrades:   b.maxOpenTrades ?? 10,
        tradeDelaySec:   b.tradeDelaySec ?? 0,
        pauseInactive:   b.pauseInactive ?? true,
        pauseOnDD:       b.pauseOnDD ?? true,
        maxDdPercent:    b.maxDdPercent ?? null,
        maxDailyLoss:    b.maxDailyLoss ?? null,
        isActive:        true,
        riskAccepted:    b.riskAccepted ?? true,
        deployedAt:      new Date(),
      } as any);
    } else {
      // AN EXISTING RELATIONSHIP IS UPDATED, not left alone. This was create-or-nothing, so once a
      // pair had been linked, changing the sizing, the drawdown, the instruments or the sessions
      // and pressing Start again did nothing at all — the panel said it had saved and the stored
      // settings never moved. Re-pressing Start is also how mirroring is resumed after a stop,
      // which is why isActive goes back to true here.
      // `droppedAt: null` IS LOAD-BEARING. Pressing Start on a pair he had dropped finds the retired
      // row (the lookup above matches on account + master and nothing else) and sets it live. Leaving
      // the mark on would make it copy trades while both lists still hid it - copying with nothing on
      // screen to say so, which is worse than the error this whole change fixes.
      const patch: Record<string, any> = { isActive: true, droppedAt: null };
      if (b.lotMode        !== undefined) patch.lotMode        = b.lotMode;
      if (b.lotMultiplier  !== undefined) patch.lotMultiplier  = b.lotMultiplier;
      if (b.fixedLot       !== undefined) patch.fixedLot       = b.fixedLot;
      if (b.riskPercent    !== undefined) patch.riskPercent    = b.riskPercent;
      if (b.maxDdPercent   !== undefined) patch.maxDdPercent   = b.maxDdPercent;
      if (b.symbolWhitelist !== undefined) patch.symbolWhitelist = b.symbolWhitelist;
      if (b.sessionFilter  !== undefined) patch.sessionFilter  = b.sessionFilter;
      if (b.activeSessions !== undefined) patch.activeSessions = b.activeSessions;
      if (b.riskAccepted   !== undefined) patch.riskAccepted   = b.riskAccepted;
      follower = (await storage.updateCopyFollower(follower.id, patch as any)) ?? follower;
    }

    return res.status(201).json({ master, follower, message: "Self-copy active — trades on the source mirror to the target." });
  });

  /** Provider approves a pending follower on one of their own masters. */
  app.post("/api/copy/followers/:id/approve", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    const follower = await storage.getCopyFollowerById(req.params.id);
    if (!follower || !follower.masterId) return res.status(404).json({ error: "Follower not found" });
    const master = await storage.getCopyMasterById(follower.masterId);
    if (!master || master.userId !== user.id) {
      return res.status(403).json({ error: "Only the provider can approve followers" });
    }
    const updated = await storage.updateCopyFollower(follower.id, { isActive: true });
    return res.json({ follower: updated, approved: true });
  });

  /**
   * A provider's support message — actually delivered.
   *
   * The studio's "Send message" button used to show *"Message sent to support — we'll reply within
   * one business day"* and do nothing at all: no request, no email, no stored record. Someone with a
   * payout problem was told help was coming and the message went nowhere. That is worse than a
   * control that visibly fails, because it fails while claiming success.
   *
   * It goes to the same Telegram admin chat the health watchdog already uses, so there is no new
   * delivery mechanism to keep alive. THE RESPONSE ONLY SAYS "sent" IF TELEGRAM ACCEPTED IT — the
   * whole point of this change is that the message on screen is true.
   */
  app.post("/api/copy/support-message", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    const message = String(req.body?.message ?? "").trim();
    if (!message) return res.status(400).json({ error: "Message is required" });
    if (message.length > 4000) return res.status(400).json({ error: "Message is too long (4000 characters max)" });

    const bot  = process.env.TELEGRAM_BOT_TOKEN || "";
    const chat = process.env.WATCHDOG_CHAT_ID || process.env.TELEGRAM_CHAT_ID || "";
    if (!bot || !chat) {
      return res.status(503).json({ error: "Support messaging is not configured — please email us instead." });
    }
    try {
      const r = await fetch(`https://api.telegram.org/bot${bot}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chat,
          text: `📩 SUPPORT MESSAGE\nFrom: ${user.id}\n\n${message}`,
        }),
      });
      if (!r.ok) return res.status(502).json({ error: "Could not reach support just now — please try again." });
      return res.json({ sent: true });
    } catch {
      return res.status(502).json({ error: "Could not reach support just now — please try again." });
    }
  });

  /**
   * Provider DECLINES a pending follower on their own master.
   *
   * THE STUDIO'S DECLINE BUTTON USED TO CALL `DELETE /api/copy/followers/:id`, and that endpoint
   * asks "does this follower row belong to YOU?" — which is right for a follower cancelling their
   * own subscription, and wrong here: the row belongs to the person asking to follow. So Accept
   * (which checks master ownership) worked and Decline, sitting right beside it, returned 403 for
   * every real third-party request. It looked fine only because the sole followers in existence
   * were his own rows.
   *
   * Loosening the DELETE route would have been the wrong fix — it would let a provider delete a
   * follower's own record. This is the mirror image of approve: same ownership question, opposite
   * answer.
   */
  app.post("/api/copy/followers/:id/decline", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    const follower = await storage.getCopyFollowerById(req.params.id);
    if (!follower || !follower.masterId) return res.status(404).json({ error: "Follower not found" });
    const master = await storage.getCopyMasterById(follower.masterId);
    if (!master || master.userId !== user.id) {
      return res.status(403).json({ error: "Only the provider can decline followers" });
    }
    // RETIRED, NOT DELETED (changed 2026-09-29). This deleted the row, and the comment here explained
    // why: "a pending request IS an inactive row, so deactivating it would leave it in the queue
    // forever and the button would appear to do nothing."
    //
    // That reasoning was right and is now obsolete, because a retired row is a THIRD state rather
    // than just an inactive one: the pending queue excludes anything carrying `dropped_at`, so
    // marking it does take it out of the queue.
    //
    // It also had the SAME DEFECT AS DROP, and would have failed the same way. The engine writes a
    // "not copied" audit line for every linked relationship each time the master trades, pending ones
    // included (`copy_platform/dispatcher.py`), so as soon as the provider traded once, a pending
    // request had audit rows pointing at it and the database refused to delete it - 500, every time.
    await storage.updateCopyFollower(follower.id, { isActive: false, droppedAt: new Date() } as any);
    return res.json({ declined: true });
  });

  /**
   * Follow a Telegram signal channel onto one of your connected accounts.
   * Creates a telegram master (the channel) + its parser config + a follower
   * (your account). No phone / api_hash — the platform copy-bot (added as an
   * admin to the channel) reads posts. Lot size defaults to fixed (Telegram
   * signals carry no volume).
   */
  app.post("/api/copy/telegram-follow", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    const b = req.body as Record<string, any>;
    if (!b.brokerAccountId) return res.status(400).json({ error: "Select the account to copy onto" });
    if (!b.channel) return res.status(400).json({ error: "Channel is required" });

    const account = await storage.getBrokerAccountById(b.brokerAccountId);
    if (!account || account.userId !== user.id) return res.status(404).json({ error: "Account not found" });
    if (!API_PLATFORMS.has(account.platform.toLowerCase())) {
      return res.status(400).json({ error: "The copy-onto account must be API-connected (e.g. cTrader)" });
    }

    // Normalize: accept @name, t.me/name, https://t.me/name, t.me/c/<id> (private)
    // or a raw -100… numeric id. The engine routes by @username (public) or chat id
    // (private) — never an invite link.
    let channel = String(b.channel || "").trim()
      .replace(/^https?:\/\//i, "").replace(/^t\.me\//i, "").replace(/^@/, "");
    const cMatch = channel.match(/^c\/(\d+)/);          // t.me/c/1234567890/.. → private chat id
    if (cMatch) channel = "-100" + cMatch[1];
    else channel = channel.replace(/\/.*$/, "");        // drop any trailing /path on public links
    if (!channel) return res.status(400).json({ error: "Channel is required" });

    // Dedup: re-following the same channel onto the same account must NOT spawn a
    // second master/follower (that would mirror every signal twice). Reuse any
    // existing active telegram master for this user+channel.
    const existing = await pool.query(
      `SELECT cm.id FROM copy_masters cm
         JOIN telegram_signal_sources ts ON ts.master_id = cm.id
        WHERE cm.user_id = $1 AND cm.source_type = 'telegram'
          AND lower(ts.channel_name) = lower($2) AND cm.is_active = true
        LIMIT 1`,
      [user.id, channel],
    );
    const master = existing.rows[0]
      ? await storage.getCopyMasterById(existing.rows[0].id)
      : await storage.createCopyMaster({
          userId: user.id, sourceType: "telegram",
          strategyName: b.strategyName || `@${channel}`, description: b.description || `Telegram channel @${channel}`,
          tradingStyle: "signals", primaryMarket: b.primaryMarket || "mixed",
          isPublic: b.isPublic === true, requireApproval: false, showOpenTrades: false, isActive: true,
        });
    if (!master) return res.status(500).json({ error: "Could not create master" });

    await storage.upsertTelegramSource({
      masterId: master.id, channelName: channel, channelType: b.channelType || "public_channel",
      entryKeyword: b.entryKeyword || null, slKeyword: b.slKeyword || null,
      tpKeyword: b.tpKeyword || null, symbolKeyword: b.symbolKeyword || null,
      executeNoSl: b.executeNoSl === true, executeNoTp: b.executeNoTp !== false,
      useFirstTpOnly: b.useFirstTpOnly !== false, autoUpdate: b.autoUpdate === true, isActive: true,
    } as any);

    const followerCfg = {
      userId: user.id, brokerAccountId: account.id, masterId: master.id,
      // Telegram signals carry no master volume, so 'mult' mode resolves to 0 lots and the
      // engine silently skips every trade. Force fixed/risk — never multiplier.
      lotMode: (b.lotMode && b.lotMode !== "mult") ? b.lotMode : "fixed", lotMultiplier: b.lotMultiplier || "1.0",
      fixedLot: b.fixedLot ?? "0.01", riskPercent: b.riskPercent || "1.0", direction: b.direction || "same",
      // Clears a previous drop — this config is reused to UPDATE an existing row (see dupFollower
      // below), so re-following a channel he had dropped must un-retire it or it would mirror
      // invisibly.
      droppedAt: null,
      symbolWhitelist: b.symbolWhitelist ?? null, symbolBlacklist: b.symbolBlacklist ?? null,
      maxOpenTrades: b.maxOpenTrades ?? 10, tradeDelaySec: b.tradeDelaySec ?? 0,
      pauseInactive: b.pauseInactive ?? true, pauseOnDD: b.pauseOnDD ?? true,
      maxDdPercent: b.maxDdPercent ?? null, maxDailyLoss: b.maxDailyLoss ?? null,
      isActive: true, riskAccepted: b.riskAccepted ?? true, deployedAt: new Date(),
    };
    const dupFollower = await pool.query(
      `SELECT id FROM copy_followers WHERE master_id = $1 AND broker_account_id = $2 LIMIT 1`,
      [master.id, account.id],
    );
    const follower = dupFollower.rows[0]
      ? await storage.updateCopyFollower(dupFollower.rows[0].id, followerCfg as any)
      : await storage.createCopyFollower(followerCfg as any);

    // Wake the copy engine immediately (the relay path already does this) instead of the 60s poll.
    await pool.query("SELECT pg_notify('copy_change', 'telegram-follow')").catch(() => {});

    const botConfigured = !!process.env.TELEGRAM_COPY_BOT_TOKEN;
    notificationService.createNotification({
      userId: user.id, type: "update",
      title: botConfigured ? "Telegram copy active" : "Telegram copy saved — bot not configured",
      message: botConfigured
        ? `Add the copy-bot as an admin to @${channel} — its signals will mirror to ${account.name || "your account"}.`
        : `Saved, but the server's copy-bot isn't configured yet (TELEGRAM_COPY_BOT_TOKEN), so signals won't mirror until an admin sets it up.`,
    }).catch(() => {});

    return res.status(201).json({
      master, follower, botConfigured,
      message: botConfigured
        ? `Add our copy-bot as an admin to @${channel}, and its signals will mirror to your account.`
        : `Saved. ⚠ The copy-bot isn't set up on the server yet — signals won't mirror until TELEGRAM_COPY_BOT_TOKEN is configured, then add the bot as an admin to @${channel}.`,
    });
  });

  // ── Telegram USER-SESSION relay (advanced, opt-in) ────────────────────────────
  // Lets a user authorize their OWN Telegram account to copy channels the bot can't be
  // admin of. The OTP steps proxy to copy_platform/tg_login.py (Telethon).
  app.post("/api/copy/telegram-relay/start", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    const phone = String(req.body?.phone || "").trim();
    if (!phone) return res.status(400).json({ error: "Phone number is required" });
    const ins = await pool.query(
      `INSERT INTO telegram_user_sessions (user_id, phone_number, status, is_active)
       VALUES ($1, $2, 'pending', false) RETURNING id`, [user.id, phone]);
    const sessionId = ins.rows[0].id;
    const r = await runTgLogin({ cmd: "send", sessionId });
    if (!r.ok) return res.status(400).json({ error: r.error || "Could not send code", sessionId });
    return res.json({ sessionId, status: r.status });   // code_sent
  });

  app.post("/api/copy/telegram-relay/verify", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    const { sessionId, code } = req.body || {};
    if (!sessionId || !code) return res.status(400).json({ error: "sessionId and code are required" });
    const own = await pool.query(`SELECT user_id FROM telegram_user_sessions WHERE id = $1`, [sessionId]);
    if (!own.rows[0] || own.rows[0].user_id !== user.id) return res.status(404).json({ error: "Session not found" });
    const r = await runTgLogin({ cmd: "verify", sessionId, code: String(code) });
    if (!r.ok) return res.status(400).json({ error: r.error || "Verification failed" });
    return res.json({ status: r.status });   // active | password_needed
  });

  app.post("/api/copy/telegram-relay/password", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    const { sessionId, password } = req.body || {};
    if (!sessionId || !password) return res.status(400).json({ error: "sessionId and password are required" });
    const own = await pool.query(`SELECT user_id FROM telegram_user_sessions WHERE id = $1`, [sessionId]);
    if (!own.rows[0] || own.rows[0].user_id !== user.id) return res.status(404).json({ error: "Session not found" });
    const r = await runTgLogin({ cmd: "password", sessionId, password: String(password) });
    if (!r.ok) return res.status(400).json({ error: r.error || "2FA failed" });
    return res.json({ status: r.status });
  });

  app.get("/api/copy/telegram-relay/:sessionId", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    const q = await pool.query(
      `SELECT status, is_active, last_error FROM telegram_user_sessions WHERE id = $1 AND user_id = $2`,
      [req.params.sessionId, user.id]);
    if (!q.rows[0]) return res.status(404).json({ error: "Session not found" });
    return res.json({ status: q.rows[0].status, isActive: q.rows[0].is_active, lastError: q.rows[0].last_error });
  });

  app.post("/api/copy/telegram-relay/follow", async (req: Request, res: Response) => {
    const user = await verifyToken(req.headers.authorization);
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    const b = req.body as Record<string, any>;
    if (!b.sessionId || !b.brokerAccountId || !b.channel) {
      return res.status(400).json({ error: "sessionId, brokerAccountId and channel are required" });
    }
    const sess = await pool.query(`SELECT user_id, is_active FROM telegram_user_sessions WHERE id = $1`, [b.sessionId]);
    if (!sess.rows[0] || sess.rows[0].user_id !== user.id) return res.status(404).json({ error: "Session not found" });
    if (!sess.rows[0].is_active) return res.status(400).json({ error: "Authorize your Telegram account first" });

    const account = await storage.getBrokerAccountById(b.brokerAccountId);
    if (!account || account.userId !== user.id) return res.status(404).json({ error: "Account not found" });
    if (!API_PLATFORMS.has(account.platform.toLowerCase())) {
      return res.status(400).json({ error: "The copy-onto account must be API-connected (e.g. cTrader)" });
    }

    let channel = String(b.channel).trim()
      .replace(/^https?:\/\//i, "").replace(/^t\.me\//i, "").replace(/^@/, "");
    const cMatch = channel.match(/^c\/(\d+)/);
    if (cMatch) channel = "-100" + cMatch[1];
    else channel = channel.replace(/\/.*$/, "");
    if (!channel) return res.status(400).json({ error: "Channel is required" });

    const master = await storage.createCopyMaster({
      userId: user.id, sourceType: "telegram_user",
      strategyName: b.strategyName || `TG ${channel}`, description: `Telegram (my account) ${channel}`,
      tradingStyle: "signals", primaryMarket: "mixed",
      isPublic: false, requireApproval: false, showOpenTrades: false, isActive: true,
    });
    await storage.upsertTelegramSource({
      masterId: master.id, channelName: channel, channelType: b.channelType || "private_channel",
      entryKeyword: b.entryKeyword || null, slKeyword: b.slKeyword || null,
      tpKeyword: b.tpKeyword || null, symbolKeyword: b.symbolKeyword || null,
      executeNoSl: b.executeNoSl === true, executeNoTp: b.executeNoTp !== false,
      useFirstTpOnly: b.useFirstTpOnly !== false, autoUpdate: false, isActive: true,
    } as any);
    const follower = await storage.createCopyFollower({
      userId: user.id, brokerAccountId: account.id, masterId: master.id,
      // Telegram signals carry no master volume — 'mult' → 0 lots → silent skip. Force fixed/risk.
      lotMode: (b.lotMode && b.lotMode !== "mult") ? b.lotMode : "fixed", lotMultiplier: b.lotMultiplier || "1.0", fixedLot: b.fixedLot ?? "0.01",
      riskPercent: b.riskPercent || "1.0", direction: b.direction || "same",
      maxOpenTrades: b.maxOpenTrades ?? 10, tradeDelaySec: b.tradeDelaySec ?? 0,
      pauseInactive: false, pauseOnDD: b.pauseOnDD ?? true,
      maxDdPercent: b.maxDdPercent ?? null, maxDailyLoss: b.maxDailyLoss ?? null,
      isActive: true, riskAccepted: b.riskAccepted ?? true, deployedAt: new Date(),
    } as any);
    await pool.query("SELECT pg_notify('copy_change', '')").catch(() => {});

    notificationService.createNotification({
      userId: user.id, type: "update",
      title: "Telegram relay active",
      message: `Relaying ${channel} from your Telegram account to ${account.name || "your account"}.`,
    }).catch(() => {});

    return res.status(201).json({ master, follower, account });
  });

  // ── Auth: registration setup (idempotent) ────────────────────────────────────
  // Called by the client after every sign-in/sign-up.
  // On the FIRST call for a given user, a profile is created with a role assigned
  // atomically. On every subsequent call the existing role is returned unchanged —
  // an admin can never be demoted by logging in again.
  //
  // Role assignment priority (first match wins):
  //   1. ADMIN_EMAIL env var — explicit, zero race condition.
  //   2. Atomic DB check: if no admin exists yet → first registrant becomes admin.
  //   3. Everyone else → 'user'.
  // Latches true the first time any administrator is seen, so the "nobody is admin" recovery costs
  // at most ONE locked count per process instead of one per login. Deliberately one-way: it can
  // only ever stop the recovery firing, never start it, which is the safe direction for a rule that
  // hands out admin. A restart re-checks.
  let adminExists = false;

  // ── Local admin login (fallback when Supabase is not configured) ────────────
  app.post("/api/auth/local-login", async (req: Request, res: Response) => {
    const adminEmail  = process.env.ADMIN_EMAIL;
    const adminSecret = process.env.ADMIN_SECRET;
    if (!adminEmail || !adminSecret) {
      return res.status(503).json({ error: 'Local auth not configured' });
    }
    const { email, password } = req.body as { email?: string; password?: string };
    if (!email || !password) {
      return res.status(400).json({ error: 'email and password are required' });
    }
    if (email.toLowerCase() !== adminEmail.toLowerCase() || password !== adminSecret) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    return res.json({ token: adminSecret, role: 'admin', email: adminEmail });
  });

  app.post("/api/auth/setup", async (req: Request, res: Response) => {
    const authUser = await verifyToken(req.headers.authorization);
    if (!authUser) {
      console.warn('[Auth/setup] Unauthorized request', {
        hasAuthHeader: Boolean(req.headers.authorization),
        authPrefix: req.headers.authorization?.slice(0, 20) ?? null,
      });
      return res.status(401).json({ error: "Unauthorized" });
    }

    try {
      console.log('[Auth/setup] start', { id: authUser.id, email: authUser.email ?? null });
      // ── 1. Check if this user already has a profile ───────────────────────
      const existing = await db
        .select({ role: userProfiles.role })
        .from(userProfiles)
        .where(eq(userProfiles.id, authUser.id))
        .limit(1);

      if (existing.length > 0) {
        let existingRole = existing[0].role as 'admin' | 'user';
        // ── CAN THIS ACCOUNT BE ADMIN? (rewritten 2026-11-08) ─────────────────────────────────
        // THE DEFECT THIS FIXES. Only ONE rule used to run here: "promote if the email matches
        // ADMIN_EMAIL". Production did not have ADMIN_EMAIL set, so henryantipas@gmail.com sat on
        // `role: 'user'` through every single login while /admin answered 403 — and there was no
        // other way back in, because the app's OTHER rule ("if nobody is admin, let someone become
        // admin") ran for brand-NEW profiles only. The 02 Nov migration emptied the database;
        // profiles came back and the admin row did not, which is exactly the state that rule exists
        // for, and it was unreachable.
        //
        // `decideRole` now answers both, in one place that has tests (`lib/adminRole.ts`).
        //
        // ⚠ AND IT MUST NOT COST A ROW LOCK ON EVERY LOGIN. A first version of this took a
        // `SELECT … FOR UPDATE` transaction on every single sign-in, which would have serialised
        // logins behind a lock — a real regression on a path that is already carrying +0.25s from
        // `verifyToken`. `adminExists` latches the moment any administrator is seen, so the count
        // runs at most once per process and never again. The latch only ever makes the recovery
        // LESS likely to fire, which is the safe direction for a rule that grants admin: if the
        // last admin were deleted while the process ran, recovery waits for a restart rather than
        // arming itself behind our back.
        const base = {
          email:      authUser.email,
          adminEmail: process.env.ADMIN_EMAIL,
          existingRole,
        };
        let decision = decideRole({ ...base, adminCount: 1 });   // 1 = "an admin exists"
        if (!decision.promoted && existingRole !== 'admin' && !adminExists) {
          // The only rule left is the recovery, and that one genuinely needs the count. Read it in
          // the SAME transaction as the write, under `FOR UPDATE`, so two simultaneous sign-ins
          // cannot both see zero and both become admin.
          decision = await db.transaction(async (tx) => {
            const counted = await tx.execute(
              drizzleSql`SELECT COUNT(*)::int AS cnt FROM user_profiles WHERE role = 'admin' FOR UPDATE`
            );
            const adminCount = Number((counted.rows?.[0] as any)?.cnt ?? 0);
            if (adminCount > 0) adminExists = true;
            const d = decideRole({ ...base, adminCount });
            if (d.promoted) {
              await tx.update(userProfiles).set({ role: d.role }).where(eq(userProfiles.id, authUser.id));
            }
            return d;
          });
        } else if (decision.promoted) {
          // The named-admin promotion is deterministic — no count, no race, no lock needed.
          await db.update(userProfiles).set({ role: decision.role }).where(eq(userProfiles.id, authUser.id));
        }
        if (decision.role === 'admin') adminExists = true;
        if (decision.promoted) {
          existingRole = decision.role;
          // ⚠ A PROMOTION IS A SECURITY EVENT AND IS NEVER SILENT. The log says which rule fired,
          // and the admins get a notification — so a `bootstrap` promotion (the only rule that can
          // hand admin to someone nobody named) cannot happen unnoticed.
          console.warn('[Auth/setup] PROMOTED existing profile —', describeDecision(decision),
                       { id: authUser.id, email: authUser.email ?? null });
          createAdminNotification({
            category: 'signup',
            title: 'An account was promoted to admin',
            body: `${authUser.email || 'Unknown email'} — ${describeDecision(decision)}`,
            meta: { userId: authUser.id, email: authUser.email ?? null, reason: decision.reason },
          }).catch(() => {});
        }
        console.log('[Auth/setup] existing profile found', { id: authUser.id, role: existingRole });
        // Sync Supabase app_metadata so the client JWT stays accurate: ONLY WHEN IT IS WRONG
        // (2026-09-15). This ran on EVERY login, a round trip to Supabase the sign-in waits on.
        // `authUser` came from Supabase a moment ago, so its app_metadata is the current value.
        if (supabaseAdmin && authUser.app_metadata?.role !== existingRole) {
          await supabaseAdmin.auth.admin.updateUserById(authUser.id, {
            app_metadata: { role: existingRole },
          });
        }
        return res.json({ role: existingRole });
      }

      // ── 2. New user — determine role atomically ───────────────────────────
      // ⚠ THE SAME `decideRole` AS THE EXISTING-PROFILE BRANCH ABOVE, deliberately. This path used
      // to carry its own copy of the rule, and that is how the two drifted apart in the first
      // place: the new-user copy knew about "nobody is admin yet" and the existing-profile copy did
      // not, which is what locked the admin out with no way back. Two implementations of one
      // security rule cannot be kept in step, and the drift is silent.
      const email = authUser.email ?? '';
      const newDecision = await db.transaction(async (tx) => {
        const countResult = await tx.execute(
          drizzleSql`SELECT COUNT(*)::int AS cnt FROM user_profiles WHERE role = 'admin' FOR UPDATE`
        );
        const adminCount = Number((countResult.rows?.[0] as any)?.cnt ?? 0);
        if (adminCount > 0) adminExists = true;
        console.log('[Auth/setup] admin count', { adminCount });
        return decideRole({
          email,
          adminEmail:   process.env.ADMIN_EMAIL,
          existingRole: null,          // brand-new profile
          adminCount,
        });
      });
      const assignedRole: 'admin' | 'user' = newDecision.role;
      if (assignedRole === 'admin') {
        adminExists = true;
        console.warn('[Auth/setup] NEW profile is admin —', describeDecision(newDecision),
                     { id: authUser.id, email });
      }

      // ── 3. Insert the profile ─────────────────────────────────────────────
      // Get client IP for geolocation auto-fill
      const forwardedFor = req.headers['x-forwarded-for'];
      const xff = Array.isArray(forwardedFor) ? forwardedFor[0] : (forwardedFor || '');
      const realIp = req.headers['x-real-ip'];
      const realIpStr = Array.isArray(realIp) ? realIp[0] : (realIp || '');
      const clientIp = xff.split(',')[0]?.trim() 
        || realIpStr
        || req.socket?.remoteAddress 
        || 'unknown';
      
      let countryCode: string | null = null;
      if (clientIp !== 'unknown' && clientIp !== '::1' && clientIp !== '127.0.0.1') {
        const { autoFillUserCountry } = await import('./services/geolocation');
        const filled = await autoFillUserCountry(authUser.id, clientIp);
        if (filled) {
          const { getCountryFromIp } = await import('./services/geolocation');
          const geo = await getCountryFromIp(clientIp);
          if (geo) countryCode = geo.countryCode;
        }
      }
      
      console.log('[Auth/setup] inserting profile', { id: authUser.id, email, role: assignedRole, country: countryCode });
      await db.insert(userProfiles).values({
        id:    authUser.id,
        email,
        role:  assignedRole,
        ...(countryCode && { country: countryCode }),
      });

      // ── 4. Sync role to Supabase app_metadata so the client JWT is correct ─
      if (supabaseAdmin) {
        await supabaseAdmin.auth.admin.updateUserById(authUser.id, {
          app_metadata: { role: assignedRole },
        });
      }

      if (assignedRole === 'user') {
        createAdminNotification({
          category: 'signup',
          title: 'New user signed up',
          body: `${email || 'Unknown email'} just created an account.`,
          meta: { userId: authUser.id, email },
        }).catch(() => {});
      }

      console.log('[Auth/setup] success', { id: authUser.id, role: assignedRole });
      return res.json({
        role: assignedRole,
        ...(assignedRole === 'admin' ? { message: 'Admin role granted.' } : {}),
      });
    } catch (err: any) {
      console.error('[Auth/setup] failed', {
        id: authUser.id,
        email: authUser.email ?? null,
        message: err?.message ?? String(err),
        stack: err?.stack ?? null,
      });
      return res.status(500).json({ error: err.message });
    }
  });

  // ── Admin middleware ──────────────────────────────────────────────────────────
  // Reads role from the DB — never from the JWT — so stale or manipulated tokens
  // cannot escalate privileges.
  // ── Log admin access (fire-and-forget) ───────────────────────────────────────
  function logAdminAccess(userId: string, email: string, ip: string) {
    geolocateIp(ip).then(geo => {
      db.insert(adminAccessLogs).values({
        userId, email, ip,
        country:     geo?.country     ?? null,
        countryCode: geo?.countryCode ?? null,
        region:      geo?.region      ?? null,
        city:        geo?.city        ?? null,
        isp:         geo?.isp         ?? null,
      }).catch(() => {});
    }).catch(() => {});
  }

  async function requireAdmin(req: Request, res: Response, next: NextFunction) {
    // Option 1: ADMIN_SECRET bypass — accepts both X-Admin-Secret header and
    // Bearer <adminSecret> token (so local-login clients work without Supabase)
    const adminSecret = process.env.ADMIN_SECRET;
    const bearerToken = req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.slice(7)
      : null;
    if (
      adminSecret &&
      (
        req.headers['x-admin-secret'] === adminSecret ||
        (!supabaseAdmin && bearerToken === adminSecret)
      )
    ) {
      const adminUser = { id: 'admin', email: process.env.ADMIN_EMAIL ?? 'admin@local' };
      (req as any).adminUser = adminUser;
      logAdminAccess(adminUser.id, adminUser.email, getClientIp(req));
      return next();
    }

    // Option 2: Supabase JWT
    const authUser = await verifyToken(req.headers.authorization);
    if (!authUser) return res.status(401).json({ error: "Unauthorized" });

    const profile = await db
      .select({ role: userProfiles.role })
      .from(userProfiles)
      .where(eq(userProfiles.id, authUser.id))
      .limit(1);

    if (!profile.length || profile[0].role !== 'admin') {
      // ⚠ SAY WHY, HERE, WHERE IT ACTUALLY BITES. `logServiceStatus()` already reports
      // "Admin login (ADMIN_EMAIL + ADMIN_SECRET)" as MISSING and it does run — but only ONCE at
      // boot (`index.prod.ts:53`), and the container log rolls past it within hours. So the one
      // clue to a locked-out administrator was invisible exactly when someone needed it: production
      // answered 403 to henryantipas@gmail.com with nothing anywhere explaining that the setting
      // which would have let him in was simply absent.
      //
      // ⚠ THE LOG ONLY — never the response body. Telling a caller which settings are unset is
      // information disclosure, and this endpoint answers unauthenticated requests too.
      if (!process.env.ADMIN_EMAIL?.trim()) {
        console.warn('[Admin] refused a signed-in account and ADMIN_EMAIL is NOT SET — nothing can '
                   + 'promote anyone while no administrator exists. Set ADMIN_EMAIL and sign in again.',
                     { id: authUser.id, email: authUser.email ?? null,
                       storedRole: profile[0]?.role ?? 'no profile' });
      }
      return res.status(403).json({ error: "Forbidden — admins only" });
    }

    (req as any).adminUser = authUser;
    logAdminAccess(authUser.id, authUser.email ?? '', getClientIp(req));
    next();
  }

  // ── Admin: list all users ─────────────────────────────────────────────────────
  app.get("/api/admin/users", requireAdmin, async (_req: Request, res: Response) => {
    try {
      const [supabaseResult, dbProfiles, recentAccessLogs] = await Promise.all([
        supabaseAdmin
          ? supabaseAdmin.auth.admin.listUsers({ perPage: 1000 })
          : Promise.resolve({ data: { users: [] }, error: null } as any),
        db.select().from(userProfiles),
        db.select().from(adminAccessLogs),
      ]);

      if (supabaseResult?.error) return res.status(500).json({ error: supabaseResult.error.message });

      const safeProfiles = Array.isArray(dbProfiles) ? dbProfiles : [];
      const safeAccessLogs = Array.isArray(recentAccessLogs) ? recentAccessLogs : [];
      const profileMap = new Map(safeProfiles.map((p: any) => [p.id, p]));
      const countryBackfillMap = new Map<string, string>();
      for (const log of safeAccessLogs) {
        // BOTH are nullable on the row, and `userId` was being used as a Map key BEFORE anything
        // checked it — so a log line with no user could seed a `null` key into a Map<string,string>.
        if (log.userId && log.country && !countryBackfillMap.has(log.userId)) {
          countryBackfillMap.set(log.userId, log.country);
        }
      }

      const supabaseUsers = Array.isArray(supabaseResult?.data?.users) ? supabaseResult.data.users : [];
      const dbOnlyUsers = safeProfiles
        .filter(p => !supabaseUsers.some((u: any) => u.id === p.id))
        .map(p => ({
          id: p.id,
          email: '',
          user_metadata: {},
          created_at: null,
          last_sign_in_at: null,
        }));

      const result = [...supabaseUsers, ...dbOnlyUsers].map((u: any) => {
        const profile = profileMap.get(u.id);
        const country = profile?.country || countryBackfillMap.get(u.id) || '';
        return {
          id:              u.id,
          email:           u.email ?? '',
          full_name:       u.user_metadata?.full_name ?? '',
          role:            profile?.role ?? 'user',
          country,
          plan:            profile?.plan ?? 'Free',
          status:          profile?.status ?? 'Active',
          win_rate:        profile?.winRate ?? '',
          created_at:      u.created_at,
          last_sign_in_at: u.last_sign_in_at ?? null,
        };
      });

      return res.json(result);
    } catch (err: any) {
      const message = err?.message ?? String(err);
      if (message.includes("desc")) {
        console.error("[Admin/users] ORDER BY error detected:", err);
      }
      if (message.includes("syntax error")) {
        console.error("[Admin/users] SQL syntax issue:", err);
      }
      console.error("[Admin/users] Failed to load users", {
        message,
        stack: err?.stack ?? null,
        raw: err,
      });
      return res.status(500).json({
        error: "Admin users query failed",
        detail: message,
      });
    }
  });

  // ── Admin: update trader profile (plan, status, country, win_rate) ─────────────
  app.patch("/api/admin/users/:userId/profile", requireAdmin, async (req: Request, res: Response) => {
    const { userId } = req.params;
    const { country, plan, status, win_rate, subscriptionStatus, journalAccessDays } = req.body as Record<string, string>;
    const allowed = ['Free', 'Pro', 'Enterprise'];
    const allowedStatus = ['Active', 'Inactive', 'Banned'];
    if (plan && !allowed.includes(plan)) return res.status(400).json({ error: 'Invalid plan' });
    if (status && !allowedStatus.includes(status)) return res.status(400).json({ error: 'Invalid status' });
    try {
      if (journalAccessDays) {
        const days = Math.max(1, Math.min(3650, parseInt(journalAccessDays, 10) || 0));
        await db.update(userProfiles)
          .set({
            journalAccessEndsAt: drizzleSql`NOW() + (${days} || ' days')::interval`,
            journalAccessGrantedBy: ((req as any).adminUser?.id ?? 'admin') as any,
          } as any)
          .where(eq(userProfiles.id, userId));
      }
      await db.update(userProfiles)
        .set({
          ...(country !== undefined && { country }),
          ...(plan    !== undefined && { plan }),
          ...(status  !== undefined && { status }),
          ...(subscriptionStatus !== undefined && { subscriptionStatus }),
          ...(win_rate !== undefined && { winRate: win_rate }),
        })
        .where(eq(userProfiles.id, userId));
      return res.json({ ok: true });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/me/entitlement", async (req, res) => {
    const auth = await requireAuth(req, res);
    if (!auth) return;
    try {
      const stripeConfigured = Boolean(process.env.STRIPE_SECRET_KEY && process.env.VITE_STRIPE_PRICE_ID);
      const { rows } = await pool.query(
        `SELECT subscription_status, subscription_ends_at, journal_access_ends_at, journal_access_granted_by
         FROM user_profiles WHERE id = $1 LIMIT 1`,
        [auth.id],
      );
      const p = rows[0] || {};
      const now = Date.now();
      const subEnds = p.subscription_ends_at ? new Date(p.subscription_ends_at).getTime() : null;
      const journalEnds = p.journal_access_ends_at ? new Date(p.journal_access_ends_at).getTime() : null;
      const paidAccess = Boolean(
        (p.subscription_status && p.subscription_status !== 'free' && (!subEnds || subEnds > now)) ||
        (journalEnds && journalEnds > now)
      );
      res.json({
        subscriptionStatus: p.subscription_status ?? 'free',
        subscriptionEndsAt: p.subscription_ends_at ?? null,
        journalAccessEndsAt: p.journal_access_ends_at ?? null,
        journalAccessGrantedBy: p.journal_access_granted_by ?? null,
        stripeConfigured,
        hasJournalAccess: stripeConfigured ? paidAccess : true,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Admin: overview stats ─────────────────────────────────────────────────────
  app.get("/api/admin/stats", requireAdmin, async (_req: Request, res: Response) => {
    try {
      const now = new Date();
      const currentMonth = now.getMonth();
      const currentYear = now.getFullYear();

      const adminIpSet = await getAllAdminIps();
      const adminIpList = [...adminIpSet];

      // Build visitor query via pool.query so we can safely bind a text[] parameter
      const visitorSql = adminIpList.length > 0
        ? `SELECT date_trunc('month', viewed_at) AS month,
                  COUNT(DISTINCT session_id)     AS unique_visitors,
                  AVG(duration_seconds)          AS avg_duration
           FROM page_views
           WHERE viewed_at >= NOW() - INTERVAL '3 months'
             AND (ip_address IS NULL OR ip_address != ALL($1::text[]))
           GROUP BY month ORDER BY month DESC`
        : `SELECT date_trunc('month', viewed_at) AS month,
                  COUNT(DISTINCT session_id)     AS unique_visitors,
                  AVG(duration_seconds)          AS avg_duration
           FROM page_views
           WHERE viewed_at >= NOW() - INTERVAL '3 months'
           GROUP BY month ORDER BY month DESC`;
      const visitorParams = adminIpList.length > 0 ? [adminIpList] : [];

      // Fetch user list — from Supabase if available, else local user_profiles table
      const [supabaseResult, allPosts, roleProfiles, visitorResult] = await Promise.all([
        supabaseAdmin
          ? supabaseAdmin.auth.admin.listUsers({ perPage: 1000 })
          : Promise.resolve({ data: { users: [] as any[] }, error: null }),
        storage.getBlogPosts(),
        db.select({ role: userProfiles.role }).from(userProfiles),
        pool.query(visitorSql, visitorParams),
      ]);

      if (supabaseResult.error) return res.status(500).json({ error: supabaseResult.error.message });

      // In local-auth mode pull user count from user_profiles instead
      const users = supabaseAdmin
        ? supabaseResult.data.users
        : roleProfiles.map((p, i) => ({ id: `local-${i}`, created_at: new Date().toISOString(), user_metadata: {}, email: '' }));
      const adminCount = roleProfiles.filter(p => p.role === 'admin').length;

      // Monthly signups for current calendar year
      const signupsByMonth = Array(12).fill(0);
      users.forEach(u => {
        const d = new Date(u.created_at);
        if (d.getFullYear() === currentYear) signupsByMonth[d.getMonth()]++;
      });

      // Daily signups for last 30 days
      const signupsByDay = Array(30).fill(0);
      users.forEach(u => {
        const daysAgo = Math.floor((now.getTime() - new Date(u.created_at).getTime()) / 86400000);
        if (daysAgo >= 0 && daysAgo < 30) signupsByDay[29 - daysAgo]++;
      });

      // Visitor stats from page_views
      const rows = visitorResult.rows ?? [];
      const thisMonthRow = rows.find((r: any) => {
        const d = new Date(r.month);
        return d.getMonth() === currentMonth && d.getFullYear() === currentYear;
      });
      const lastMonthRow = rows.find((r: any) => {
        const d = new Date(r.month);
        const lm = currentMonth === 0 ? 11 : currentMonth - 1;
        const ly = currentMonth === 0 ? currentYear - 1 : currentYear;
        return d.getMonth() === lm && d.getFullYear() === ly;
      });

      const monthlyVisitors = Number(thisMonthRow?.unique_visitors ?? 0);
      const lastMonthVisitors = Number(lastMonthRow?.unique_visitors ?? 0);
      const visitorChange = lastMonthVisitors > 0
        ? ((monthlyVisitors - lastMonthVisitors) / lastMonthVisitors * 100).toFixed(1)
        : null;

      const avgSessionSeconds = thisMonthRow?.avg_duration ? Math.round(Number(thisMonthRow.avg_duration)) : null;

      // User growth %: signups this month vs last month
      const thisMonthSignups = signupsByMonth[currentMonth];
      const lastMonthSignups = signupsByMonth[currentMonth === 0 ? 11 : currentMonth - 1];
      const userChange = lastMonthSignups > 0
        ? ((thisMonthSignups - lastMonthSignups) / lastMonthSignups * 100).toFixed(1)
        : null;

      // Recent activity
      const recentUsers = [...users]
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
        .slice(0, 5)
        .map(u => {
          const raw: string = (u.user_metadata as any)?.full_name || u.email || '';
          const name = raw.replace(/\b\w+/g, w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
          return { type: 'signup', text: `New signup: ${name}`, ts: u.created_at };
        });

      const recentPosts = (allPosts as any[])
        .filter(p => p.status === 'Published')
        .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime())
        .slice(0, 5)
        .map(p => ({ type: 'post', text: `Post published: ${p.title}`, ts: p.createdAt }));

      const recentActivity = [...recentUsers, ...recentPosts]
        .sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime())
        .slice(0, 5);

      return res.json({
        totalUsers: users.length,
        userChange,
        adminCount,
        publishedPosts: (allPosts as any[]).filter(p => p.status === 'Published').length,
        draftPosts: (allPosts as any[]).filter(p => p.status === 'Draft').length,
        monthlyVisitors,
        visitorChange,
        avgSessionSeconds,
        signupsByMonth,
        signupsByDay,
        recentActivity,
        adminIps: adminIpList,
      });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── Admin: invite user by email ───────────────────────────────────────────────
  app.post("/api/admin/invite", requireAdmin, async (req: Request, res: Response) => {
    const { email } = req.body as { email: string };
    if (!email?.trim()) return res.status(400).json({ error: 'email is required' });
    if (!supabaseAdmin) return res.status(503).json({ error: 'Email invitations require Supabase auth to be configured. Add VITE_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to enable this feature.' });
    try {
      const { error } = await supabaseAdmin.auth.admin.inviteUserByEmail(email.trim());
      if (error) return res.status(400).json({ error: error.message });
      return res.json({ ok: true });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── Admin: real server metrics ────────────────────────────────────────────────
  app.get("/api/admin/metrics", requireAdmin, (_req: Request, res: Response) => {
    const now = Date.now();
    const curr = process.cpuUsage();
    const elapsed = (now - _prevCpuTime) * 1000;
    const cpuDelta = (curr.user - _prevCpu.user) + (curr.system - _prevCpu.system);
    const cpu = elapsed > 0 ? Math.min(Math.round((cpuDelta / elapsed) * 1000) / 10, 100) : 0;
    _prevCpu = curr; _prevCpuTime = now;

    const totalMem = os.totalmem();
    const freeMem  = os.freemem();
    const memory   = Math.round((1 - freeMem / totalMem) * 1000) / 10;
    const uptimeSec = Math.floor(process.uptime());
    const recentReqs = _reqTimestamps.filter(t => t > now - 60000);
    const reqPerSec  = Math.round(recentReqs.length / 60 * 10) / 10;
    const loadAvg    = os.loadavg()[0];

    return res.json({ cpu, memory, uptimeSec, reqPerSec, loadAvg: Math.round(loadAvg * 100) / 100, totalMemGB: (totalMem / 1073741824).toFixed(1), freeMemGB: (freeMem / 1073741824).toFixed(1) });
  });

  // ── Support tickets (public submit) ──────────────────────────────────────────
  app.post("/api/support/ticket", async (req: Request, res: Response) => {
    try {
      const { user_name = '', user_email = '', subject, message = '', priority = 'Medium', channel = 'email' } = req.body as Record<string, string>;
      if (!subject?.trim()) return res.status(400).json({ error: 'subject is required' });
      const result = await db.execute(drizzleSql`
        INSERT INTO support_tickets (user_name, user_email, subject, message, priority, channel)
        VALUES (${user_name}, ${user_email}, ${subject.trim()}, ${message}, ${priority}, ${channel})
        RETURNING *
      `);
      const row = (result as any).rows?.[0] ?? result;
      createAdminNotification({
        category: 'message',
        title: `New ticket: ${subject.trim()}`,
        body: `From ${user_name || 'Anonymous'} (${user_email || 'no email'}) — ${priority} priority`,
        meta: { user_name, user_email, priority, channel },
      }).catch(() => {});
      return res.status(201).json(row);
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── Admin: list all support tickets ──────────────────────────────────────────
  app.get("/api/admin/tickets", requireAdmin, async (_req: Request, res: Response) => {
    try {
      // EXCLUDE THE CAMPAIGN AUDIT ROWS. Sending a campaign writes a `support_tickets` row titled
      // "Campaign: <subject>" from 'Admin'/'admin@system' as its only record that it happened, so
      // every broadcast was also appearing in the Support inbox as a conversation nobody sent. The
      // rows stay — /api/admin/campaign-history is built on them — they just are not tickets.
      const result = await db.execute(drizzleSql`
        SELECT * FROM support_tickets
        WHERE subject NOT LIKE 'Campaign:%'
        ORDER BY created_at DESC
      `);
      return res.json((result as any).rows ?? result);
    } catch (err: any) {
      console.error("[Admin/tickets] Failed to load tickets", {
        message: err?.message ?? String(err),
        stack: err?.stack ?? null,
        raw: err,
      });
      return res.status(500).json({
        error: "Admin tickets query failed",
        detail: err?.message ?? "Failed to load tickets",
      });
    }
  });

  // ── Admin: update ticket (status, reply) ──────────────────────────────────────
  app.patch("/api/admin/tickets/:id", requireAdmin, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const { status, reply } = req.body as { status?: string; reply?: string };
      await db.execute(drizzleSql`
        UPDATE support_tickets
        SET status = COALESCE(${status ?? null}, status),
            reply  = COALESCE(${reply  ?? null}, reply),
            updated_at = NOW()
        WHERE id = ${id}::uuid
      `);
      return res.json({ ok: true });
    } catch (err: any) {
      console.error("[Admin/tickets] Failed to update ticket", {
        message: err?.message ?? String(err),
        stack: err?.stack ?? null,
        raw: err,
      });
      return res.status(500).json({
        error: "Admin ticket update failed",
        detail: err?.message ?? "Failed to update ticket",
      });
    }
  });

  // ── Admin: send campaign ──────────────────────────────────────────────────────
  app.post("/api/admin/campaigns", requireAdmin, async (req: Request, res: Response) => {
    try {
      const { subject, message, channels = [], audience = 'all' } = req.body as { subject?: string; message: string; channels: string[]; audience?: string };
      if (!message?.trim()) return res.status(400).json({ error: 'message is required' });

      // Fetch target users — include email for email channel
      let targets: Array<{ id: string; email?: string | null; last_sign_in_at?: string | null }> = [];
      if (supabaseAdmin) {
        const { data: usersData, error } = await supabaseAdmin.auth.admin.listUsers({ perPage: 1000 });
        if (error) return res.status(500).json({ error: error.message });
        targets = usersData.users;
      } else {
        const profiles = await db.select().from(userProfiles);
        targets = profiles.map(p => ({ id: p.id, email: p.email, last_sign_in_at: null }));
      }
      if (audience === 'inactive') {
        const cutoff = new Date(Date.now() - 30 * 86400000).toISOString();
        targets = targets.filter(u => !u.last_sign_in_at || u.last_sign_in_at < cutoff);
      }

      let notifCount = 0;
      if (channels.includes('In-App') || channels.includes('in-app')) {
        for (const u of targets) {
          await db.execute(drizzleSql`
            INSERT INTO notifications (user_id, type, title, message, is_read, created_at)
            VALUES (${u.id}, 'announcement', ${subject?.trim() || 'Announcement'}, ${message.trim()}, false, NOW())
          `);
          notifCount++;
        }
      }

      let emailCount = 0;
      if (channels.includes('Email')) {
        if (!isEmailConfigured()) {
          return res.status(400).json({ error: 'Email not configured — add RESEND_API_KEY to .env' });
        }
        const baseUrl = process.env.APP_URL ?? `${req.protocol}://${req.get('host')}`;
        const campaignRef = subject?.trim() || 'Broadcast';
        const results = await Promise.allSettled(
          targets
            .filter(u => u.email)
            .map(async (u) => {
              const token = randomUUID();
              await db.insert(emailTracking).values({ userId: u.id, campaignRef, token });
              await sendCampaignEmail({ to: u.email!, subject: campaignRef, message: message.trim(), trackingToken: token, baseUrl });
              emailCount++;
            })
        );
        const failed = results.filter(r => r.status === 'rejected').length;
        if (failed > 0) console.warn(`[campaigns] ${failed} emails failed to send`);
      }

      await db.execute(drizzleSql`
        INSERT INTO support_tickets (user_name, user_email, subject, message, priority, channel, status)
        VALUES ('Admin', 'admin@system', ${`Campaign: ${subject || 'Broadcast'}`}, ${`Sent to ${targets.length} users via ${channels.join(', ')}`}, 'Low', 'email', 'Resolved')
      `);

      createAdminNotification({
        category: 'campaign',
        title: `Campaign sent: ${subject || 'Broadcast'}`,
        body: `Sent to ${targets.length} users via ${channels.join(', ')}. In-app: ${notifCount}, Email: ${emailCount}.`,
        meta: { targets: targets.length, channels, audience },
      }).catch(() => {});
      return res.json({ ok: true, sent: targets.length, notificationsCreated: notifCount, emailsSent: emailCount });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── Email open tracking pixel ─────────────────────────────────────────────────
  app.get("/api/track/email-open/:token", async (req: Request, res: Response) => {
    const { token } = req.params;
    await db.execute(drizzleSql`
      UPDATE email_tracking SET opened_at = NOW() WHERE token = ${token} AND opened_at IS NULL
    `).catch(() => {});
    const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
    res.set({ 'Content-Type': 'image/gif', 'Cache-Control': 'no-store, no-cache' });
    res.send(gif);
  });

  // ── Admin: campaign statistics (real DB data) ─────────────────────────────────
  app.get("/api/admin/campaign-stats", requireAdmin, async (_req: Request, res: Response) => {
    try {
      const since30 = new Date(Date.now() - 30 * 86400000).toISOString();

      // Total in-app announcements sent in last 30d
      const sentRes = await db.execute(drizzleSql`
        SELECT COUNT(*)::int AS total,
               COUNT(*) FILTER (WHERE is_read = true)::int AS read_count
        FROM notifications
        WHERE type = 'announcement' AND created_at >= ${since30}
      `);
      const sentRow = (sentRes.rows ?? [])[0] as any;
      const totalSent: number = +(sentRow?.total ?? 0);
      const readCount: number = +(sentRow?.read_count ?? 0);
      const readRate: number = totalSent > 0 ? Math.round((readCount / totalSent) * 1000) / 10 : 0;

      // Number of campaigns dispatched in last 30d (logged as tickets)
      const campaignRes = await db.execute(drizzleSql`
        SELECT COUNT(*)::int AS total
        FROM support_tickets
        WHERE subject LIKE 'Campaign:%' AND created_at >= ${since30}
      `);
      const campaignCount: number = +((campaignRes.rows ?? [])[0] as any)?.total || 0;

      // Previous 30d for change calculation
      const prev60 = new Date(Date.now() - 60 * 86400000).toISOString();
      const prevRes = await db.execute(drizzleSql`
        SELECT COUNT(*)::int AS total,
               COUNT(*) FILTER (WHERE is_read = true)::int AS read_count
        FROM notifications
        WHERE type = 'announcement' AND created_at >= ${prev60} AND created_at < ${since30}
      `);
      const prevRow = (prevRes.rows ?? [])[0] as any;
      const prevTotal: number = +(prevRow?.total ?? 0);
      const prevRead: number = +(prevRow?.read_count ?? 0);
      const prevReadRate: number = prevTotal > 0 ? Math.round((prevRead / prevTotal) * 1000) / 10 : 0;

      const sentChange = prevTotal > 0 ? `${totalSent >= prevTotal ? '+' : ''}${totalSent - prevTotal}` : totalSent > 0 ? `+${totalSent}` : '—';
      const readChange = prevReadRate > 0 ? `${readRate >= prevReadRate ? '+' : ''}${(readRate - prevReadRate).toFixed(1)}%` : readRate > 0 ? `+${readRate}%` : '—';

      // Email tracking stats
      const emailRes = await db.execute(drizzleSql`
        SELECT COUNT(*)::int AS total,
               COUNT(*) FILTER (WHERE opened_at IS NOT NULL)::int AS opened
        FROM email_tracking WHERE sent_at >= ${since30}
      `);
      const emailRow = (emailRes.rows ?? [])[0] as any;
      const emailSent: number  = +(emailRow?.total  ?? 0);
      const emailOpened: number = +(emailRow?.opened ?? 0);
      const emailOpenRate: number = emailSent > 0 ? Math.round((emailOpened / emailSent) * 1000) / 10 : 0;

      return res.json({
        inAppSent: totalSent,
        readRate,
        campaignCount,
        sentChange,
        readChange,
        sentChangePct: totalSent > 0 ? Math.min(totalSent, 100) : 0,
        readChangePct: readRate,
        emailSent,
        emailOpened,
        emailOpenRate,
        emailConfigured: isEmailConfigured(),
      });
    } catch (err: any) {
      console.error("[Admin/campaign-stats] Failed to load stats", {
        message: err?.message ?? String(err),
        stack: err?.stack ?? null,
        raw: err,
      });
      return res.status(500).json({
        error: "Campaign stats query failed",
        detail: err?.message ?? "Failed to load campaign stats",
      });
    }
  });

  // ── Admin: views per article ────────────────────────────────────────────────
  //
  // Counted from this app's OWN `page_views` table, not Umami. Umami was removed from this
  // project deliberately to free server resources (see admin-traffic/TrafficSection.tsx), and
  // the tracker that replaced it already records every article read — it just was not recording
  // WHICH article until today. So this needs no new service, no API key and no extra hosting.
  //
  // Admin traffic is excluded at write time: POST /api/track drops any hit from a known admin IP,
  // so opening your own article to check it does not inflate its count.
  //
  // A view here is one recorded visit, not a unique person. `visitors` counts distinct sessions
  // alongside it so the difference is visible rather than implied.
  app.get("/api/admin/blog-views", requireAdmin, async (_req: Request, res: Response) => {
    try {
      const result = await db.execute(drizzleSql`
        SELECT page,
               COUNT(*)::int                           AS views,
               COUNT(DISTINCT session_id)::int         AS visitors,
               MAX(viewed_at)                          AS last_viewed
        FROM page_views
        WHERE page LIKE '/blog/%'
        GROUP BY page
      `);
      const rows = ((result as any).rows ?? []) as any[];
      const bySlug: Record<string, { views: number; visitors: number; lastViewed: string | null }> = {};
      for (const r of rows) {
        const slug = String(r.page ?? '').replace(/^\/blog\//, '').split('?')[0];
        if (!slug) continue;
        bySlug[slug] = {
          views: Number(r.views ?? 0),
          visitors: Number(r.visitors ?? 0),
          lastViewed: r.last_viewed ?? null,
        };
      }
      return res.json(bySlug);
    } catch (err: any) {
      console.error("[Admin/blog-views] Failed to count views", {
        message: err?.message ?? String(err), stack: err?.stack ?? null,
      });
      return res.status(500).json({ error: "Blog view count failed", detail: err?.message ?? "Failed" });
    }
  });

  // ── Admin: campaign history, one row per campaign ───────────────────────────
  //
  // Every campaign already leaves two trails and neither was ever shown:
  //   * an audit row in `support_tickets` ("Campaign: <subject>" / "Sent to N users via ...") —
  //     this is every campaign, including in-app-only ones that sent no email;
  //   * one `email_tracking` row PER EMAIL, carrying `campaign_ref`, `sent_at` and `opened_at`.
  //
  // Joining them gives what an admin actually wants: which campaign, when, to how many, how many
  // emails went, how many were opened. The join key is the audit subject minus its "Campaign: "
  // prefix, which is exactly the `campaignRef` written when the emails were sent.
  app.get("/api/admin/campaign-history", requireAdmin, async (_req: Request, res: Response) => {
    try {
      const result = await db.execute(drizzleSql`
        SELECT t.created_at,
               regexp_replace(t.subject, '^Campaign: ', '') AS name,
               t.message                                    AS detail,
               COALESCE(e.sent, 0)::int                     AS emails_sent,
               COALESCE(e.opened, 0)::int                   AS emails_opened
        FROM support_tickets t
        LEFT JOIN (
          SELECT campaign_ref,
                 COUNT(*)::int                                       AS sent,
                 COUNT(*) FILTER (WHERE opened_at IS NOT NULL)::int   AS opened
          FROM email_tracking
          GROUP BY campaign_ref
        ) e ON e.campaign_ref = regexp_replace(t.subject, '^Campaign: ', '')
        WHERE t.subject LIKE 'Campaign:%'
        ORDER BY t.created_at DESC
        LIMIT 50
      `);
      const rows = ((result as any).rows ?? []) as any[];
      return res.json(rows.map(r => {
        // The audit line is written as `Sent to N users via a, b` — parse it, but never let a
        // format change take the row down: fall back to the raw text.
        const m = /^Sent to (\d+) users via (.+)$/.exec(String(r.detail ?? ""));
        return {
          name:          String(r.name ?? "Broadcast"),
          sentAt:        r.created_at,
          recipients:    m ? Number(m[1]) : null,
          channels:      m ? m[2].split(",").map((c: string) => c.trim()).filter(Boolean) : [],
          detail:        String(r.detail ?? ""),
          emailsSent:    Number(r.emails_sent ?? 0),
          emailsOpened:  Number(r.emails_opened ?? 0),
        };
      }));
    } catch (err: any) {
      console.error("[Admin/campaign-history] Failed to load history", {
        message: err?.message ?? String(err),
        stack: err?.stack ?? null,
      });
      return res.status(500).json({
        error: "Campaign history query failed",
        detail: err?.message ?? "Failed to load campaign history",
      });
    }
  });

  // ── Admin: traffic breakdown ─────────────────────────────────────────────────
  app.get("/api/admin/traffic-breakdown", requireAdmin, async (req: Request, res: Response) => {
    try {
      const period  = (req.query.period as string) ?? 'month';
      const interval = period === 'week' ? '7 days' : period === 'year' ? '365 days' : '30 days';
      const trunc    = period === 'week'  ? 'day'   : period === 'year'  ? 'month'   : 'week';

      const adminIpSet  = await getAllAdminIps();
      const adminIpList = [...adminIpSet];

      // ── By source ────────────────────────────────────────────────────────────
      const srcRows = (await pool.query(
        `SELECT COALESCE(referrer_source,'Unknown') AS source, COUNT(*)::int AS visits
         FROM page_views
         WHERE viewed_at >= NOW() - INTERVAL '${interval}'
           ${adminIpList.length > 0 ? "AND (ip_address IS NULL OR ip_address != ALL($1::text[]))" : ""}
         GROUP BY source ORDER BY visits DESC LIMIT 20`,
        adminIpList.length > 0 ? [adminIpList] : []
      )).rows as { source: string; visits: number }[];

      const totalVisits = srcRows.reduce((s, r) => s + r.visits, 0);
      const bySources = srcRows.map(r => ({
        source: r.source,
        visits: r.visits,
        pct: totalVisits > 0 ? Math.round((r.visits / totalVisits) * 1000) / 10 : 0,
      }));

      // ── By country ───────────────────────────────────────────────────────────
      const ctryRows = (await pool.query(
        `SELECT COALESCE(country,'Unknown') AS country,
                COALESCE(country_code,'')  AS country_code,
                COUNT(*)::int AS visits
         FROM page_views
         WHERE viewed_at >= NOW() - INTERVAL '${interval}'
           ${adminIpList.length > 0 ? "AND (ip_address IS NULL OR ip_address != ALL($1::text[]))" : ""}
         GROUP BY country, country_code ORDER BY visits DESC LIMIT 30`,
        adminIpList.length > 0 ? [adminIpList] : []
      )).rows as { country: string; country_code: string; visits: number }[];

      const byCountry = ctryRows.map(r => ({
        country: r.country, countryCode: r.country_code, visits: r.visits,
        pct: totalVisits > 0 ? Math.round((r.visits / totalVisits) * 1000) / 10 : 0,
      }));

      // ── By page section ───────────────────────────────────────────────────────
      const secRows = (await pool.query(
        `SELECT COALESCE(page_section,'Other') AS section, COUNT(*)::int AS visits
         FROM page_views
         WHERE viewed_at >= NOW() - INTERVAL '${interval}'
           ${adminIpList.length > 0 ? "AND (ip_address IS NULL OR ip_address != ALL($1::text[]))" : ""}
         GROUP BY section ORDER BY visits DESC`,
        adminIpList.length > 0 ? [adminIpList] : []
      )).rows as { section: string; visits: number }[];

      const bySection = secRows.map(r => ({
        section: r.section, visits: r.visits,
        pct: totalVisits > 0 ? Math.round((r.visits / totalVisits) * 1000) / 10 : 0,
      }));

      // ── Source over time ─────────────────────────────────────────────────────
      const timeRows = (await pool.query(
        `SELECT date_trunc('${trunc}', viewed_at) AS period,
                COALESCE(referrer_source,'Unknown') AS source,
                COUNT(*)::int AS visits
         FROM page_views
         WHERE viewed_at >= NOW() - INTERVAL '${interval}'
           ${adminIpList.length > 0 ? "AND (ip_address IS NULL OR ip_address != ALL($1::text[]))" : ""}
         GROUP BY period, source ORDER BY period ASC`,
        adminIpList.length > 0 ? [adminIpList] : []
      )).rows as { period: Date; source: string; visits: number }[];

      const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
      const DAYS   = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

      // Pivot into [{ label, Google, Facebook, ... }]
      const periodMap = new Map<string, Record<string, number>>();
      for (const r of timeRows) {
        const d = new Date(r.period);
        const label = period === 'year'
          ? MONTHS[d.getUTCMonth()]
          : period === 'week'
          ? `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`
          : `${MONTHS[d.getUTCMonth()]} W${Math.ceil(d.getUTCDate() / 7)}`;
        if (!periodMap.has(label)) periodMap.set(label, { label } as any);
        periodMap.get(label)![r.source] = r.visits;
      }
      const sourceOverTime = [...periodMap.values()];

      return res.json({ bySources, byCountry, bySection, sourceOverTime, totalVisits });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── Admin: notification CRUD ──────────────────────────────────────────────────
  app.get("/api/admin/notifications", requireAdmin, async (_req: Request, res: Response) => {
    return res.json(await getAdminNotifications(80));
  });

  app.get("/api/admin/notifications/counts", requireAdmin, async (_req: Request, res: Response) => {
    return res.json(await getAdminUnreadCounts());
  });

  app.patch("/api/admin/notifications/:id/read", requireAdmin, async (req: Request, res: Response) => {
    await markAdminNotificationRead(req.params.id);
    return res.json({ ok: true });
  });

  app.patch("/api/admin/notifications/read-all", requireAdmin, async (req: Request, res: Response) => {
    const cat = req.query.category as string | undefined;
    await markAllAdminNotificationsRead(cat as any);
    return res.json({ ok: true });
  });

  app.delete("/api/admin/notifications/:id", requireAdmin, async (req: Request, res: Response) => {
    await deleteAdminNotification(req.params.id);
    return res.json({ ok: true });
  });

  app.delete("/api/admin/notifications/clear", requireAdmin, async (req: Request, res: Response) => {
    const cat = req.query.category as string | undefined;
    await clearAdminNotifications(cat as any);
    return res.json({ ok: true });
  });

  // ── Admin: ban / unban user ───────────────────────────────────────────────────
  app.patch("/api/admin/users/:userId/ban", requireAdmin, async (req: Request, res: Response) => {
    const { userId } = req.params;
    const { action = 'ban', reason } = req.body as { action?: 'ban' | 'unban'; reason?: string };
    const newStatus = action === 'unban' ? 'Active' : 'Banned';
    const adminUser = (req as any).adminUser;
    
    try {
      // Use Drizzle ORM to preserve country and other fields
      await db.update(userProfiles)
        .set({ 
          status: newStatus,
          ...(action === 'ban' && { bannedAt: new Date(), banReason: reason || 'No reason provided' }),
          ...(action === 'unban' && { bannedAt: null, banReason: null }),
        })
        .where(eq(userProfiles.id, userId));

      // Audit log
      const adminId = adminUser?.id ?? 'unknown';
      addServerLog('warn', 'Admin', 
        `User ${userId} ${action === 'ban' ? 'banned' : 'unbanned'} by admin ${adminId}${reason ? ` — Reason: ${reason}` : ''}`);
      
      // Admin notification
      createAdminNotification({
        category: 'alert',
        title: `User ${action === 'ban' ? 'banned' : 'unbanned'}`,
        body: `User ${userId} status changed to ${newStatus}.${reason ? ` Reason: ${reason}` : ''}`,
        meta: { userId, status: newStatus, action, reason, adminId },
      }).catch(() => {});

      // Server log
      addServerLog('warn', 'Admin', `User ${userId} ${action === 'ban' ? 'banned' : 'unbanned'} by admin ${adminId}${reason ? ` — ${reason}` : ''}`);

      return res.json({ ok: true, userId, status: newStatus, action, reason, bannedAt: action === 'ban' ? new Date().toISOString() : null });
    } catch (err: any) {
      addServerLog('error', 'Admin', `Ban user failed: ${err.message}`);
      return res.status(500).json({ error: err.message });
    }
  });

  // ── Admin: CC agents (persistent) ────────────────────────────────────────────
  app.get("/api/admin/cc-agents", requireAdmin, async (_req: Request, res: Response) => {
    try {
      const r = await db.execute(drizzleSql`SELECT * FROM cc_agents ORDER BY created_at ASC`);
      return res.json(r.rows ?? []);
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  app.post("/api/admin/cc-agents", requireAdmin, async (req: Request, res: Response) => {
    const { name, email, functions = [], status = 'Active' } = req.body as { name: string; email: string; functions?: string[]; status?: string };
    if (!name?.trim() || !email?.trim()) return res.status(400).json({ error: 'name and email required' });
    try {
      const r = await db.execute(drizzleSql`
        INSERT INTO cc_agents (name, email, functions, status)
        VALUES (${name.trim()}, ${email.trim()}, ${JSON.stringify(functions)}::jsonb, ${status})
        RETURNING *
      `);
      return res.json((r.rows ?? [])[0]);
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  app.patch("/api/admin/cc-agents/:id", requireAdmin, async (req: Request, res: Response) => {
    const { id } = req.params;
    const { name, email, functions, status } = req.body as { name?: string; email?: string; functions?: string[]; status?: string };
    try {
      await db.execute(drizzleSql`
        UPDATE cc_agents SET
          name      = COALESCE(${name ?? null}, name),
          email     = COALESCE(${email ?? null}, email),
          functions = CASE WHEN ${functions != null ? 'true' : 'false'} = 'true' THEN ${functions != null ? JSON.stringify(functions) : '[]'}::jsonb ELSE functions END,
          status    = COALESCE(${status ?? null}, status)
        WHERE id = ${id}::uuid
      `);
      return res.json({ ok: true });
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  app.delete("/api/admin/cc-agents/:id", requireAdmin, async (req: Request, res: Response) => {
    const { id } = req.params;
    try {
      await db.execute(drizzleSql`DELETE FROM cc_agents WHERE id = ${id}::uuid`);
      return res.json({ ok: true });
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  // ── Admin: task scheduler (persistent) ───────────────────────────────────────
  app.get("/api/admin/tasks", requireAdmin, async (_req: Request, res: Response) => {
    try {
      const r = await db.execute(drizzleSql`SELECT * FROM admin_tasks ORDER BY created_at ASC`);
      return res.json(r.rows ?? []);
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  app.post("/api/admin/tasks", requireAdmin, async (req: Request, res: Response) => {
    const { title, assignee, due = '' } = req.body as { title: string; assignee: string; due?: string };
    if (!title?.trim() || !assignee?.trim()) return res.status(400).json({ error: 'title and assignee required' });
    try {
      const r = await db.execute(drizzleSql`
        INSERT INTO admin_tasks (title, assignee, due, status)
        VALUES (${title.trim()}, ${assignee.trim()}, ${due}, 'Pending')
        RETURNING *
      `);
      return res.json((r.rows ?? [])[0]);
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  app.patch("/api/admin/tasks/:id", requireAdmin, async (req: Request, res: Response) => {
    const { id } = req.params;
    const { status, title, assignee, due } = req.body as { status?: string; title?: string; assignee?: string; due?: string };
    try {
      await db.execute(drizzleSql`
        UPDATE admin_tasks SET
          status   = COALESCE(${status ?? null}, status),
          title    = COALESCE(${title ?? null}, title),
          assignee = COALESCE(${assignee ?? null}, assignee),
          due      = COALESCE(${due ?? null}, due)
        WHERE id = ${id}::uuid
      `);
      return res.json({ ok: true });
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  app.delete("/api/admin/tasks/:id", requireAdmin, async (req: Request, res: Response) => {
    const { id } = req.params;
    try {
      await db.execute(drizzleSql`DELETE FROM admin_tasks WHERE id = ${id}::uuid`);
      return res.json({ ok: true });
    } catch (err: any) { console.error(err); return res.status(500).json({ error: "Internal server error" }); }
  });

  // ── Admin: real service health ────────────────────────────────────────────────
  app.get("/api/admin/health", requireAdmin, async (_req: Request, res: Response) => {
    const probe = async (name: string, fn: () => Promise<void>, label?: string): Promise<any> => {
      const t = Date.now();
      try {
        await fn();
        return { name: label ?? name, status: 'operational', latency: `${Date.now()-t}ms` };
      } catch (e: any) {
        return { name: label ?? name, status: 'degraded', latency: 'error', error: e?.message?.slice(0,80) };
      }
    };

    const checks = await Promise.all([

      // ── Infrastructure ──────────────────────────────────────────────────
      probe('db', async () => { await db.execute(drizzleSql`SELECT 1`); }, 'Database'),

      probe('auth', async () => {
        if (!supabaseAdmin) {
          // Local-auth mode — admin login via ADMIN_SECRET is operational
          if (!process.env.ADMIN_SECRET) throw new Error('No auth configured');
          return; // local auth is working
        }
        await supabaseAdmin.auth.admin.listUsers({ page: 1, perPage: 1 });
      }, 'Auth / Logins'),

      probe('price-feed', async () => { await pingPriceService(); }, 'Price Feed'),

      // ── App pages / features ────────────────────────────────────────────
      probe('blog', async () => {
        const rows = await pool.query(`SELECT id FROM blog_posts WHERE status='Published' LIMIT 1`);
        // just checking DB table is accessible — no error = operational
        void rows;
      }, 'Blog'),

      probe('journal', async () => {
        await pool.query(`SELECT id FROM journal_entries LIMIT 1`);
      }, 'Journal'),

      probe('calendar', async () => {
        const rows = await pool.query(`SELECT id FROM economic_events LIMIT 1`);
        void rows;
      }, 'Economic Calendar'),

      probe('tsc', async () => {
        // TSC page is static React — if DB is up and server process is alive, it's serving fine
        if (process.uptime() < 0) throw new Error('unreachable');
      }, 'TSC Page'),

      probe('app-loading', async () => {
        // Verify Node process is serving — measure internal round-trip
        const t0 = Date.now();
        await pool.query(`SELECT NOW()`);
        if (Date.now() - t0 > 3000) throw new Error('slow response');
      }, 'App Loading'),

      // ── Services ────────────────────────────────────────────────────────
      probe('gemini', async () => {
        if (!isGeminiConfigured()) throw new Error('API key not set');
      }, 'Gemini AI'),

      probe('telegram', async () => {
        const ready = (telegramNotificationService as any)?.isReady?.() ?? false;
        if (!ready) throw new Error('not configured');
      }, 'Telegram Bot'),

      probe('cache', async () => {
        await cacheService.isCacheFresh();
      }, 'Cache Layer'),

      probe('copy-bridge', async () => {
        // The copy engine runs IN-PROCESS (started by start.sh), not as a separate
        // bridge:8001 HTTP container — that obsolete probe always failed and reported DOWN.
        // Liveness = a fresh row in copy_engine_heartbeat (the same signal the health
        // watchdog uses); the engine UPSERTs it every reload cycle.
        if (process.env.COPY_ENGINE_ENABLED === 'false') return;   // intentionally off → not "down"
        const r = await pool.query(`SELECT beat_at FROM copy_engine_heartbeat WHERE id = 1`);
        const beat = r.rows[0]?.beat_at ? new Date(r.rows[0].beat_at).getTime() : 0;
        if (!beat) {
          if (process.uptime() < 180) return;   // just booted — give the engine time to first-beat
          throw new Error('no heartbeat');
        }
        const ageSec = Math.round((Date.now() - beat) / 1000);
        if (ageSec > 300) throw new Error(`heartbeat ${ageSec}s stale`);
      }, 'Copy Engine'),
    ]);

    return res.json({ services: checks, uptimeSec: Math.floor(process.uptime()) });
  });

  // ── Admin: background services state ─────────────────────────────────────────
  app.get("/api/admin/services-state", requireAdmin, (_req: Request, res: Response) => {
    const calStatus = getCalendarServiceStatus();
    const sigStatus = signalMonitor.getStatus();
    const dbPool = pool as any;
    return res.json({
      calendar: calStatus.calendar,
      rates:    calStatus.rates,
      signals:  sigStatus,
      dbPool: {
        total:   dbPool.totalCount   ?? null,
        idle:    dbPool.idleCount    ?? null,
        waiting: dbPool.waitingCount ?? null,
      },
    });
  });

  // ── Admin: server event log ───────────────────────────────────────────────────
  app.get("/api/admin/logs", requireAdmin, (_req: Request, res: Response) => {
    return res.json({ logs: [..._serverLogs].reverse() });
  });

  // ── Admin: change a user's role ───────────────────────────────────────────────
  app.patch("/api/admin/users/:userId/role", requireAdmin, async (req: Request, res: Response) => {
    const { userId } = req.params;
    const { role } = req.body as { role: string };

    if (!['admin', 'user'].includes(role)) {
      return res.status(400).json({ error: "role must be 'admin' or 'user'" });
    }

    try {
      // Update DB — this is the authoritative source
      await db
        .update(userProfiles)
        .set({ role })
        .where(eq(userProfiles.id, userId));

      // Sync to Supabase app_metadata so the client JWT reflects the change on next login
      if (supabaseAdmin) {
        await supabaseAdmin.auth.admin.updateUserById(userId, {
          app_metadata: { role },
        });
      }

      return res.json({ success: true, userId, role });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── Admin: delete user account ────────────────────────────────────────────────
  app.delete("/api/admin/users/:userId", requireAdmin, async (req: Request, res: Response) => {
    const { userId } = req.params;
    const { mode } = req.body as { mode?: 'immediate' | 'soft' };
    try {
      if (mode === 'soft') {
        const deleteAfter = new Date(Date.now() + 24 * 60 * 60 * 1000);
        await db.update(userProfiles).set({ status: 'Pending Deletion', deleteAfter }).where(eq(userProfiles.id, userId));
        return res.json({ ok: true, deleteAfter });
      }
      if (supabaseAdmin) await supabaseAdmin.auth.admin.deleteUser(userId);
      await db.delete(userProfiles).where(eq(userProfiles.id, userId));
      return res.json({ ok: true });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── Ensure blog_posts table exists ───────────────────────────────────────────
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS blog_posts (
        id          VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        title       TEXT NOT NULL,
        excerpt     TEXT DEFAULT '',
        content     TEXT DEFAULT '',
        category    TEXT DEFAULT 'Analysis',
        author      TEXT DEFAULT 'Admin',
        author_id   VARCHAR,
        date        TEXT NOT NULL,
        read_time   TEXT DEFAULT '',
        image_url   TEXT DEFAULT '',
        status      TEXT DEFAULT 'Draft',
        section     TEXT DEFAULT 'blog',
        signal_data JSONB,
        author_data JSONB,
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        updated_at  TIMESTAMPTZ DEFAULT NOW()
      );
      -- add author_data column if table was created before this change
      ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS author_data JSONB;
      -- add summary column if table was created before this change
      ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS summary TEXT DEFAULT '';
      -- add video_url column added for YouTube embed support
      ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS video_url TEXT DEFAULT '';
    `);
  } catch (e: any) {
    console.warn('[Blog] Could not ensure blog_posts table:', e.message);
  }

  // ── Ensure admin_access_logs table exists ─────────────────────────────────────
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS admin_access_logs (
        id           VARCHAR PRIMARY KEY DEFAULT gen_random_uuid()::text,
        user_id      VARCHAR,
        email        TEXT,
        ip           TEXT NOT NULL,
        country      TEXT,
        country_code TEXT,
        region       TEXT,
        city         TEXT,
        isp          TEXT,
        accessed_at  TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS admin_access_logs_ip_idx ON admin_access_logs (ip);
    `);
  } catch (e: any) {
    console.warn('[Admin] Could not ensure admin_access_logs table:', e.message);
  }

  // ── Ensure user_profiles has trader profile columns ──────────────────────────
  try {
    await pool.query(`
      ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS full_name   TEXT DEFAULT '';
      ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS country     TEXT DEFAULT '';
      ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS plan        TEXT DEFAULT 'Free';
      ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS status      TEXT DEFAULT 'Active';
      ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS win_rate    TEXT DEFAULT '';
    `);
  } catch (e: any) {
    console.warn('[UserProfiles] Could not add trader columns:', e.message);
  }

  // ── Ensure page_views table exists ───────────────────────────────────────────
  try {
    await db.execute(drizzleSql`
      CREATE TABLE IF NOT EXISTS page_views (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        page            TEXT NOT NULL,
        session_id      TEXT,
        duration_seconds INTEGER,
        viewed_at       TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS page_views_viewed_at_idx ON page_views (viewed_at);
    `);
    // Add ip_address column if it doesn't exist yet (migration)
    await db.execute(drizzleSql`
      ALTER TABLE page_views ADD COLUMN IF NOT EXISTS ip_address TEXT;
      CREATE INDEX IF NOT EXISTS page_views_ip_idx ON page_views (ip_address);
    `);
  } catch (e: any) {
    console.warn('[PageViews] Could not ensure page_views table:', e.message);
  }

  // ── Ensure support_tickets table exists ──────────────────────────────────────
  try {
    await db.execute(drizzleSql`
      CREATE TABLE IF NOT EXISTS support_tickets (
        id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_name    TEXT NOT NULL DEFAULT '',
        user_email   TEXT NOT NULL DEFAULT '',
        subject      TEXT NOT NULL,
        message      TEXT NOT NULL DEFAULT '',
        priority     TEXT NOT NULL DEFAULT 'Medium',
        status       TEXT NOT NULL DEFAULT 'Open',
        channel      TEXT NOT NULL DEFAULT 'email',
        reply        TEXT,
        created_at   TIMESTAMPTZ DEFAULT NOW(),
        updated_at   TIMESTAMPTZ DEFAULT NOW()
      );
    `);
  } catch (e: any) {
    console.warn('[SupportTickets] Could not ensure table:', e.message);
  }

  // ── Ensure notifications has user_id column ───────────────────────────────────
  try {
    await db.execute(drizzleSql`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS user_id VARCHAR`);
  } catch (e: any) { console.warn('[Notifications] Could not add user_id column:', e.message); }

  // ── Ensure copy_trades_follower has manual_outcome column ─────────────────────
  try {
    await pool.query(`ALTER TABLE copy_trades_follower ADD COLUMN IF NOT EXISTS manual_outcome TEXT`);
  } catch (e: any) { console.warn('[CopyTrades] Could not add manual_outcome column:', e.message); }

  // ── Ensure cc_agents table exists ─────────────────────────────────────────────
  try {
    await db.execute(drizzleSql`
      CREATE TABLE IF NOT EXISTS cc_agents (
        id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name       TEXT NOT NULL,
        email      TEXT NOT NULL,
        functions  JSONB DEFAULT '[]',
        status     TEXT NOT NULL DEFAULT 'Active',
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    addServerLog('info', 'DB', 'cc_agents table ready');
  } catch (e: any) { console.warn('[CCAgents] Could not ensure table:', e.message); }

  // ── Ensure admin_tasks table exists ───────────────────────────────────────────
  try {
    await db.execute(drizzleSql`
      CREATE TABLE IF NOT EXISTS admin_tasks (
        id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        title      TEXT NOT NULL,
        assignee   TEXT NOT NULL DEFAULT '',
        due        TEXT DEFAULT '',
        status     TEXT NOT NULL DEFAULT 'Pending',
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    addServerLog('info', 'DB', 'admin_tasks table ready');
  } catch (e: any) { console.warn('[AdminTasks] Could not ensure table:', e.message); }

  // ── IP helpers ───────────────────────────────────────────────────────────────
  function getClientIp(req: Request): string {
    const cf = req.headers['cf-connecting-ip'];
    if (cf) return normalizeIp(Array.isArray(cf) ? cf[0] : cf);
    const fwd = req.headers['x-forwarded-for'];
    if (fwd) {
      const first = (Array.isArray(fwd) ? fwd[0] : fwd).split(',')[0].trim();
      if (first) return normalizeIp(first);
    }
    return normalizeIp((req.headers['x-real-ip'] as string) ?? req.socket?.remoteAddress ?? req.ip ?? 'unknown');
  }

  function normalizeIp(ip: string): string {
    return ip
      .trim()
      .replace(/^::ffff:/, '')
      .replace(/^\[|\]$/g, '')
      .toLowerCase();
  }

  function getAdminIps(): string[] {
    const raw = process.env.ADMIN_IPS ?? '';
    return raw.split(',').map(s => normalizeIp(s)).filter(Boolean);
  }

  // Merged admin IP set: env var + every IP that has ever logged in as admin.
  // Strategy: stale-while-revalidate + single in-flight refresh + safe DB-failure TTL.
  let _adminIpCache: Set<string> | null = null;
  let _adminIpCachedAt = 0;
  let _adminIpRefresh: Promise<void> | null = null;
  const ADMIN_IP_TTL     = 5 * 60 * 1000;  // normal TTL: 5 min
  const ADMIN_IP_FAIL_TTL = 60 * 1000;     // retry after DB failure: 60s

  async function _refreshAdminIpCache(): Promise<void> {
    const envIps = getAdminIps();
    try {
      const rows = await db.select({ ip: adminAccessLogs.ip }).from(adminAccessLogs);
      _adminIpCache  = new Set<string>([...envIps, ...rows.map(r => normalizeIp(r.ip))]);
      _adminIpCachedAt = Date.now();
    } catch {
      // DB unavailable — keep existing cache if any, otherwise use env IPs.
      // Use a short TTL so we retry in 60s instead of waiting the full 5 min.
      if (!_adminIpCache) _adminIpCache = new Set(envIps);
      _adminIpCachedAt = Date.now() - (ADMIN_IP_TTL - ADMIN_IP_FAIL_TTL);
    }
  }

  async function getAllAdminIps(): Promise<Set<string>> {
    const stale = Date.now() - _adminIpCachedAt >= ADMIN_IP_TTL;

    // Cache is fresh — return immediately
    if (_adminIpCache !== null && !stale) return _adminIpCache;

    // Stale or missing — start one refresh; concurrent callers share it
    if (!_adminIpRefresh) {
      _adminIpRefresh = _refreshAdminIpCache().finally(() => { _adminIpRefresh = null; });
    }

    // Stale but present — return immediately, refresh runs in background
    if (_adminIpCache !== null) return _adminIpCache;

    // No cache at all (first ever call) — must wait
    await _adminIpRefresh;
    return _adminIpCache ?? new Set(getAdminIps());
  }

  function parseReferrerSource(referrer: string, utmSource: string): string {
    const utm = (utmSource ?? '').toLowerCase().trim();
    if (utm) {
      if (utm.includes('google'))                       return 'Google';
      if (utm.includes('facebook') || utm === 'fb')     return 'Facebook';
      if (utm.includes('tiktok'))                       return 'TikTok';
      if (utm.includes('twitter') || utm === 'x')       return 'X';
      if (utm.includes('youtube') || utm === 'yt')      return 'YouTube';
      if (utm.includes('instagram') || utm === 'ig')    return 'Instagram';
      if (utm.includes('linkedin'))                     return 'LinkedIn';
      if (utm.includes('reddit'))                       return 'Reddit';
      return utm.charAt(0).toUpperCase() + utm.slice(1);
    }
    if (!referrer) return 'Direct';
    try {
      const host = new URL(referrer).hostname.replace(/^(www\.|m\.|l\.)/, '');
      if (host.includes('google'))                      return 'Google';
      if (host.includes('facebook') || host === 'fb.com') return 'Facebook';
      if (host.includes('tiktok'))                      return 'TikTok';
      if (host === 'x.com' || host.includes('twitter') || host === 't.co') return 'X';
      if (host.includes('youtube') || host === 'youtu.be') return 'YouTube';
      if (host.includes('instagram'))                   return 'Instagram';
      if (host.includes('linkedin'))                    return 'LinkedIn';
      if (host.includes('reddit'))                      return 'Reddit';
      return 'Other';
    } catch { return 'Direct'; }
  }

  function categorizePageSection(page: string): string {
    const p = (page ?? '').split('?')[0].toLowerCase();
    if (p === '/' || p === '')                          return 'Landing Page';
    if (p.startsWith('/journal'))                       return 'Journal';
    if (p.startsWith('/blog'))                          return 'Blog';
    if (p.startsWith('/history'))                       return 'Trade History';
    if (p.startsWith('/analytics'))                     return 'Analytics';
    if (p.startsWith('/asset'))                         return 'Assets';
    if (p.startsWith('/accounts'))                      return 'Accounts';
    if (p.startsWith('/economic-calendar') || p.startsWith('/calendar')) return 'Economic Calendar';
    if (p.startsWith('/auth'))                          return 'Auth';
    return 'Other';
  }

  // ── Page-view tracking — skip admin IPs automatically ───────────────────────
  app.post("/api/track", async (req: Request, res: Response) => {
    try {
      const { page, sessionId, durationSeconds, referrer = '', utmSource = '' } =
        req.body as { page: string; sessionId?: string; durationSeconds?: number; referrer?: string; utmSource?: string };
      if (!page?.trim()) {
        console.warn('[Track] Missing page', { body: req.body ?? null, ip: getClientIp(req) });
        return res.status(400).json({ error: 'page required' });
      }
      const ip = getClientIp(req);
      const adminIps = await getAllAdminIps();
      if (adminIps.has(normalizeIp(ip))) return res.json({ ok: true, skipped: true });

      const referrerSource = parseReferrerSource(referrer, utmSource);
      const pageSection    = categorizePageSection(page.trim());

      const result = await db.execute(drizzleSql`
        INSERT INTO page_views (page, session_id, duration_seconds, ip_address, referrer_source, page_section)
        VALUES (${page.trim()}, ${sessionId ?? null}, ${durationSeconds ?? null}, ${ip}, ${referrerSource}, ${pageSection})
        RETURNING id
      `);

      // Geolocation runs async — does not block response
      const rowId = (result.rows?.[0] as any)?.id;
      if (rowId) {
        geolocateIp(ip).then(geo => {
          if (!geo) return;
          db.execute(drizzleSql`
            UPDATE page_views SET country = ${geo.country ?? null}, country_code = ${geo.countryCode ?? null}
            WHERE id = ${rowId}
          `).catch(() => {});
        }).catch(() => {});
      }

      return res.json({ ok: true });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── Return the caller's IP + geolocation + whether it's excluded ─────────────
  app.get("/api/track/my-ip", async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    const [adminIps, geo] = await Promise.all([getAllAdminIps(), geolocateIp(ip)]);
    res.json({ ip, isExcluded: adminIps.has(normalizeIp(ip)), configuredAdminIps: [...adminIps], geo });
  });

  // ── Admin access log (last 50 entries) ───────────────────────────────────────
  app.get("/api/admin/access-log", requireAdmin, async (_req: Request, res: Response) => {
    try {
      const rows = await db
        .select()
        .from(adminAccessLogs)
        .orderBy(drizzleSql`accessed_at DESC`)
        .limit(50);
      return res.json(rows);
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── Upload image (blog cover / inline) ───────────────────────────────────────
  app.post("/api/upload/image", requireAdmin, async (req: Request, res: Response) => {
    try {
      const { data: b64, mimeType } = req.body as { data: string; mimeType: string };
      if (!b64) return res.status(400).json({ error: 'data is required' });
      const ext = (mimeType || 'image/jpeg').split('/')[1]?.replace('jpeg', 'jpg') || 'jpg';
      const filename = `${Date.now()}_${Math.random().toString(36).slice(2)}.${ext}`;
      const uploadsDir = path.resolve(process.cwd(), 'uploads');
      if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
      fs.writeFileSync(path.join(uploadsDir, filename), Buffer.from(b64, 'base64'));
      return res.json({ url: `/uploads/${filename}` });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── Blog: public list (published only) ───────────────────────────────────────
  // ── WHY THE BLOG WAS SLOW, MEASURED RATHER THAN GUESSED ─────────────────────
  //
  // `/api/blog` was returning **2.23 MB** for eight posts, and the article page fetched it TWICE —
  // ~4.45 MB of JSON to show a category bar and five related links.
  //
  // My first guess was the article bodies. IT WAS WRONG, and measuring said so: `content` is
  // 27,480 bytes — **1.2%**. The real figure is `imageUrl`, at **2,301,540 bytes — 98.6%** — because
  // every cover image is stored as a `data:` URI, the whole picture base64-encoded INSIDE the row.
  // One post's image is 430 KB of text.
  //
  // That is the worst possible shape for a picture:
  //   * it cannot be cached as an image, so it is re-downloaded on every page that lists posts;
  //   * `loading="lazy"` on the <img> is INERT — the bytes already arrived inside the JSON;
  //   * base64 is ~33% larger than the binary it encodes;
  //   * and it all has to be parsed as JSON before anything renders.
  //
  // THE FIX IS TO STOP PUTTING PICTURES IN THE JSON. The list and the single post now hand back a
  // URL to `/api/blog/:id/image`, which serves the decoded bytes with a long cache header. The JSON
  // collapses to a few KB, the browser caches each image once, and lazy-loading starts working.
  // NOTHING IS MIGRATED — the rows keep their data URIs and are decoded on the way out, so this
  // cannot lose an image. Storing them as files at upload time is the deeper cleanup and is its own
  // task (OPEN.md).
  //
  // `content` is dropped from the LIST too. Nothing rendered it there; both public pages read it
  // only to find a fallback image, which is now derived here. `/api/blog/all` (admin) is untouched
  // and still carries `content`, which the editor needs.
  const firstMarkdownImage = (md: string): string => {
    const m = /!\[[^\]]*\]\(([^)\s]+)/.exec(md ?? '');
    return m ? m[1] : '';
  };

  /** A data URI becomes a cacheable URL; anything already a normal URL is left exactly as it is.
   *
   *  THE `?v=` IS WHAT MAKES THE PICTURE CACHEABLE FOR A YEAR. Without it the URL never changes when
   *  a post's cover is replaced, so the cache could only be held for an hour before going stale —
   *  and every visitor re-downloaded ~1.7 MB of covers every hour. Stamping the post's last-updated
   *  time into the URL means an edited cover gets a NEW url and appears immediately, while an
   *  unchanged one is fetched exactly once, ever. */
  const imageRef = (post: any): string => {
    const raw = post?.imageUrl || firstMarkdownImage(post?.content ?? '');
    if (typeof raw === 'string' && raw.startsWith('data:')) {
      const stamp = Date.parse(post?.updatedAt ?? post?.createdAt ?? '') || 0;
      return `/api/blog/${post.id}/image?v=${stamp}`;
    }
    return raw;
  };

  /** Same decision as `imageRef`, for a row from `getBlogPostsLight` — which carries only the first
   *  2,048 characters of each candidate rather than the whole column. The prefix is all that is
   *  needed to tell an embedded picture from a link. */
  const imageRefLight = (p: any): string => {
    const raw: string = p?.imageUrlHead || p?.contentImageHead || '';
    if (raw.startsWith('data:')) {
      const stamp = Date.parse(p?.updatedAt ?? p?.createdAt ?? '') || 0;
      return `/api/blog/${p.id}/image?v=${stamp}`;
    }
    return raw;
  };

  app.get("/api/blog", async (req: Request, res: Response) => {
    try {
      const { section } = req.query as { section?: string };
      const filters: { status?: string; section?: string } = { status: 'Published' };
      if (section) filters.section = section;

      // THE LIST NEVER READS THE COVERS OR THE ARTICLE BODIES. They are stored as base64 inside the
      // row, so selecting them cost ~2.3 MB of database reads to build a 6 KB reply — measured at
      // 1,391 ms on production. The fallback keeps the blog alive if the lighter query ever fails,
      // and says so loudly rather than degrading in silence.
      let rows: any[];
      try {
        rows = (await storage.getBlogPostsLight(filters)).map((p: any) => {
          const { imageUrlHead, contentImageHead, ...rest } = p;
          return { ...rest, imageUrl: imageRefLight(p) };
        });
      } catch (lightErr: any) {
        console.error('[blog] light list query failed, falling back to the full read:', lightErr?.message);
        rows = (await storage.getBlogPosts(filters)).map((p: any) => {
          const { content, ...rest } = p;
          return { ...rest, imageUrl: imageRef(p) };
        });
      }
      return res.json(rows);
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // Already-resized covers, so the same picture is not decoded and shrunk on every request.
  // Small and bounded on purpose: the box has 2 cores, and the browser cache does the real work —
  // this only stops a cold cache, a crawler or a burst of visitors re-doing identical CPU. Keyed by
  // post + version + width, so an edited cover can never be served from it.
  const coverCache = new Map<string, { type: string; buf: Buffer }>();
  const COVER_CACHE_MAX = 24;

  // The cover as an actual image, optionally resized.
  //
  // TWO THINGS MAKE THE BLOG SLOW WITHOUT THIS, both measured on production 2026-09-09:
  //   * the cards asked for FULL-SIZE pictures — 1.73 MB across 8 posts, to fill boxes a few
  //     hundred pixels wide. `?w=` serves one scaled to what is actually displayed.
  //   * they could only be cached for an hour, because the URL never changed when a cover did.
  //     With `?v=` in the URL (see `imageRef`) the answer is immutable and is kept for a year;
  //     replacing a post's picture produces a different URL, so it still updates at once.
  app.get("/api/blog/:id/image", async (req: Request, res: Response) => {
    try {
      const version = String((req.query.v as string) ?? '');
      // Width is clamped: an unbounded number from the query string is a CPU lever for anyone who
      // finds the URL, and nothing on the site displays a cover wider than 1600.
      const wantedRaw = parseInt(String(req.query.w ?? ''), 10);
      const wanted = Number.isFinite(wantedRaw) ? Math.min(Math.max(wantedRaw, 64), 1600) : 0;

      const key = `${req.params.id}:${version}:${wanted}`;
      const hit = coverCache.get(key);
      if (hit) {
        res.setHeader('Content-Type', hit.type);
        res.setHeader('Cache-Control', version ? 'public, max-age=31536000, immutable' : 'public, max-age=3600');
        res.setHeader('Content-Length', String(hit.buf.length));
        return res.end(hit.buf);
      }

      const post: any = await storage.getBlogPostById(req.params.id);
      const raw: string = post?.imageUrl || firstMarkdownImage(post?.content ?? '');
      if (!raw) return res.status(404).end();
      if (!raw.startsWith('data:')) return res.redirect(302, raw);
      const m = /^data:([^;,]+);base64,(.*)$/s.exec(raw);
      if (!m) return res.status(404).end();

      let type = m[1];
      let buf = Buffer.from(m[2], 'base64');

      if (wanted) {
        try {
          const sharp = (await import('sharp')).default;
          // `withoutEnlargement` means a small original is served as-is rather than blown up.
          buf  = await sharp(buf).rotate()
                   .resize({ width: wanted, withoutEnlargement: true })
                   .webp({ quality: 82 })
                   .toBuffer();
          type = 'image/webp';
        } catch (resizeErr: any) {
          // A PICTURE MUST NEVER FAIL TO APPEAR BECAUSE IT COULD NOT BE SHRUNK. Fall back to the
          // original bytes, which is exactly what was served before this existed.
          console.error('[blog] cover resize failed, serving the original:', resizeErr?.message);
        }
      }

      if (coverCache.size >= COVER_CACHE_MAX) {
        const oldest = coverCache.keys().next().value;
        if (oldest !== undefined) coverCache.delete(oldest);
      }
      coverCache.set(key, { type, buf });

      res.setHeader('Content-Type', type);
      res.setHeader('Cache-Control', version ? 'public, max-age=31536000, immutable' : 'public, max-age=3600');
      res.setHeader('Content-Length', String(buf.length));
      return res.end(buf);
    } catch {
      return res.status(404).end();
    }
  });

  // ── Blog: admin list (all posts) ─────────────────────────────────────────────
  app.get("/api/blog/all", requireAdmin, async (req: Request, res: Response) => {
    try {
      const { section } = req.query as { section?: string };
      const posts = await storage.getBlogPosts(section ? { section } : undefined);
      return res.json(posts);
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── Blog: single post (public) ───────────────────────────────────────────────
  app.get("/api/blog/:id", async (req: Request, res: Response) => {
    try {
      const post: any = await storage.getBlogPostById(req.params.id);
      if (!post) return res.status(404).json({ error: 'Post not found' });
      // THE COVER GOES OUT AS A URL, NOT AS 430 KB OF BASE64 INSIDE THE ARTICLE. The body still
      // travels here — this is the page that renders it — but the picture now streams alongside as
      // a cacheable image instead of blocking the JSON parse. See the note above `/api/blog`.
      return res.json({ ...post, imageUrl: imageRef(post) });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.get("/api/blog/:id/comments", async (req: Request, res: Response) => {
    try {
      const comments = await storage.getBlogComments(req.params.id);
      return res.json(comments);
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/blog/:id/comments", async (req: Request, res: Response) => {
    try {
      const { name = '', message = '' } = req.body as { name?: string; message?: string };
      if (!message.trim()) return res.status(400).json({ error: 'message is required' });
      const comment = await storage.createBlogComment({
        postId: req.params.id,
        name: name.trim() || 'Anonymous',
        message: message.trim(),
        reply: null,
        repliedAt: null,
      });
      createAdminNotification({
        category: 'message',
        title: 'New blog comment',
        body: `${name.trim() || 'Anonymous'} commented on a blog post`,
        meta: { post_id: req.params.id, name: name.trim() || 'Anonymous' },
      }).catch(() => {});
      return res.status(201).json(comment);
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.patch("/api/blog/comments/:id/reply", requireAdmin, async (req: Request, res: Response) => {
    try {
      const { reply = '' } = req.body as { reply?: string };
      if (!reply.trim()) return res.status(400).json({ error: 'reply is required' });
      const updated = await storage.updateBlogCommentReply(req.params.id, reply.trim());
      return res.json(updated);
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── Blog slug helpers ─────────────────────────────────────────────────────────
  function makeSlugBase(title: string): string {
    return title
      .toLowerCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9\s-]/g, '')
      .trim()
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 80);
  }

  async function uniqueSlug(base: string, excludeId?: string): Promise<string> {
    let candidate = base;
    let attempt   = 0;
    while (true) {
      const { rows } = await pool.query<{ id: string }>(
        `SELECT id FROM blog_posts WHERE slug = $1 LIMIT 1`, [candidate]
      );
      if (rows.length === 0 || (excludeId && rows[0].id === excludeId)) return candidate;
      attempt++;
      candidate = `${base}-${attempt + 1}`;
    }
  }

  // ── Blog: create post ─────────────────────────────────────────────────────────
  app.post("/api/blog", requireAdmin, async (req: Request, res: Response) => {
    try {
      const adminUser = (req as any).adminUser;
      const { title, excerpt, content, summary, category, author, date, readTime, imageUrl, videoUrl, status, section, signalData, authorData, publishAt, allowComments, allowSharing, slug: wantedSlug } = req.body;
      if (!title?.trim()) return res.status(400).json({ error: 'title is required' });
      // An author may set the address themselves; fall back to the title only when they have not.
      const slug = await uniqueSlug(makeSlugBase((wantedSlug || title).trim()));
      const post = await storage.createBlogPost({
        slug,
        title: title.trim(),
        excerpt: excerpt ?? '',
        content: content ?? '',
        summary: summary ?? '',
        category: category ?? 'Analysis',
        author: author || adminUser?.user_metadata?.full_name || adminUser?.email || 'Admin',
        authorId: adminUser?.id,
        date: date || new Date().toLocaleDateString('en-US', { month: 'short', day: '2-digit' }),
        // WORKED OUT FROM THE ARTICLE, NOT ASSUMED. This was `readTime ?? '5 min'`, one of eleven
        // places that hardcoded five minutes — which is why every published post claimed ~5 minutes
        // while the real articles ran from 190 to 659 words. An author's own wording still wins.
        readTime: (readTime && String(readTime).trim()) || readingTime(content ?? ''),
        imageUrl: imageUrl ?? '',
        videoUrl: videoUrl ?? '',
        // SCHEDULED IS A REAL STATE, not a label. A post with a publish_at in the future is stored
        // as 'Scheduled' and is invisible to the public list until the sweep in
        // server/lib/backgroundServices.ts reaches that time.
        status: publishAt && new Date(publishAt) > new Date() ? 'Scheduled' : (status ?? 'Draft'),
        publishAt: publishAt ? new Date(publishAt) : null,
        allowComments: allowComments !== false,
        allowSharing:  allowSharing !== false,
        section: section ?? 'blog',
        signalData: signalData ?? null,
        authorData: authorData ?? null,
      });
      return res.status(201).json(post);
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── Blog: update post ─────────────────────────────────────────────────────────
  app.patch("/api/blog/:id", requireAdmin, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const body = { ...req.body };
      // Regenerate slug only when title changes and no explicit slug was provided
      if (body.title?.trim() && !body.slug) {
        body.slug = await uniqueSlug(makeSlugBase(body.title.trim()), id);
      }
      // Same rule as the create path: a future publish_at means Scheduled, and clearing it means
      // the post stops being scheduled.
      if ('publishAt' in body) {
        const when = body.publishAt ? new Date(body.publishAt) : null;
        body.publishAt = when;
        if (when && when > new Date()) body.status = 'Scheduled';
        else if (body.status === 'Scheduled') body.status = 'Published';
      }

      // An author who CLEARS the read-time field is asking for it to be worked out again, not for a
      // blank. Only an explicitly empty value triggers this: leaving the field out of a partial
      // update still means "do not touch it".
      if ('readTime' in body && !String(body.readTime ?? '').trim() && typeof body.content === 'string') {
        body.readTime = readingTime(body.content);
      }
      const updated = await storage.updateBlogPost(id, body);
      if (!updated) return res.status(404).json({ error: 'Post not found' });
      return res.json(updated);
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── Blog: delete post ─────────────────────────────────────────────────────────
  app.delete("/api/blog/:id", requireAdmin, async (req: Request, res: Response) => {
    try {
      const { id } = req.params;
      const ok = await storage.deleteBlogPost(id);
      if (!ok) return res.status(404).json({ error: 'Post not found' });
      return res.json({ success: true });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── Internal bridge API (Python bridge → Node.js) ──────────────────────────
  // All routes under /api/internal are protected by BRIDGE_SECRET.
  // Only the copy trading bridge container calls these — never the browser.

  const requireBridgeSecret = (req: Request, res: Response, next: NextFunction) => {
    const secret = process.env.BRIDGE_SECRET;
    if (!secret || req.headers['x-bridge-secret'] !== secret)
      return res.status(403).json({ error: 'Forbidden' });
    next();
  };

  // Bridge fetches this on startup to know which MT5 master accounts to monitor.
  app.get('/api/internal/active-providers', requireBridgeSecret, async (req: Request, res: Response) => {
    try {
      const rows = await pool.query<{
        id: string; login_id: string; broker_server: string; password_enc: string;
      }>(`
        SELECT cm.id, ca.login_id, ca.broker_server, ca.password_enc
        FROM   copy_masters  cm
        JOIN   copy_accounts ca ON ca.id = cm.account_id
        WHERE  cm.is_active = TRUE AND cm.source_type = 'mt5'
      `);
      const providers = rows.rows.map(r => ({
        id:       r.id,
        login:    r.login_id,
        server:   r.broker_server,
        password: safeDecrypt(r.password_enc) ?? '',
      }));
      return res.json(providers);
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── Background: process soft-deletion queue ───────────────────────────────────
  const runScheduledDeletions = async () => {
    try {
      const due = await db.select({ id: userProfiles.id }).from(userProfiles)
        .where(and(isNotNull(userProfiles.deleteAfter), lt(userProfiles.deleteAfter, new Date())));
      for (const { id } of due) {
        try {
          if (supabaseAdmin) await supabaseAdmin.auth.admin.deleteUser(id);
          await db.delete(userProfiles).where(eq(userProfiles.id, id));
          console.log(`[Scheduled Delete] removed user ${id}`);
        } catch (e: any) {
          console.error(`[Scheduled Delete] failed for ${id}:`, e.message);
        }
      }
    } catch (e: any) {
      console.error('[Scheduled Delete] query error:', e.message);
    }
  };
  runScheduledDeletions();
  setInterval(runScheduledDeletions, 30 * 60 * 1000);

  const httpServer = createServer(app);
  return httpServer;
}
