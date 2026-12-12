#!/usr/bin/env python3
"""Debug flag/pennant detectors."""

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


def debug_detector(detector_func, name, candles, pip, **kwargs):
    """Debug a detector step by step."""
    print(f"\n{'='*60}")
    print(f"DEBUGGING {name}")
    print(f"{'='*60}")
    
    if len(candles) < 50:
        print("Not enough candles")
        return
    
    highs = np.array([c.high for c in candles])
    lows = np.array([c.low for c in candles])
    closes = np.array([c.close for c in candles])
    
    print(f"Total candles: {len(candles)}")
    print(f"Price range: {np.min(closes):.5f} - {np.max(closes):.5f}")
    print(f"Close std: {np.std(closes):.5f}")
    
    # Check for strong moves that could be flagpoles
    window = 60
    for i in range(window, min(window + 20, len(candles))):
        start = closes[i-window]
        end = closes[i]
        move = abs(end - start)
        move_pips = move / pip
        if move_pips > 30:
            print(f"  Bar {i}: {move_pips:.1f} pip move over {window} bars")
    
    # Run detector
    from strategies.cx_patterns import detect_flags, detect_pennants
    
    patterns = detect_flags(candles, pip, min_bars=10, max_bars=60)
    print(f"\nFlags found: {len(patterns)}")
    
    patterns = detect_pennants(candles, pip, min_bars=8, max_bars=40)
    print(f"Pennants found: {len(patterns)}")


if __name__ == "__main__":
    pip = 0.0001
    candles = load("EURUSD", "H4", 500)
    print(f"Loaded {len(candles)} EUR/USD H4 candles")
    
    debug_detector(None, "FLAGS/PENNANTS", candles, pip)