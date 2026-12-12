#!/usr/bin/env python3
"""Debug pennant detector step by step."""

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
import numpy as np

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


def debug_pennant(candles, pip, symbol, tf):
    """Debug pennant detector step by step with relaxed params."""
    highs = np.array([c.high for c in candles])
    lows = np.array([c.low for c in candles])
    closes = np.array([c.close for c in candles])

    from scipy.signal import argrelextrema
    high_idx = argrelextrema(highs, np.greater_equal, order=3)[0]
    low_idx = argrelextrema(lows, np.less_equal, order=3)[0]

    window_end = len(candles) - 1
    window_start = max(0, window_end - 40)

    high_idx_w = high_idx[(high_idx >= window_start) & (high_idx <= window_end)]
    low_idx_w = low_idx[(low_idx >= window_start) & (low_idx <= window_end)]

    print(f"\n{symbol} {tf}: window {window_start}-{window_end} ({window_end-window_start} bars)")
    print(f"  High pivots: {len(high_idx_w)}, Low pivots: {len(low_idx_w)}")

    if len(high_idx_w) < 3 or len(low_idx_w) < 3:
        return

    from scipy.stats import linregress
    slmax, intercmax, rmax, _, _ = linregress(high_idx_w, np.array([c.high for c in candles])[high_idx_w])
    slmin, intercmin, rmin_val, _, _ = linregress(low_idx_w, np.array([c.low for c in candles])[low_idx_w])

    print(f"  High line: slope={slmax:.8f}, R²={rmax:.4f}")
    print(f"  Low line:  slope={slmin:.8f}, R²={rmin_val:.4f}")
    print(f"  Slope product: {slmax * slmin:.8f}")
    print(f"  Slope ratio: {abs(slmax/slmin) if slmin != 0 else 'inf':.4f} (need 0.5-2.0)")
    print(f"  R² high: {rmax:.4f}, R² low: {rmin_val:.4f} (need >= 0.85)")

    if slmax == 0 or slmin == 0:
        print("  -> REJECTED: zero slope")
        return
    if abs(rmax) < 0.85 or abs(rmin_val) < 0.85:
        print("  -> REJECTED: R² too low")
        return
    slope_ratio = abs(slmax / slmin)
    if not (0.5 <= slope_ratio <= 2.0):
        print(f"  -> REJECTED: slope ratio {slope_ratio:.4f} not in [0.5, 2.0]")
        return

    # Check convergence
    window_end = len(candles) - 1
    window_start = max(0, window_end - 40)
    from strategies.cx_patterns import _fit_trendline
    upper_line = _fit_trendline(high_idx_w, np.array([c.high for c in candles])[high_idx_w])
    lower_line = _fit_trendline(low_idx_w, np.array([c.low for c in candles])[low_idx_w])
    if upper_line and lower_line:
        width_start = upper_line.price_at(window_start) - lower_line.price_at(window_start)
        width_end = upper_line.price_at(window_end) - lower_line.price_at(window_end)
        if width_start > 0:
            conv_ratio = width_end / width_start
            print(f"  Convergence: {conv_ratio:.4f} (need < 0.9)")
            if conv_ratio >= 0.9:
                print("  -> REJECTED: not converging")
                return

    print("  -> WOULD DETECT PENNANT!")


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
        debug_pennant(candles, pip, symbol, tf)