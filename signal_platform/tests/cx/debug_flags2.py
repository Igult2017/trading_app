#!/usr/bin/env python3
"""Deep debug flag detector."""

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


def debug_flag_step_by_step(candles, pip):
    """Step through the flag detector logic."""
    print(f"Total candles: {len(candles)}")
    
    highs = np.array([c.high for c in candles])
    lows = np.array([c.low for c in candles])
    closes = np.array([c.close for c in candles])
    
    # Look at recent window
    window_end = len(candles) - 1
    window_start = max(0, window_end - 60)  # max_bars=60
    
    print(f"Window: {window_start} to {window_end} ({window_end - window_start} bars)")
    
    # Pole end = first 33% of window
    pole_end = window_start + (window_end - window_start) // 3
    print(f"Pole end: {pole_end}")
    
    if pole_end <= window_start + 3:
        print("Pole too short")
        return
    
    pole_start_price = closes[window_start]
    pole_end_price = closes[pole_end]
    pole_move = abs(pole_end_price - pole_start_price)
    pole_height_pips = pole_move / pip if pip > 0 else 0
    
    print(f"Pole: {pole_start_price:.5f} -> {pole_end_price:.5f} = {pole_move:.5f} ({pole_height_pips:.1f} pips)")
    
    if pole_height_pips < 20:
        print(f"Pole too short: {pole_height_pips:.1f} < 20 pips")
        return
    
    # Flag area
    flag_highs = highs[pole_end:window_end+1]
    flag_lows = lows[pole_end:window_end+1]
    
    if len(flag_highs) < 5:
        print("Flag too short")
        return
    
    flag_indices = np.arange(pole_end, window_end + 1)
    
    # Fit trendlines
    from strategies.cx_patterns import _fit_trendline, _calculate_quality
    
    upper_line = _fit_trendline(flag_indices, flag_highs)
    lower_line = _fit_trendline(flag_indices, flag_lows)
    
    print(f"Upper line: slope={upper_line.slope:.8f}, intercept={upper_line.intercept:.5f}")
    print(f"Lower line: slope={lower_line.slope:.8f}, intercept={lower_line.intercept:.5f}")
    
    pole_direction = 1 if pole_end_price > pole_start_price else -1
    flag_slope = (upper_line.slope + lower_line.slope) / 2
    
    # New logic
    expected_flag_slope = -pole_direction * abs(pole_move / (window_end - window_start)) * 0.3
    slope_diff = abs(flag_slope - expected_flag_slope)
    max_allowed_slope = abs(pole_move / (window_end - window_start)) * 0.8
    
    print(f"Pole direction: {pole_direction}")
    print(f"Flag slope: {flag_slope:.8f}")
    print(f"Expected flag slope (counter-trend): {expected_flag_slope:.8f}")
    print(f"Max allowed slope: {max_allowed_slope:.8f}")
    
    if flag_slope * pole_direction > max_allowed_slope * 0.3:
        print("Flag slopes WITH trend - REJECTED")
        return
    
    if abs(flag_slope) > max_allowed_slope:
        print("Flag too steep - REJECTED")
        return
    
    print("Slope OK")
    
    # Touches
    from strategies.cx_patterns import _count_touches
    upper_touches = _count_touches(candles[pole_end:window_end+1], upper_line, 1.5, pip)
    lower_touches = _count_touches(candles[pole_end:window_end+1], lower_line, 1.5, pip)
    
    print(f"Upper touches: {upper_touches}, Lower touches: {lower_touches}")
    
    if upper_touches < 2 or lower_touches < 2:
        print("Not enough touches - REJECTED")
        return
    
    print("Touches OK")
    
    # Flag height
    flag_height = upper_line.price_at(window_end) - lower_line.price_at(window_end)
    flag_height_pips = flag_height / pip if pip > 0 else 0
    
    pole_height_pips = pole_move / pip if pip > 0 else 0
    
    print(f"Flag height: {flag_height_pips:.1f} pips, Pole height: {pole_height_pips:.1f} pips")
    print(f"Ratio: {flag_height_pips/pole_height_pips:.2f}")
    
    if flag_height_pips > pole_height_pips * 0.6:
        print("Flag too tall - REJECTED")
        return
    
    print("ALL CHECKS PASSED - FLAG DETECTED!")
    
    upper_quality = _calculate_quality(upper_line, candles[pole_end:window_end+1], pip)
    lower_quality = _calculate_quality(lower_line, candles[pole_end:window_end+1], pip)
    quality = (upper_quality + lower_quality) / 2
    
    print(f"Quality: {quality:.2f}")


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
    import numpy as np
    
    DATA_DIR = r"C:\Users\FSD\trading_app_data\ctrader"
    
    def load(sym, tf, limit=None):
        sym = sym.replace("/", "")
        tf_map = {
            "H4": ["H4_7y", "H4real", "H4"],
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
    
    pip = 0.0001
    candles = load("EURUSD", "H4", 500)
    print(f"Loaded {len(candles)} candles")
    
    debug_flag_step_by_step(candles, pip)