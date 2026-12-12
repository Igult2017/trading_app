#!/usr/bin/env python3
"""
Test CX pattern detectors with real broker data.
Run from signal_platform directory: python tests/cx/test_patterns.py
"""
import sys
import os
import csv

# Setup path
_HERE = os.path.dirname(os.path.abspath(__file__))
_PLATFORM = os.path.abspath(os.path.join(_HERE, "..", ".."))
if _PLATFORM not in sys.path:
    sys.path.insert(0, _PLATFORM)

# Mock database and other dependencies before importing strategies
os.environ.setdefault("DATABASE_URL", "postgresql://x.invalid/x")

import storage.observability_repo as _obs
_obs.record = lambda *a, **k: None

from core.types import Candle
from strategies.cx_patterns import (
    detect_wedges,
    detect_flags,
    detect_double_top_bottom,
    detect_head_shoulders,
    detect_pennants,
)


def load_real_candles(symbol: str, timeframe: str, limit: int = 200) -> list[Candle]:
    """Load real broker candles from CSV data."""
    DATA_DIR = r"C:\Users\FSD\trading_app_data\ctrader"
    sym = symbol.replace("/", "")

    # Map timeframe to file suffix
    tf_map = {
        "H4": ["H4_7y", "H4real", "H4"],
        "H1": ["H1"],
        "M5": ["M5"],
        "M1": ["M1"],
    }

    path = None
    for suffix in tf_map.get(timeframe, [timeframe]):
        candidate = os.path.join(DATA_DIR, f"{sym}_{suffix}.csv")
        if os.path.exists(candidate):
            path = candidate
            break

    if not path:
        # Try exact match
        exact = os.path.join(DATA_DIR, f"{sym}_{timeframe}.csv")
        if os.path.exists(exact):
            path = exact

    if not path or not os.path.exists(path):
        print(f"File not found for {symbol} {timeframe} (tried {sym}_{timeframe}.csv and variants)")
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


def get_pip_size(symbol: str) -> float:
    """Get pip size for symbol."""
    symbol = symbol.upper().replace("/", "")
    if symbol.endswith("JPY"):
        return 0.01
    if "XAU" in symbol or "XAG" in symbol:
        return 0.1
    if "BTC" in symbol or "ETH" in symbol:
        return 1.0
    return 0.0001


def test_wedges():
    print("\n" + "="*60)
    print("TESTING WEDGE DETECTOR")
    print("="*60)

    for symbol in ["EUR/USD", "GBP/USD", "XAU/USD"]:
        pip = get_pip_size(symbol)
        # Try H4 first, then H1
        candles = load_real_candles(symbol, "H4", 200)
        tf_used = "H4"
        if len(candles) < 50:
            candles = load_real_candles(symbol, "H1", 500)
            tf_used = "H1"

        if len(candles) < 50:
            print(f"  {symbol}: Not enough data ({len(candles)} candles)")
            continue

        wedges = detect_wedges(candles, pip, min_bars=20, max_bars=100)
        print(f"  {symbol} {tf_used}: {len(wedges)} wedges found")
        for w in wedges:
            print(f"    {w.pattern_type.value} at bar {w.end_idx}, "
                  f"conf={w.confidence:.2f}, quality={w.quality:.2f}, "
                  f"height={w.height_pips:.1f}pips, width={w.width_bars} bars")


def test_flags():
    print("\n" + "="*60)
    print("TESTING FLAG DETECTOR")
    print("="*60)

    for symbol in ["EUR/USD", "GBP/USD", "XAU/USD"]:
        pip = get_pip_size(symbol)
        candles = load_real_candles(symbol, "H4", 200)
        tf_used = "H4"
        if len(candles) < 50:
            candles = load_real_candles(symbol, "H1", 500)
            tf_used = "H1"

        if len(candles) < 50:
            print(f"  {symbol}: Not enough data")
            continue

        flags = detect_flags(candles, pip, min_bars=10, max_bars=60)
        print(f"  {symbol} {tf_used}: {len(flags)} flags found")
        for f in flags:
            print(f"    {f.pattern_type.value} at bar {f.end_idx}, "
                  f"conf={f.confidence:.2f}, pole={f.flagpole_height:.1f}pips")


def test_double_top_bottom():
    print("\n" + "="*60)
    print("TESTING DOUBLE TOP/BOTTOM DETECTOR")
    print("="*60)

    for symbol in ["EUR/USD", "GBP/USD", "XAU/USD"]:
        pip = get_pip_size(symbol)
        candles = load_real_candles(symbol, "H4", 200)
        tf_used = "H4"
        if len(candles) < 50:
            candles = load_real_candles(symbol, "H1", 500)
            tf_used = "H1"

        if len(candles) < 50:
            print(f"  {symbol}: Not enough data")
            continue

        dt = detect_double_top_bottom(candles, pip, min_bars=20, max_bars=120)
        print(f"  {symbol} {tf_used}: {len(dt)} double top/bottom found")
        for d in dt:
            print(f"    {d.pattern_type.value} at bar {d.end_idx}, "
                  f"conf={d.confidence:.2f}, height={d.height_pips:.1f}pips")


def test_head_shoulders():
    print("\n" + "="*60)
    print("TESTING HEAD & SHOULDERS DETECTOR")
    print("="*60)

    for symbol in ["EUR/USD", "GBP/USD", "XAU/USD"]:
        pip = get_pip_size(symbol)
        candles = load_real_candles(symbol, "H4", 200)
        tf_used = "H4"
        if len(candles) < 50:
            candles = load_real_candles(symbol, "H1", 500)
            tf_used = "H1"

        if len(candles) < 50:
            print(f"  {symbol}: Not enough data")
            continue

        hs = detect_head_shoulders(candles, pip, min_bars=30, max_bars=150)
        print(f"  {symbol} {tf_used}: {len(hs)} H&S found")
        for h in hs:
            print(f"    {h.pattern_type.value} at bar {h.end_idx}, "
                  f"conf={h.confidence:.2f}, height={h.height_pips:.1f}pips")


def test_pennants():
    print("\n" + "="*60)
    print("TESTING PENNANT DETECTOR")
    print("="*60)

    for symbol in ["EUR/USD", "GBP/USD", "XAU/USD"]:
        pip = get_pip_size(symbol)
        candles = load_real_candles(symbol, "H4", 200)
        tf_used = "H4"
        if len(candles) < 50:
            candles = load_real_candles(symbol, "H1", 500)
            tf_used = "H1"

        if len(candles) < 50:
            print(f"  {symbol}: Not enough data")
            continue

        pennants = detect_pennants(candles, pip, min_bars=8, max_bars=40)
        print(f"  {symbol} {tf_used}: {len(pennants)} pennants found")
        for p in pennants:
            print(f"    {p.pattern_type.value} at bar {p.end_idx}, "
                  f"conf={p.confidence:.2f}, pole={p.flagpole_height:.1f}pips")


def test_1hr_patterns():
    print("\n" + "="*60)
    print("TESTING 1HR PATTERNS (for 1M entry)")
    print("="*60)

    for symbol in ["EUR/USD", "GBP/USD"]:
        pip = get_pip_size(symbol)
        candles = load_real_candles(symbol, "H1", 500)

        if len(candles) < 100:
            continue

        wedges = detect_wedges(candles, pip, min_bars=20, max_bars=80)
        flags = detect_flags(candles, pip, min_bars=10, max_bars=50)
        dt = detect_double_top_bottom(candles, pip, min_bars=20, max_bars=100)
        hs = detect_head_shoulders(candles, pip, min_bars=30, max_bars=120)
        pennants = detect_pennants(candles, pip, min_bars=8, max_bars=35)

        total = len(wedges) + len(flags) + len(dt) + len(hs) + len(pennants)
        print(f"  {symbol} H1: {total} total patterns "
              f"(W:{len(wedges)} F:{len(flags)} DT:{len(dt)} HS:{len(hs)} P:{len(pennants)})")


if __name__ == "__main__":
    print("CX PATTERN DETECTOR TESTS")
    print("Loading real broker data from C:\\Users\\FSD\\trading_app_data\\ctrader\\")

    test_wedges()
    test_flags()
    test_double_top_bottom()
    test_head_shoulders()
    test_pennants()
    test_1hr_patterns()

    print("\n" + "="*60)
    print("ALL TESTS COMPLETED")
    print("="*60)