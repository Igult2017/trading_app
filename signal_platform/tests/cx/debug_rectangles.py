#!/usr/bin/env python3
"""Debug rectangle detector."""

import sys
import os

_HERE = os.path.dirname(os.path.abspath(__file__))
_PLATFORM = os.path.abspath(os.path.join(_HERE, "..", ".."))
if _PLATFORM not in sys.path:
    sys.path.insert(0, _PLATFORM)

os.environ.setdefault("DATABASE_URL", "postgresql://x.invalid/x")
import storage.observability_repo as _obs
_obs.record = lambda *a, **k: None

from core.types import Candle
from shared.pip import pip_size
import csv
import numpy as np
from scipy.signal import argrelextrema
from scipy.stats import linregress
from datetime import datetime

DATA_DIR = r"C:\Users\FSD\trading_app_data\ctrader"


def load(sym, tf, limit=None):
    sym = sym.replace("/", "")
    tf_map = {
        "H4": ["H4_7y", "H4real", "H4"],
        "H1": ["H1_7y", "H1"],
    }
    path = None
    for suffix in tf_map.get(tf, [tf]):
        candidate = os.path.join(DATA_DIR, f"{sym}_{suffix}.csv")
        if os.path.exists(candidate):
            path = candidate
            break
    if not path or not os.path.exists(path):
        return []
    candles = []
    with open(path, newline="") as f:
        reader = csv.DictReader(f)
        for row in reader:
            try:
                candles.append(Candle(
                    time=int(row["time"]),
                    open=float(row["open"]),
                    high=float(row["high"]),
                    low=float(row["low"]),
                    close=float(row["close"]),
                    volume=float(row.get("volume", 0)),
                    timeframe=tf,
                ))
            except:
                pass
    candles.sort(key=lambda c: c.time)
    return candles[-limit:] if limit else candles


def debug_rectangle(candles, pip, symbol, tf):
    """Debug rectangle detector step by step with new quality metric."""
    highs = np.array([c.high for c in candles])
    lows = np.array([c.low for c in candles])
    closes = np.array([c.close for c in candles])

    high_idx = argrelextrema(highs, np.greater_equal, order=5)[0]
    low_idx = argrelextrema(lows, np.less_equal, order=5)[0]

    window_end = len(candles) - 1
    window_start = max(0, window_end - 150)

    high_idx_w = high_idx[(high_idx >= window_start) & (high_idx <= window_end)]
    low_idx_w = low_idx[(low_idx >= window_start) & (low_idx <= window_end)]

    print(f"\n{symbol} {tf}: window {window_start}-{window_end} ({window_end-window_start} bars)")
    print(f"  High pivots: {len(high_idx_w)}, Low pivots: {len(low_idx_w)}")

    if len(high_idx_w) < 3 or len(low_idx_w) < 3:
        return

    pivot_highs = highs[high_idx_w]
    pivot_lows = lows[low_idx_w]

    avg_high = np.mean(pivot_highs)
    avg_low = np.mean(pivot_lows)

    # New quality metric
    high_std = np.std(pivot_highs)
    low_std = np.std(pivot_lows)
    high_range = np.max(pivot_highs) - np.min(pivot_highs) if len(pivot_highs) > 1 else 1
    low_range = np.max(pivot_lows) - np.min(pivot_lows) if len(pivot_lows) > 1 else 1

    high_quality = max(0.0, 1.0 - (high_std / (high_range + 1e-10)))
    low_quality = max(0.0, 1.0 - (low_std / (low_range + 1e-10)))
    quality = (high_quality + low_quality) / 2

    print(f"  High pivots: {pivot_highs}")
    print(f"  Low pivots:  {pivot_lows}")
    print(f"  Avg high: {avg_high:.5f}, Avg low: {avg_low:.5f}")
    print(f"  High std: {high_std:.6f}, range: {high_range:.6f}, quality: {high_quality:.4f}")
    print(f"  Low std:  {low_std:.6f}, range: {low_range:.6f}, quality: {low_quality:.4f}")
    print(f"  Combined quality: {quality:.4f} (need >= 0.5)")

    if quality < 0.5:
        print(f"  -> REJECTED: quality too low")
        return

    # Check touches
    tolerance = 1.5 * 0.0001
    upper_touches = 0
    lower_touches = 0
    for i in range(window_start, window_end + 1):
        if abs(highs[i] - avg_high) <= tolerance:
            upper_touches += 1
        if abs(lows[i] - avg_low) <= tolerance:
            lower_touches += 1

    print(f"  Upper touches: {upper_touches}, Lower touches: {lower_touches} (need >= 2)")

    if upper_touches >= 2 and lower_touches >= 2:
        print(f"  -> WOULD DETECT RECTANGLE! Resistance: {avg_high:.5f}, Support: {avg_low:.5f}, Height: {(avg_high-avg_low)/0.0001:.1f}pips")
    else:
        print(f"  -> REJECTED: not enough touches")


if __name__ == "__main__":
    import sys
    import os

    _HERE = os.path.dirname(os.path.abspath(__file__))
    _PLATFORM = os.path.abspath(os.path.join(_HERE, "..", ".."))
    if _PLATFORM not in sys.path:
        sys.path.insert(0, _PLATFORM)

    os.environ.setdefault("DATABASE_URL", "postgresql://x.invalid/x")
    import storage.observability_repo as _obs
    _obs.record = lambda *a, **k: None

    from core.types import Candle
    import csv

    DATA_DIR = r"C:\Users\FSD\trading_app_data\ctrader"

    def load(sym, tf, limit=None):
        sym = sym.replace("/", "")
        tf_map = {
            "H4": ["H4_7y", "H4real", "H4"],
            "H1": ["H1_7y", "H1"],
        }
        path = None
        for suffix in tf_map.get(tf, [tf]):
            candidate = os.path.join(DATA_DIR, f"{sym}_{suffix}.csv")
            if os.path.exists(candidate):
                path = candidate
                break
        if not path or not os.path.exists(path):
            return []
        candles = []
        with open(path, newline="") as f:
            reader = csv.DictReader(f)
            for row in reader:
                try:
                    candles.append(Candle(
                        time=int(row["time"]),
                        open=float(row["open"]),
                        high=float(row["high"]),
                        low=float(row["low"]),
                        close=float(row["close"]),
                        volume=float(row.get("volume", 0)),
                        timeframe=tf,
                    ))
                except:
                    pass
        candles.sort(key=lambda c: c.time)
        return candles[-limit:] if limit else candles

    pairs = [
        ("EUR/USD", "H4", 0.0001),
        ("EUR/USD", "H1", 0.0001),
        ("GBP/USD", "H4", 0.0001),
        ("GBP/USD", "H1", 0.0001),
        ("XAU/USD", "H1", 0.1),
        ("GBP/JPY", "H4", 0.01),
    ]

    for symbol, tf, pip in pairs:
        candles = load(symbol, tf, 2000)
        if len(candles) < 100:
            continue
        debug_rectangle(candles, pip, symbol, tf)