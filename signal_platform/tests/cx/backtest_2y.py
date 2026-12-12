#!/usr/bin/env python3
"""
CX Strategy 2-Year Backtest on Real cTrader Data.

Tests all 5 pattern detectors on 2+ years of real broker data.
Outputs detailed statistics for each pattern type.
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
from core.strategy_context import StrategyContext, MTFCandles
from core.indicator_types import IndicatorBundle
from core.pattern_types import PatternBundle
from strategies.cx import CXStrategy
from strategies.cx_patterns import (
    detect_wedges,
    detect_flags,
    detect_double_top_bottom,
    detect_head_shoulders,
    detect_pennants,
    detect_rectangles,
    PatternType,
    PatternDirection,
)
from shared.pip import pip_size
import csv
from collections import defaultdict
from datetime import datetime, timezone


DATA_DIR = r"C:\Users\FSD\trading_app_data\ctrader"


def load_candles(symbol: str, timeframe: str, limit: int = None) -> list[Candle]:
    """Load real broker candles from CSV data."""
    sym = symbol.replace("/", "")
    
    tf_map = {
        "H4": ["H4_7y", "H4real", "H4"],
        "H1": ["H1_7y", "H1", "H1_2019", "H1_2021plus", "H1_2y", "H1_recent"],
        "M5": ["M5_2y", "M5"],
        "M1": ["M1_2y", "M1", "M1_145d", "NOV_M1"],
    }

    path = None
    for suffix in tf_map.get(timeframe, [timeframe]):
        candidate = os.path.join(DATA_DIR, f"{sym}_{suffix}.csv")
        if os.path.exists(candidate):
            path = candidate
            break

    if not path or not os.path.exists(path):
        return []

    candles = []
    with open(path, newline="", encoding='utf-8') as f:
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
                    timeframe=timeframe,
                ))
            except (ValueError, KeyError):
                continue

    candles.sort(key=lambda c: c.time)
    return candles[-limit:] if limit else candles


def filter_last_2y(candles: list[Candle]) -> list[Candle]:
    """Filter candles to last 2 years."""
    cutoff = int(datetime(2024, 12, 1, tzinfo=timezone.utc).timestamp())
    return [c for c in candles if c.time >= cutoff]


def test_detector(detector_func, name, candles, pip, **kwargs):
    """Test a detector and return stats."""
    patterns = detector_func(candles, pip, **kwargs)
    
    stats = {
        "total": len(patterns),
        "by_type": defaultdict(int),
        "by_direction": defaultdict(int),
        "avg_confidence": 0,
        "avg_quality": 0,
        "avg_height_pips": 0,
        "confidences": [],
    }
    
    for p in patterns:
        stats["by_type"][p.pattern_type.value] += 1
        stats["by_direction"][p.direction.value] += 1
        stats["confidences"].append(p.confidence)
        stats["avg_quality"] += p.quality
        stats["avg_height_pips"] += p.height_pips
    
    if patterns:
        stats["avg_confidence"] = sum(stats["confidences"]) / len(patterns)
        stats["avg_quality"] /= len(patterns)
        stats["avg_height_pips"] /= len(patterns)
    
    return stats


def print_stats(symbol, tf, detector_name, stats):
    """Print detector statistics."""
    print(f"\n  {symbol} {tf} - {detector_name}:")
    print(f"    Total patterns: {stats['total']}")
    if stats['by_type']:
        print(f"    By type: {dict(stats['by_type'])}")
    if stats['by_direction']:
        print(f"    By direction: {dict(stats['by_direction'])}")
    if stats['total'] > 0:
        print(f"    Avg confidence: {stats['avg_confidence']:.2f}")
        print(f"    Avg quality: {stats['avg_quality']:.2f}")
        print(f"    Avg height: {stats['avg_height_pips']:.1f} pips")


def run_backtest():
    """Run comprehensive backtest on 2+ years of data."""
    
    # Pairs with good data coverage
    pairs = [
        ("EUR/USD", "H4"),
        ("EUR/USD", "H1"),
        ("GBP/USD", "H4"),
        ("GBP/USD", "H1"),
        ("GBP/JPY", "H4"),
        ("GBP/JPY", "H1"),
        ("USD/JPY", "H4"),
        ("USD/JPY", "H1"),
        ("XAU/USD", "H1"),
        ("AUD/USD", "H1"),
        ("NZD/USD", "H1"),
        ("US100", "H4"),
        ("US100", "H1"),
        ("US30", "H4"),
        ("US30", "H1"),
    ]
    
    print("="*80)
    print("CX STRATEGY - 2-YEAR BACKTEST ON REAL cTRADER DATA")
    print("="*80)
    print(f"Data directory: {DATA_DIR}")
    print(f"Cutoff: Dec 1, 2024 (2+ years)")
    
    all_results = {}
    
    for symbol, tf in pairs:
        pip = pip_size(symbol) or 0.0001
        
        candles = load_candles(symbol, tf, limit=None)
        if not candles:
            print(f"\n  {symbol} {tf}: NO DATA")
            continue
        
        candles_2y = filter_last_2y(candles)
        if len(candles_2y) < 100:
            print(f"\n  {symbol} {tf}: Insufficient data ({len(candles_2y)} bars)")
            continue
        
        print(f"\n{'='*60}")
        print(f"  {symbol} {tf}: {len(candles_2y)} bars (2Y)")
        print(f"{'='*60}")
        
        # Test all detectors
        # 1. Wedges
        wedge_stats = test_detector(detect_wedges, "WEDGES", candles_2y, pip,
                                    min_bars=20, max_bars=100)
        print_stats(symbol, tf, "WEDGES", wedge_stats)
        
        # 2. Flags
        flag_stats = test_detector(detect_flags, "FLAGS", candles_2y, pip,
                                   min_bars=10, max_bars=60)
        print_stats(symbol, tf, "FLAGS", flag_stats)
        
        # 3. Double Top/Bottom
        dt_stats = test_detector(detect_double_top_bottom, "DOUBLE TOP/BOTTOM", candles_2y, pip,
                                 min_bars=20, max_bars=120)
        print_stats(symbol, tf, "DOUBLE TOP/BOTTOM", dt_stats)
        
        # 4. Head & Shoulders
        hs_stats = test_detector(detect_head_shoulders, "HEAD & SHOULDERS", candles_2y, pip,
                                 min_bars=30, max_bars=150)
        print_stats(symbol, tf, "HEAD & SHOULDERS", hs_stats)
        
        # 5. Pennants
        pennant_stats = test_detector(detect_pennants, "PENNANTS", candles_2y, pip,
                                      min_bars=8, max_bars=40)
        print_stats(symbol, tf, "PENNANTS", pennant_stats)
        
        # 6. Rectangles
        rect_stats = test_detector(detect_rectangles, "RECTANGLES", candles_2y, pip,
                                   min_bars=20, max_bars=150, tolerance_pips=3.0)
        print_stats(symbol, tf, "RECTANGLES", rect_stats)
        
        all_results[f"{symbol}_{tf}"] = {
            "wedges": wedge_stats,
            "flags": flag_stats,
            "double_tb": dt_stats,
            "hs": hs_stats,
            "pennants": pennant_stats,
            "rectangles": rect_stats,
        }
    
    # Summary
    print("\n" + "="*80)
    print("BACKTEST SUMMARY - TOTAL PATTERNS ACROSS ALL PAIRS/TF")
    print("="*80)
    
    totals = defaultdict(int)
    for key, results in all_results.items():
        for det_name, stats in results.items():
            totals[det_name] += stats["total"]
    
    for det_name in ["wedges", "flags", "double_tb", "hs", "pennants", "rectangles"]:
        print(f"  {det_name.upper()}: {totals[det_name]} total patterns")
    
    # Save detailed results
    import json
    output_file = os.path.join(_PLATFORM, "tests", "cx", "backtest_results.json")
    with open(output_file, "w") as f:
        # Convert defaultdict to dict for JSON
        serializable = {}
        for key, results in all_results.items():
            serializable[key] = {}
            for det_name, stats in results.items():
                s = dict(stats)
                s["by_type"] = dict(s["by_type"])
                s["by_direction"] = dict(s["by_direction"])
                serializable[key][det_name] = s
        json.dump(serializable, f, indent=2)
    print(f"\nDetailed results saved to: {output_file}")
    
    return all_results


if __name__ == "__main__":
    run_backtest()