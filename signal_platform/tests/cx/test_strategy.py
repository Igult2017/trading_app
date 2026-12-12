#!/usr/bin/env python3
"""
Backtest CX Strategy with real broker data.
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
from strategies.cx import CXStrategy
from shared.pip import pip_size
import csv


def load_candles(symbol: str, timeframe: str, limit: int = None) -> list[Candle]:
    """Load real broker candles from CSV data."""
    DATA_DIR = r"C:\Users\FSD\trading_app_data\ctrader"
    sym = symbol.replace("/", "")

    tf_map = {
        "H4": ["H4_7y", "H4real", "H4"],
        "H1": ["H1"],
        "M5": ["M5"],
        "M1": ["M1"],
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


def build_context(symbol: str) -> StrategyContext:
    """Build a StrategyContext with real data for testing."""
    from shared.pip import pip_size
    from core.strategy_context import MTFCandles
    from core.indicator_types import IndicatorBundle
    from core.pattern_types import PatternBundle
    from core.types import Session

    # Load candles for all required timeframes
    h4 = load_candles(symbol, "H4", 200)
    h1 = load_candles(symbol, "H1", 500)
    m5 = load_candles(symbol, "M5", 300)
    m1 = load_candles(symbol, "M1", 500)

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


async def test_cx_strategy():
    """Test CX strategy on real data."""
    strategy = CXStrategy()
    symbols = ["EUR/USD", "GBP/USD", "XAU/USD"]

    print("="*60)
    print("CX STRATEGY BACKTEST")
    print("="*60)

    total_signals = 0

    for symbol in symbols:
        print(f"\n{'='*60}")
        print(f"TESTING {symbol}")
        print(f"{'='*60}")

        context = build_context(symbol)
        if context is None:
            print(f"  Insufficient data for {symbol}")
            continue

        # Run strategy
        result = await strategy.analyze(context)

        print(f"  Signals generated: {len(result.signals)}")

        for i, sig in enumerate(result.signals):
            total_signals += 1
            print(f"\n  Signal {i+1}:")
            print(f"    Direction: {sig.direction}")
            print(f"    Entry: {sig.entry_price:.5f}")
            print(f"    Stop: {sig.stop_loss:.5f}")
            print(f"    Target: {sig.take_profit:.5f}")
            print(f"    RR: {sig.risk_reward:.2f}")
            print(f"    Confidence: {sig.confidence:.2f}")
            print(f"    Entry TF: {sig.primary_timeframe}")
            print(f"    Reasons: {sig.technical_reasons}")
            checklist_str = str(sig.checklist).replace('\u2705', '[OK]').replace('\u2265', '>=')
            print(f"    Checklist: {checklist_str}")

    print(f"\n{'='*60}")
    print(f"TOTAL SIGNALS ACROSS ALL SYMBOLS: {total_signals}")
    print(f"{'='*60}")


if __name__ == "__main__":
    import asyncio
    asyncio.run(test_cx_strategy())