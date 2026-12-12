#!/usr/bin/env python3
"""Scan for valid flags across all windows."""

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


def scan_for_flags(candles, pip, symbol, tf):
    """Scan all possible windows for flags."""
    highs = np.array([c.high for c in candles])
    lows = np.array([c.low for c in candles])
    closes = np.array([c.close for c in candles])
    
    found = []
    
    for window_end in range(60, len(candles)):
        window_start = max(0, window_end - 60)
        
        pole_end = window_start + (window_end - window_start) // 3
        if pole_end <= window_start + 3:
            continue
        
        pole_start_price = closes[window_start]
        pole_end_price = closes[pole_end]
        pole_move = abs(pole_end_price - pole_start_price)
        pole_height_pips = pole_move / pip if pip > 0 else 0
        
        if pole_height_pips < 20:
            continue
        
        flag_highs = highs[pole_end:window_end+1]
        flag_lows = lows[pole_end:window_end+1]
        
        if len(flag_highs) < 5:
            continue
        
        flag_indices = np.arange(pole_end, window_end + 1)
        
        from strategies.cx_patterns import _fit_trendline, _count_touches, _calculate_quality
        
        upper_line = _fit_trendline(flag_indices, flag_highs)
        lower_line = _fit_trendline(flag_indices, flag_lows)
        
        if not upper_line or not lower_line:
            continue
        
        pole_direction = 1 if pole_end_price > pole_start_price else -1
        flag_slope = (upper_line.slope + lower_line.slope) / 2
        
        expected_flag_slope = -pole_direction * abs(pole_move / (window_end - window_start)) * 0.3
        max_allowed_slope = abs(pole_move / (window_end - window_start)) * 0.8
        
        if flag_slope * pole_direction > max_allowed_slope * 0.3:
            continue
        
        if abs(flag_slope) > max_allowed_slope:
            continue
        
        upper_touches = _count_touches(candles[pole_end:window_end+1], upper_line, 1.5, pip)
        lower_touches = _count_touches(candles[pole_end:window_end+1], lower_line, 1.5, pip)
        
        if upper_touches < 2 or lower_touches < 2:
            continue
        
        flag_height = upper_line.price_at(window_end) - lower_line.price_at(window_end)
        flag_height_pips = flag_height / pip if pip > 0 else 0
        pole_height_pips = pole_move / pip if pip > 0 else 0
        
        if flag_height_pips > pole_height_pips * 0.6:
            continue
        
        upper_quality = _calculate_quality(upper_line, candles[pole_end:window_end+1], pip)
        lower_quality = _calculate_quality(lower_line, candles[pole_end:window_end+1], pip)
        quality = (upper_quality + lower_quality) / 2
        
        found.append({
            "window_end": window_end,
            "pole_direction": "UP" if pole_direction > 0 else "DOWN",
            "pole_pips": pole_height_pips,
            "flag_slope": flag_slope,
            "expected_slope": -pole_direction * abs(pole_move / (window_end - window_start)) * 0.3,
            "flag_height_pips": flag_height_pips,
            "pole_pips": pole_height_pips,
            "upper_touches": upper_touches,
            "lower_touches": lower_touches,
            "quality": quality,
        })
    
    return found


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
        
        flags = scan_for_flags(candles, pip, symbol, tf)
        
        if flags:
            print(f"\n{symbol} {tf}: {len(flags)} potential flags found")
            for f in flags[:5]:  # Show top 5
                print(f"  Bar {f['window_end']}: {f['pole_direction']} pole {f['pole_pips']:.1f} pips, "
                      f"flag slope {f['flag_slope']:.8f}, exp {f['expected_slope']:.8f}, "
                      f"height {f['flag_height_pips']:.1f} pips, "
                      f"touches U:{f['upper_touches']} L:{f['lower_touches']}, "
                      f"quality {f['quality']:.2f}")
        else:
            print(f"\n{symbol} {tf}: No flags found")