import { db } from './db';
import { sql } from 'drizzle-orm';

export async function initializeDatabase() {
  try {
    console.log('[Database] Initializing schema...');

    // Drop legacy FK constraints that reference the local users table.
    // These break when Supabase auth UUIDs are used as user_id since they
    // don't exist in the local users table.
    const dropConstraints = [
      `ALTER TABLE trading_sessions DROP CONSTRAINT IF EXISTS trading_sessions_user_id_fkey`,
      `ALTER TABLE journal_entries  DROP CONSTRAINT IF EXISTS journal_entries_user_id_fkey`,
      `ALTER TABLE journal_entries  DROP CONSTRAINT IF EXISTS journal_entries_session_id_fkey`,
      `ALTER TABLE trades           DROP CONSTRAINT IF EXISTS trades_user_id_fkey`,
      `ALTER TABLE copy_accounts    DROP CONSTRAINT IF EXISTS copy_accounts_user_id_fkey`,
      `ALTER TABLE copy_masters     DROP CONSTRAINT IF EXISTS copy_masters_user_id_fkey`,
      `ALTER TABLE copy_followers   DROP CONSTRAINT IF EXISTS copy_followers_user_id_fkey`,
    ];
    for (const stmt of dropConstraints) {
      try {
        console.log(`[Database] Running constraint cleanup: ${stmt}`);
        await db.execute(sql.raw(stmt));
        console.log(`[Database] Constraint cleanup OK`);
      } catch (err: any) {
        console.warn(`[Database] Constraint cleanup skipped/failed: ${err?.message ?? String(err)}`);
      }
    }

    // Create all required tables with proper definitions
    const createTableStatements = [
      // Users table
      `CREATE TABLE IF NOT EXISTS users (
        id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        username TEXT NOT NULL UNIQUE,
        password TEXT NOT NULL
      )`,

      // User profiles — maps Supabase auth UUIDs to application roles.
      // This is the single source of truth for authorization.
      `CREATE TABLE IF NOT EXISTS user_profiles (
        id VARCHAR PRIMARY KEY,
        email TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user',
        full_name TEXT DEFAULT '',
        country TEXT DEFAULT '',
        plan TEXT DEFAULT 'Free',
        subscription_status TEXT DEFAULT 'free',
        subscription_ends_at TIMESTAMP,
        journal_access_ends_at TIMESTAMP,
        journal_access_granted_by VARCHAR,
        status TEXT DEFAULT 'Active',
        banned_at TIMESTAMP,
        ban_reason TEXT,
        win_rate TEXT DEFAULT '',
        avatar_url TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      )`,
      
      // Trades table
      `CREATE TABLE IF NOT EXISTS trades (
        id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id VARCHAR,
        symbol TEXT NOT NULL,
        type TEXT NOT NULL,
        strategy TEXT NOT NULL,
        entry_price DECIMAL(12, 5) NOT NULL,
        exit_price DECIMAL(12, 5) NOT NULL,
        stop_loss DECIMAL(12, 5),
        take_profit DECIMAL(12, 5),
        quantity DECIMAL(10, 5) NOT NULL,
        pnl DECIMAL(10, 2) NOT NULL,
        pnl_percent DECIMAL(10, 2) NOT NULL,
        risk_reward TEXT,
        outcome TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        entry_reason TEXT NOT NULL,
        lesson TEXT,
        signal_id VARCHAR,
        entry_date TIMESTAMP,
        exit_date TIMESTAMP NOT NULL,
        duration TEXT NOT NULL,
        asset_class TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      )`,
      
      // Trading Sessions table (CRITICAL)
      `CREATE TABLE IF NOT EXISTS trading_sessions (
        id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id VARCHAR,
        session_name TEXT NOT NULL,
        starting_balance DECIMAL(12, 2) NOT NULL,
        status TEXT DEFAULT 'active',
        created_at TIMESTAMP DEFAULT NOW()
      )`,
      
      // Journal Entries table
      `CREATE TABLE IF NOT EXISTS journal_entries (
        id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id VARCHAR,
        session_id VARCHAR,
        instrument TEXT,
        pair_category TEXT,
        direction TEXT,
        order_type TEXT,
        entry_price DECIMAL(12, 5),
        stop_loss DECIMAL(12, 5),
        take_profit DECIMAL(12, 5),
        stop_loss_distance DECIMAL(10, 2),
        take_profit_distance DECIMAL(10, 2),
        lot_size DECIMAL(10, 5),
        risk_reward DECIMAL(6, 2),
        risk_percent DECIMAL(5, 2),
        spread_at_entry DECIMAL(6, 2),
        entry_time TEXT,
        exit_time TEXT,
        day_of_week TEXT,
        trade_duration TEXT,
        entry_tf TEXT,
        analysis_tf TEXT,
        context_tf TEXT,
        outcome TEXT,
        profit_loss DECIMAL(10, 2),
        pips_gained_lost DECIMAL(10, 2),
        account_balance DECIMAL(12, 2),
        commission DECIMAL(8, 2),
        mae DECIMAL(10, 2),
        mfe DECIMAL(10, 2),
        planned_rr TEXT,
        achieved_rr TEXT,
        monetary_risk DECIMAL(10, 2),
        potential_reward DECIMAL(10, 2),
        primary_exit_reason TEXT,
        session_name TEXT,
        session_phase TEXT,
        entry_time_utc TEXT,
        timing_context TEXT,
        ai_extracted JSONB,
        manual_fields JSONB,
        created_at TIMESTAMP DEFAULT NOW()
      )`,
      
      // Economic Events table
      `CREATE TABLE IF NOT EXISTS economic_events (
        id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        title TEXT NOT NULL,
        description TEXT,
        event_type TEXT NOT NULL,
        country TEXT NOT NULL,
        country_code TEXT,
        region TEXT NOT NULL,
        currency TEXT NOT NULL,
        impact_level TEXT NOT NULL,
        event_time TIMESTAMP WITH TIME ZONE NOT NULL,
        expected_value TEXT,
        previous_value TEXT,
        actual_value TEXT,
        unit TEXT,
        futures_implied_expectation TEXT,
        expert_sentiment TEXT,
        pre_release_sentiment TEXT,
        post_release_sentiment TEXT,
        surprise_factor TEXT,
        market_impact_analysis TEXT,
        currency_pair_impacts TEXT,
        stock_impacts TEXT,
        affected_currencies TEXT[],
        affected_stocks TEXT[],
        is_released BOOLEAN DEFAULT false,
        telegram_notified BOOLEAN DEFAULT false,
        source_site TEXT,
        source_url TEXT,
        last_scraped TIMESTAMP DEFAULT NOW(),
        created_at TIMESTAMP DEFAULT NOW()
      )`,
      
      // Telegram Subscribers table
      `CREATE TABLE IF NOT EXISTS telegram_subscribers (
        id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        chat_id TEXT NOT NULL UNIQUE,
        phone_number TEXT,
        username TEXT,
        first_name TEXT,
        last_name TEXT,
        is_active BOOLEAN DEFAULT true,
        created_at TIMESTAMP DEFAULT NOW()
      )`,
      
      // Notifications table
      `CREATE TABLE IF NOT EXISTS notifications (
        id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        impact_level TEXT,
        metadata TEXT,
        is_read BOOLEAN DEFAULT false,
        created_at TIMESTAMP DEFAULT NOW()
      )`,
      
      // Trading Signals table
      `CREATE TABLE IF NOT EXISTS trading_signals (
        id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        symbol TEXT NOT NULL,
        asset_class TEXT NOT NULL,
        type TEXT NOT NULL,
        strategy TEXT NOT NULL,
        entry_price DECIMAL(12, 5) NOT NULL,
        stop_loss DECIMAL(12, 5) NOT NULL,
        take_profit DECIMAL(12, 5) NOT NULL,
        risk_reward_ratio DECIMAL(5, 2) NOT NULL,
        primary_timeframe TEXT NOT NULL,
        confirmation_timeframe TEXT,
        execution_timeframe TEXT,
        overall_confidence INTEGER NOT NULL,
        interest_rate_diff_score DECIMAL(5, 2),
        interest_rate_diff_value DECIMAL(5, 2),
        interest_rate_notes TEXT,
        inflation_impact_score DECIMAL(5, 2),
        inflation_differential DECIMAL(5, 2),
        inflation_notes TEXT,
        trend_score DECIMAL(5, 2),
        trend_direction TEXT,
        trend_strength TEXT,
        trend_timeframes TEXT[],
        smc_score DECIMAL(5, 2),
        institutional_candle_detected BOOLEAN DEFAULT false,
        institutional_candle_data JSONB,
        order_block_type TEXT,
        order_block_level DECIMAL(12, 5),
        fvg_detected BOOLEAN DEFAULT false,
        fvg_level DECIMAL(12, 5),
        liquidity_sweep BOOLEAN DEFAULT false,
        liquidity_sweep_level DECIMAL(12, 5),
        breaker_block_detected BOOLEAN DEFAULT false,
        boc_choch_detected TEXT,
        smc_factors TEXT[],
        technical_reasons TEXT[],
        market_context TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        strength TEXT,
        zones_tested INTEGER DEFAULT 0,
        expires_at TIMESTAMP,
        executed_at TIMESTAMP,
        invalidated_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )`,
      
      // Pending Setups table
      `CREATE TABLE IF NOT EXISTS pending_setups (
        id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        symbol TEXT NOT NULL,
        asset_class TEXT NOT NULL,
        type TEXT NOT NULL,
        setup_stage TEXT NOT NULL,
        potential_strategy TEXT,
        current_price DECIMAL(12, 5) NOT NULL,
        primary_timeframe TEXT NOT NULL,
        confirmation_timeframe TEXT,
        interest_rate_bias TEXT,
        inflation_bias TEXT,
        trend_bias TEXT,
        choch_detected BOOLEAN DEFAULT false,
        choch_direction TEXT,
        liquidity_sweep_detected BOOLEAN DEFAULT false,
        supply_demand_zone_targeted BOOLEAN DEFAULT false,
        zone_level DECIMAL(12, 5),
        zone_mitigated BOOLEAN DEFAULT false,
        levels_broken INTEGER DEFAULT 0,
        confirmations_pending TEXT[],
        setup_notes TEXT[],
        market_context TEXT,
        last_checked_price DECIMAL(12, 5),
        last_checked_at TIMESTAMP DEFAULT NOW(),
        ready_for_signal BOOLEAN DEFAULT false,
        invalidated BOOLEAN DEFAULT false,
        invalidation_reason TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )`,
      
      // Interest Rates table
      `CREATE TABLE IF NOT EXISTS interest_rates (
        id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        country TEXT NOT NULL,
        currency TEXT NOT NULL UNIQUE,
        central_bank TEXT NOT NULL,
        central_bank_code TEXT NOT NULL,
        current_rate DECIMAL(6, 3) NOT NULL,
        previous_rate DECIMAL(6, 3),
        change_in_bps INTEGER DEFAULT 0,
        last_meeting TEXT,
        next_meeting TEXT,
        last_updated TIMESTAMP DEFAULT NOW(),
        created_at TIMESTAMP DEFAULT NOW()
      )`,

      // ── Copy Trading Tables ──────────────────────────────────────────────

      // MT5 / broker account credentials (encrypted at rest)
      `CREATE TABLE IF NOT EXISTS copy_accounts (
        id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id VARCHAR,
        nickname TEXT NOT NULL,
        platform TEXT NOT NULL,
        broker_server TEXT,
        login_id TEXT NOT NULL,
        password_enc TEXT NOT NULL,
        role TEXT NOT NULL,
        is_active BOOLEAN DEFAULT true,
        symbol_prefix TEXT,
        symbol_suffix TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )`,

      // Signal provider / master account profiles
      `CREATE TABLE IF NOT EXISTS copy_masters (
        id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id VARCHAR,
        account_id VARCHAR REFERENCES copy_accounts(id),
        source_type TEXT NOT NULL,
        strategy_name TEXT,
        description TEXT,
        trading_style TEXT,
        primary_market TEXT,
        is_public BOOLEAN DEFAULT true,
        require_approval BOOLEAN DEFAULT false,
        show_open_trades BOOLEAN DEFAULT true,
        is_active BOOLEAN DEFAULT false,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )`,

      // Telegram signal source configuration
      `CREATE TABLE IF NOT EXISTS telegram_signal_sources (
        id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        master_id VARCHAR REFERENCES copy_masters(id),
        bot_token_enc TEXT,
        phone_number TEXT,
        api_id TEXT,
        api_hash_enc TEXT,
        channel_name TEXT,
        channel_type TEXT,
        multi_channel BOOLEAN DEFAULT false,
        filter_sender TEXT,
        entry_keyword TEXT,
        sl_keyword TEXT,
        tp_keyword TEXT,
        symbol_keyword TEXT,
        execute_no_sl BOOLEAN DEFAULT false,
        execute_no_tp BOOLEAN DEFAULT true,
        use_first_tp_only BOOLEAN DEFAULT true,
        auto_update BOOLEAN DEFAULT false,
        is_active BOOLEAN DEFAULT false,
        session_file TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )`,

      // Follower account copy settings per master subscription
      `CREATE TABLE IF NOT EXISTS copy_followers (
        id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id VARCHAR,
        account_id VARCHAR REFERENCES copy_accounts(id),
        master_id VARCHAR REFERENCES copy_masters(id),
        lot_mode TEXT NOT NULL DEFAULT 'mult',
        lot_multiplier DECIMAL(6, 2) DEFAULT 1.0,
        fixed_lot DECIMAL(8, 2),
        risk_percent DECIMAL(5, 2) DEFAULT 1.0,
        direction TEXT DEFAULT 'same',
        symbol_whitelist TEXT[],
        symbol_blacklist TEXT[],
        max_open_trades INTEGER DEFAULT 10,
        trade_delay_sec INTEGER DEFAULT 0,
        pause_inactive BOOLEAN DEFAULT true,
        pause_on_dd BOOLEAN DEFAULT true,
        session_filter BOOLEAN DEFAULT false,
        active_sessions TEXT[],
        max_dd_percent DECIMAL(5, 2),
        max_daily_loss DECIMAL(10, 2),
        notif_disconnect BOOLEAN DEFAULT true,
        notif_exec_fail BOOLEAN DEFAULT true,
        notif_dd_warn BOOLEAN DEFAULT true,
        notif_daily_warn BOOLEAN DEFAULT true,
        is_active BOOLEAN DEFAULT false,
        risk_accepted BOOLEAN DEFAULT false,
        deployed_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )`,

      // Normalised master trade events (one row per signal)
      `CREATE TABLE IF NOT EXISTS copy_trades_master (
        id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        master_id VARCHAR REFERENCES copy_masters(id),
        external_id TEXT NOT NULL,
        source TEXT NOT NULL,
        symbol TEXT NOT NULL,
        action TEXT NOT NULL,
        event_type TEXT NOT NULL,
        volume DECIMAL(10, 2),
        entry_price DECIMAL(12, 5),
        stop_loss DECIMAL(12, 5),
        take_profit DECIMAL(12, 5),
        closed_price DECIMAL(12, 5),
        raw_payload JSONB,
        status TEXT DEFAULT 'pending',
        created_at TIMESTAMP DEFAULT NOW()
      )`,

      // Follower execution records mapped to each master trade
      `CREATE TABLE IF NOT EXISTS copy_trades_follower (
        id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        master_trade_id VARCHAR REFERENCES copy_trades_master(id),
        follower_id VARCHAR REFERENCES copy_followers(id),
        external_id TEXT,
        symbol TEXT NOT NULL,
        action TEXT NOT NULL,
        event_type TEXT NOT NULL,
        volume DECIMAL(10, 2),
        entry_price DECIMAL(12, 5),
        stop_loss DECIMAL(12, 5),
        take_profit DECIMAL(12, 5),
        closed_price DECIMAL(12, 5),
        status TEXT DEFAULT 'pending',
        error_message TEXT,
        retry_count INTEGER DEFAULT 0,
        executed_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW()
      )`,

      // Full audit log for every copy trading action
      `CREATE TABLE IF NOT EXISTS copy_execution_logs (
        id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        follower_id VARCHAR REFERENCES copy_followers(id),
        trade_id VARCHAR,
        level TEXT NOT NULL,
        event TEXT NOT NULL,
        message TEXT NOT NULL,
        metadata JSONB,
        created_at TIMESTAMP DEFAULT NOW()
      )`,

      // ── Trader-AI chat persistence ────────────────────────────────────────
      `CREATE TABLE IF NOT EXISTS ai_chats (
        id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id VARCHAR NOT NULL,
        session_id VARCHAR,
        title TEXT NOT NULL DEFAULT 'New chat',
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )`,

      `CREATE TABLE IF NOT EXISTS ai_chat_messages (
        id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        chat_id VARCHAR NOT NULL REFERENCES ai_chats(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      )`,

      `CREATE TABLE IF NOT EXISTS admin_notifications (
        id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        category TEXT NOT NULL DEFAULT 'alert',
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        meta TEXT,
        is_read BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMP DEFAULT NOW()
      )`,

      `CREATE TABLE IF NOT EXISTS page_views (
        id              VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        page            TEXT NOT NULL,
        session_id      TEXT,
        duration_seconds INTEGER,
        ip_address      TEXT,
        referrer_source TEXT,
        page_section    TEXT,
        country         TEXT,
        country_code    TEXT,
        viewed_at       TIMESTAMP DEFAULT NOW()
      )`,

      `CREATE TABLE IF NOT EXISTS email_tracking (
        id           VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id      VARCHAR,
        campaign_ref TEXT,
        token        TEXT NOT NULL UNIQUE,
        opened_at    TIMESTAMP,
        sent_at      TIMESTAMP DEFAULT NOW()
      )`,

    ];
    
    for (const statement of createTableStatements) {
      try {
        console.log(`[Database] Creating statement: ${statement.slice(0, 90)}...`);
        await db.execute(sql.raw(statement));
      } catch (err) {
        const error = err as any;
        if (!error?.message?.includes('already exists') && !error?.message?.includes('duplicate')) {
          console.error(`[Database] Table creation FAILED: ${error?.message}`);
          console.error(`[Database] Statement: ${statement.slice(0, 120)}...`);
        }
      }
    }

    // ── Column additions for existing tables (safe — IF NOT EXISTS) ──────────
    const columnAdditions = [
      `ALTER TABLE trading_sessions ADD COLUMN IF NOT EXISTS broker_timezone INTEGER DEFAULT 2`,
      `ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS avatar_url TEXT`,
      `ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS full_name  TEXT DEFAULT ''`,
      `ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS country    TEXT DEFAULT ''`,
      `ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS plan       TEXT DEFAULT 'Free'`,
      `ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS subscription_status TEXT DEFAULT 'free'`,
      `ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS subscription_ends_at TIMESTAMP`,
      `ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS journal_access_ends_at TIMESTAMP`,
      `ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS journal_access_granted_by VARCHAR`,
      `ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS status     TEXT DEFAULT 'Active'`,
      `ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS win_rate    TEXT DEFAULT ''`,
      `ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS delete_after TIMESTAMP`,
      `ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS leaderboard_hidden BOOLEAN DEFAULT false`,
      `ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS leaderboard_opt_in BOOLEAN DEFAULT false`,
      `ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS candle_pattern TEXT`,
      `ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS primary_signals TEXT`,
      `ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS secondary_signals TEXT`,
      `ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS indicator_state TEXT`,
      `ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS liquidity_targets TEXT`,
      `ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS higher_tf_context TEXT`,
      `ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS analysis_tf_context TEXT`,
      `ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS entry_tf_context TEXT`,
      `ALTER TABLE journal_entries ADD COLUMN IF NOT EXISTS other_confluences TEXT`,

      // page_views — columns added for traffic analytics feature
      `ALTER TABLE page_views ADD COLUMN IF NOT EXISTS ip_address       TEXT`,
      `ALTER TABLE page_views ADD COLUMN IF NOT EXISTS referrer_source  TEXT`,
      `ALTER TABLE page_views ADD COLUMN IF NOT EXISTS page_section     TEXT`,
      `ALTER TABLE page_views ADD COLUMN IF NOT EXISTS country          TEXT`,
      `ALTER TABLE page_views ADD COLUMN IF NOT EXISTS country_code     TEXT`,
    ];
    for (const stmt of columnAdditions) {
      try {
        console.log(`[Database] Applying column change: ${stmt}`);
        await db.execute(sql.raw(stmt));
      } catch (err: any) {
        console.warn(`[Database] Column change skipped/failed: ${err?.message ?? String(err)}`);
      }
    }

    // ── blog_posts (must exist before blog_comments) ─────────────────────────
    try {
      await db.execute(sql.raw(`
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
          summary     TEXT DEFAULT '',
          video_url   TEXT DEFAULT '',
          created_at  TIMESTAMPTZ DEFAULT NOW(),
          updated_at  TIMESTAMPTZ DEFAULT NOW()
        )
      `));
      console.log('[Database] blog_posts table ready');
      // Add slug column if it doesn't exist yet (migration for existing tables)
      await db.execute(sql.raw(`ALTER TABLE blog_posts ADD COLUMN IF NOT EXISTS slug TEXT UNIQUE`));
      // Back-fill slugs for any existing rows that don't have one
      await db.execute(sql.raw(`
        UPDATE blog_posts
        SET slug = regexp_replace(
          regexp_replace(
            regexp_replace(lower(trim(title)), '[^a-z0-9\\s-]', '', 'g'),
            '\\s+', '-', 'g'
          ), '-{2,}', '-', 'g'
        ) || '-' || substring(id, 1, 8)
        WHERE slug IS NULL OR slug = ''
      `));
    } catch (e: any) {
      console.warn('[Database] Could not ensure blog_posts table:', e.message);
    }

    // ── price_alerts ─────────────────────────────────────────────────────────
    try {
      await db.execute(sql.raw(`
        CREATE TABLE IF NOT EXISTS price_alerts (
          id            VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id       VARCHAR NOT NULL,
          symbol        TEXT NOT NULL,
          asset_class   TEXT NOT NULL DEFAULT 'forex',
          target_price  DECIMAL(15, 8) NOT NULL,
          direction     TEXT NOT NULL,
          proximity_pct DECIMAL(5, 3) DEFAULT 0,
          is_triggered  BOOLEAN DEFAULT false,
          triggered_at  TIMESTAMP,
          created_at    TIMESTAMP DEFAULT NOW()
        )
      `));
      console.log('[Database] price_alerts table ready');
    } catch (e: any) {
      console.warn('[Database] Could not ensure price_alerts table:', e.message);
    }

    // ── blog_comments (depends on blog_posts existing first) ─────────────────
    try {
      await db.execute(sql.raw(`
        CREATE TABLE IF NOT EXISTS blog_comments (
          id          VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
          post_id     VARCHAR NOT NULL REFERENCES blog_posts(id) ON DELETE CASCADE,
          name        TEXT NOT NULL,
          message     TEXT NOT NULL,
          reply       TEXT,
          replied_at  TIMESTAMP,
          created_at  TIMESTAMP DEFAULT NOW()
        )
      `));
      await db.execute(sql.raw(`CREATE INDEX IF NOT EXISTS idx_blog_comments_post_id ON blog_comments (post_id)`));
      console.log('[Database] blog_comments table ready');
    } catch (e: any) {
      console.warn('[Database] Could not ensure blog_comments table:', e.message);
    }

    // ── Indexes & constraints added after table creation ─────────────────────
    const indexStatements = [
      // NO "ONE ROW PER (master, external_id)" RULE (removed 18 Nov 2026, docs/OPEN.md D75). It was made for an old
      // insert_master_trade(... ON CONFLICT DO NOTHING) that no longer exists. The copy dispatcher records SEVERAL
      // events under one order/position number by design — PLACED then each AMENDED; OPEN, REDUCE, CLOSE — and guards
      // real duplicates itself (copy_platform/dispatcher.py). With the rule in place the 2nd event crashed the save
      // (10x on 18 Nov), and a master's CLOSE would never have reached its followers.
      `DROP INDEX IF EXISTS idx_copy_trades_master_dedup`,
      `CREATE INDEX IF NOT EXISTS idx_copy_trades_master_lookup
         ON copy_trades_master (master_id, external_id, event_type)`,
    ];

    for (const stmt of indexStatements) {
      try {
        console.log(`[Database] Creating index: ${stmt}`);
        await db.execute(sql.raw(stmt));
      } catch (err) {
        const error = err as any;
        if (!error?.message?.includes('already exists') && !error?.message?.includes('duplicate')) {
          console.error(`[Database] Index creation FAILED: ${error?.message}`);
        }
      }
    }

    // Purge pre-feature page_views rows (recorded before referrer/section/country
    // columns existed — all NULL, no analytics value, likely admin self-visits).
    // Safe to re-run: new visits always populate these columns, so after the
    // first deploy this delete matches zero rows and does nothing.
    try {
      const pvResult = await db.execute(sql.raw(`
        DELETE FROM page_views
        WHERE referrer_source IS NULL
          AND page_section IS NULL
          AND country IS NULL
      `));
      const deleted = (pvResult as any)?.rowCount ?? 0;
      if (deleted > 0) {
        console.log(`[Database] Cleared ${deleted} pre-feature page_views rows — analytics starts fresh`);
      }
    } catch (err) {
      console.warn('[Database] page_views cleanup skipped:', (err as any)?.message);
    }

    // Purge journal entries that reference a session which no longer exists.
    // This covers any orphans left behind by incomplete past deletes.
    try {
      const orphanResult = await db.execute(sql.raw(`
        DELETE FROM journal_entries
        WHERE session_id IS NOT NULL
          AND session_id NOT IN (SELECT id FROM trading_sessions)
      `));
      const deleted = (orphanResult as any)?.rowCount ?? 0;
      if (deleted > 0) {
        console.log(`[Database] Cleaned up ${deleted} orphaned journal entry/entries from deleted sessions`);
      }
    } catch (err) {
      console.warn('[Database] Orphan cleanup skipped:', (err as any)?.message);
    }

    console.log('[Database] Schema initialization complete - all tables created');
    return true;
  } catch (error) {
    console.error('[Database] Fatal initialization error:', (error as any)?.message);
    console.error('[Database] Full error:', error);
    return false;
  }
}
