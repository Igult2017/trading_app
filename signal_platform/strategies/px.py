"""
PX — Chart Pattern Strategy (renamed from CX for DM testing).

Identifies classical chart patterns on 4HR and 1HR timeframes:
- 4HR patterns → entry signals on 5M timeframe
- 1HR patterns → entry signals on 1M timeframe

Patterns (from "Mastering Chart Patterns" by Lalit Mohanty):
- Wedges (Rising/Falling) — converging trendlines, continuation/reversal
- Flags — short-term continuation, rectangular consolidation after flagpole
- Double Tops/Bottoms — reversal, two equal peaks/troughs
- Head and Shoulders — reversal, three peaks with middle highest
- Pennants — short-term continuation, symmetrical triangle consolidation
- Rectangles — horizontal support/resistance, continuation/reversal
"""

import logging
from core.base_strategy import BaseStrategy
from core.types import (Session, Trend, NewsStance, NewsImpact,
                        StrategyResult, TF, Signal, Direction)
from core.strategy_context import StrategyContext
from shared.pip import pip_size
from shared.mtf_utils import closed_only

log = logging.getLogger(__name__)

# Pairs that commonly show clean chart patterns
PX_INSTRUMENTS = [
    "EUR/USD", "GBP/USD", "USD/JPY", "GBP/JPY",
    "XAU/USD", "BTC/USD"
]

# Minimum risk:reward for any PX signal
MIN_RR = 2.0

# Minimum confidence threshold
MIN_CONFIDENCE = 0.65


class PXStrategy(BaseStrategy):
    name    = "PX"
    id      = "px"
    enabled = True

    # 4HR = pattern detection timeframe (primary)
    # 1HR = secondary pattern detection timeframe
    # 5M  = entry timeframe for 4HR patterns
    # 1M  = entry timeframe for 1HR patterns
    required_timeframes = [TF.H4, TF.H1, TF.M5, TF.M1]
    optional_timeframes = [TF.H2, TF.M15]  # HTF confluence / bonus

    # PX needs spread for precise entry/stop calculation
    requires_spread     = True
    # Session awareness for pattern validity
    requires_session    = True
    # News filter to avoid pattern breakouts during high-impact news
    requires_news       = True
    # Volatility for pattern quality assessment
    requires_volatility = True

    # All major sessions — patterns form in any session
    allowed_sessions    = [Session.ASIAN, Session.LONDON, Session.NEW_YORK]
    allowed_trends      = [Trend.UPTREND, Trend.DOWNTREND, Trend.RANGING]
    allowed_instruments = PX_INSTRUMENTS
    news_stance         = NewsStance.AVOID_HIGH_ONLY
    news_impact_filter  = [NewsImpact.HIGH]

    # Bar counts: need enough history for pattern formation
    # H4: 200 bars (~33 days) for pattern formation
    # H1: 500 bars (~21 days) for pattern formation
    # M5: 300 bars (~25 hours) for entry refinement
    # M1: 500 bars (~8 hours) for entry refinement
    candle_counts = {
        TF.H4:  200,
        TF.H1:  500,
        TF.M5:  300,
        TF.M1:  500,
        TF.H2:  150,  # optional
        TF.M15: 200,  # optional
    }

    async def analyze(self, context: StrategyContext) -> StrategyResult:
        """Analyze chart patterns on 4HR and 1HR, generate entry signals on 5M/1M."""
        from strategies.cx_patterns import (
            detect_wedges,
            detect_flags,
            detect_double_top_bottom,
            detect_head_shoulders,
            detect_pennants,
            detect_rectangles,
        )
        from strategies.cx_entry import refine_entry_on_lower_tf
        from shared.mtf_utils import closed_only

        result = StrategyResult()

        # Get candles for each timeframe
        h4_candles = context.candles.get(TF.H4)
        h1_candles = context.candles.get(TF.H1)
        m5_candles = context.candles.get(TF.M5)
        m1_candles = context.candles.get(TF.M1)

        if len(h4_candles) < 50 or len(h1_candles) < 100:
            return StrategyResult.empty()

        # Use only closed candles for pattern detection
        h4_closed = closed_only(h4_candles)
        h1_closed = closed_only(h1_candles)

        symbol = context.symbol
        pip = pip_size(symbol) or 0.0001

        # ─────────────────────────────────────────────────────────────────
        # 4HR PATTERNS → 5M ENTRY
        # ─────────────────────────────────────────────────────────────────
        h4_patterns = []

        # Wedges on 4HR
        wedges = detect_wedges(h4_closed, pip, min_bars=20, max_bars=100)
        for w in wedges:
            w.timeframe = TF.H4
            w.entry_tf  = TF.M5
            h4_patterns.append(w)

        # Flags on 4HR
        flags = detect_flags(h4_closed, pip, min_bars=10, max_bars=60)
        for f in flags:
            f.timeframe = TF.H4
            f.entry_tf  = TF.M5
            h4_patterns.append(f)

        # Double Top/Bottom on 4HR
        double_tb = detect_double_top_bottom(h4_closed, pip, min_bars=20, max_bars=120)
        for d in double_tb:
            d.timeframe = TF.H4
            d.entry_tf  = TF.M5
            h4_patterns.append(d)

        # Head & Shoulders on 4HR
        hs = detect_head_shoulders(h4_closed, pip, min_bars=30, max_bars=150)
        for h in hs:
            h.timeframe = TF.H4
            h.entry_tf  = TF.M5
            h4_patterns.append(h)

        # Pennants on 4HR
        pennants = detect_pennants(h4_closed, pip, min_bars=8, max_bars=40)
        for p in pennants:
            p.timeframe = TF.H4
            p.entry_tf  = TF.M5
            h4_patterns.append(p)

        # Rectangles on 4HR
        rectangles = detect_rectangles(h4_closed, pip, min_bars=20, max_bars=150)
        for r in rectangles:
            r.timeframe = TF.H4
            r.entry_tf  = TF.M5
            h4_patterns.append(r)

        # ─────────────────────────────────────────────────────────────────
        # 1HR PATTERNS → 1M ENTRY
        # ─────────────────────────────────────────────────────────────────
        h1_patterns = []

        wedges = detect_wedges(h1_closed, pip, min_bars=20, max_bars=80)
        for w in wedges:
            w.timeframe = TF.H1
            w.entry_tf  = TF.M1
            h1_patterns.append(w)

        flags = detect_flags(h1_closed, pip, min_bars=10, max_bars=50)
        for f in flags:
            f.timeframe = TF.H1
            f.entry_tf  = TF.M1
            h1_patterns.append(f)

        double_tb = detect_double_top_bottom(h1_closed, pip, min_bars=20, max_bars=100)
        for d in double_tb:
            d.timeframe = TF.H1
            d.entry_tf  = TF.M1
            h1_patterns.append(d)

        hs = detect_head_shoulders(h1_closed, pip, min_bars=30, max_bars=120)
        for h in hs:
            h.timeframe = TF.H1
            h.entry_tf  = TF.M1
            h1_patterns.append(h)

        pennants = detect_pennants(h1_closed, pip, min_bars=8, max_bars=35)
        for p in pennants:
            p.timeframe = TF.H1
            p.entry_tf  = TF.M1
            h1_patterns.append(p)

        # Rectangles on 1HR
        rectangles = detect_rectangles(h1_closed, pip, min_bars=20, max_bars=120)
        for r in rectangles:
            r.timeframe = TF.H1
            r.entry_tf  = TF.M1
            h1_patterns.append(r)

        # ─────────────────────────────────────────────────────────────────
        # REFINE ENTRIES ON LOWER TIMEFRAMES
        # ─────────────────────────────────────────────────────────────────
        all_patterns = h4_patterns + h1_patterns

        for pattern in all_patterns:
            # Skip if pattern confidence too low
            if pattern.confidence < MIN_CONFIDENCE:
                continue

            # Get entry timeframe candles
            entry_candles = context.candles.get(pattern.entry_tf)
            if len(entry_candles) < 50:
                continue

            entry_candles_closed = closed_only(entry_candles)

            # Refine entry on lower timeframe
            refined = refine_entry_on_lower_tf(
                pattern=pattern,
                entry_candles=entry_candles_closed,
                higher_tf_candles=h4_closed if pattern.timeframe == TF.H4 else h1_closed,
                pip=pip,
                spread=context.spread or 0,
                min_rr=MIN_RR,
            )

            if refined:
                signal = Signal(
                    symbol=symbol,
                    asset_class="forex" if "USD" in symbol and "XAU" not in symbol and "BTC" not in symbol else "crypto" if "BTC" in symbol else "commodity",
                    direction=refined.direction,
                    strategy_id=self.id,
                    strategy_name=self.name,
                    entry_price=refined.entry_price,
                    stop_loss=refined.stop_loss,
                    take_profit=refined.take_profit,
                    risk_reward=refined.risk_reward,
                    confidence=pattern.confidence,
                    primary_timeframe=pattern.entry_tf,
                    technical_reasons=[
                        f"{pattern.pattern_type.value.replace('_', ' ').title()} on {pattern.timeframe}",
                        f"Breakout confirmed on {pattern.entry_tf}",
                        f"Pattern height: {pattern.height_pips:.1f} pips",
                        f"Pattern quality: {pattern.quality:.2f}",
                    ],
                    checklist=[
                        f"✅ {pattern.pattern_type.value.replace('_', ' ').title()} detected",
                        f"✅ Breakout on {pattern.entry_tf}",
                        f"✅ RR ≥ {MIN_RR}:1",
                        f"✅ No high-impact news",
                    ],
                    stage="ready",
                    order_type=refined.order_type,
                    chart_bands=refined.chart_bands,
                    level_notes=[
                        f"{pattern.pattern_type.value.replace('_', ' ').title()} breakout entry",
                        f"SL: {refined.stop_loss:.5f}",
                        f"TP: {refined.take_profit:.5f} ({refined.risk_reward:.1f}R)",
                    ],
                    # to_channel=False (default) → sends to DM for testing
                )
                result.signals.append(signal)

        return result