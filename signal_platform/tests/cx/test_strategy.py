#!/usr/bin/env python3
"""
Backtest PX Strategy with real broker data.
Tests the full strategy pipeline: pattern detection → entry refinement → signal generation.
"""
import sys
import os

_HERE = os.path.dirname(os.path.abspath(__file__))
_PLATFORM = os.path.abspath(os.path.join(_HERE, "..", ".."))
if _PLATFORM not in sys.path:
    sys.path.insert(0, _PLATFORM)

os.environ.setdefault("DATABASE_URL", "postgresql://x.invalid/x")

import storage.observability_repo as _obs
_obs.record = lambda *a, **k: None

from core.types import Candle, TF
from core.strategy_context import StrategyContext
from strategies.px import PXStrategy
from shared.pip import pip_size
import csv


def load_candles(symbol: str, timeframe: str, limit: int = None) -> list[Candle]:
    """Load real broker candles from CSV data."""
    DATA_DIR = r"C:\Users\FSD\trading_app_data\ctrader"
    sym = symbol.replace("/", "")

    tf_map = {
        "H4": ["H4_7y", "H4real", "H4"],
        "H1": ["H1_7y", "H1"],
        "M5": ["M5_2y", "M5"],
        "M1": ["NOV_M1", "M1_2y", "M1", "M1_145d"],
    }

    path = None
    for suffix in tf_map.get(timeframe, [timeframe]):
        candidate = os.path.join(r"C:\Users\FSD\trading_app_data\ctrader", f"{sym}_{suffix}.csv")
        if os.path.exists(candidate):
            path = candidate
            break

    if not path or not os.path.exists(path):
        return []

    candles = []
    with open(path, newline="") as f:
        reader = csv.DictReader(f)
        for row in reader:
            candles.append(Candle(
                time=int(row["time"]),
                open=float(row["open"]),
                high=float(row["high"]),
                low=float(row["low"]),
                close=float(row["close"]),
                volume=float(row.get("volume", 0)),
                timeframe=timeframe,
            ))

    candles.sort(key=lambda c: c.time)
    return candles[-limit:] if limit else candles


def build_context(symbol: str, h4_limit=500, h1_limit=2000, m5_limit=500, m1_limit=None) -> StrategyContext:
    """Build a StrategyContext with real data for testing."""
    from shared.pip import pip_size
    from core.strategy_context import MTFCandles
    from core.indicator_types import IndicatorBundle
    from core.pattern_types import PatternBundle
    from core.types import Session

    # Load candles for all required timeframes - MORE DATA
    h4 = load_candles(symbol, "H4", h4_limit)
    h1 = load_candles(symbol, "H1", h1_limit)
    m5 = load_candles(symbol, "M5", m5_limit)
    m1 = load_candles(symbol, "M1", m1_limit)  # None = full file

    print(f"  {symbol}: H4={len(h4)}, H1={len(h1)}, M5={len(m5)}, M1={len(m1)} candles")

    if len(h4) < 50 or len(h1) < 100 or len(m1) < 50:
        return None

    # Use M1 as fallback for M5 if not available
    m5_candles = m5 if len(m5) >= 50 else m1

    # Build MTFCandles
    mtf = MTFCandles.from_cache(
        {TF.H4: h4, TF.H1: h1, TF.M5: m5_candles, TF.M1: m1},
        [TF.H4, TF.H1, TF.M5, TF.M1]
    )

    pip = pip_size(symbol) or 0.0001
    spread = pip * 1.5  # Approximate spread

    # Create minimal indicator and pattern bundles (empty)
    indicators = IndicatorBundle()
    patterns = PatternBundle()

    context = StrategyContext(
        symbol=symbol,
        candles=mtf,
        indicators=indicators,
        patterns=patterns,
        session=[],
        spread=spread,
    )

    return context


async def test_px_strategy():
    """Test PX strategy on real data."""
    strategy = PXStrategy()
    symbols = ["EUR/USD", "GBP/USD", "XAU/USD"]

    print("="*60)
    print("CX STRATEGY BACKTEST (Extended)")
    print("="*60)

    total_signals = 0
    signals_by_pattern = {}
    signals_by_timeframe = {}

    for symbol in symbols:
        print(f"\n{'='*60}")
        print(f"TESTING {symbol}")
        print(f"{'='*60}")

        context = build_context(symbol, h4_limit=500, h1_limit=2000, m5_limit=500, m1_limit=None)
        if context is None:
            print(f"  Insufficient data for {symbol}")
            continue

        # Run strategy
        result = await strategy.analyze(context)

        print(f"  Signals generated: {len(result.signals)}")

        for i, sig in enumerate(result.signals):
            total_signals += 1

            # Track by pattern type
            pattern_name = "unknown"
            for reason in sig.technical_reasons:
                if "PatternType." in reason:
                    pattern_name = reason.split("PatternType.")[1].split(" ")[0]
                    break

            signals_by_pattern[pattern_name] = signals_by_pattern.get(pattern_name, 0) + 1
            signals_by_timeframe[sig.primary_timeframe] = signals_by_timeframe.get(sig.primary_timeframe, 0) + 1

            print(f"\n  Signal {i+1}:")
            print(f"    Direction: {sig.direction}")
            print(f"    Entry: {sig.entry_price:.5f}")
            print(f"    Stop: {sig.stop_loss:.5f}")
            print(f"    Target: {sig.take_profit:.5f}")
            print(f"    RR: {sig.risk_reward:.2f}")
            print(f"    Confidence: {sig.confidence:.2f}")
            print(f"    Entry TF: {sig.primary_timeframe}")
            print(f"    Pattern: {pattern_name}")
            print(f"    Reasons: {sig.technical_reasons}")
            checklist_str = str(sig.checklist).replace('\u2705', '[OK]').replace('\u2265', '>=')
            print(f"    Checklist: {checklist_str}")

    print(f"\n{'='*60}")
    print(f"SUMMARY")
    print(f"{'='*60}")
    print(f"TOTAL SIGNALS: {total_signals}")
    print(f"\nBy Pattern:")
    for pat, count in sorted(signals_by_pattern.items()):
        print(f"  {pat}: {count}")
    print(f"\nBy Entry Timeframe:")
    for tf, count in sorted(signals_by_timeframe.items()):
        print(f"  {tf}: {count}")


if __name__ == "__main__":
    import asyncio
    asyncio.run(test_px_strategy())