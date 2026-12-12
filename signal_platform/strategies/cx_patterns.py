"""
CX Pattern Detectors — Classical Chart Pattern Detection.

Based on "Mastering Chart Patterns" by Lalit Mohanty.
All detectors work on CLOSED candles only and handle real-market imperfections.
"""

import logging
from dataclasses import dataclass
from typing import Optional
from enum import Enum
import numpy as np
from scipy.signal import argrelextrema

log = logging.getLogger(__name__)


class PatternType(Enum):
    WEDGE_RISING      = "wedge_rising"
    WEDGE_FALLING     = "wedge_falling"
    FLAG_BULLISH      = "flag_bullish"
    FLAG_BEARISH      = "flag_bearish"
    DOUBLE_TOP        = "double_top"
    DOUBLE_BOTTOM     = "double_bottom"
    HEAD_SHOULDERS    = "head_shoulders"
    INVERSE_HS        = "inverse_head_shoulders"
    PENNANT_BULLISH   = "pennant_bullish"
    PENNANT_BEARISH   = "pennant_bearish"


class PatternDirection(Enum):
    BULLISH = "bullish"
    BEARISH = "bearish"


@dataclass
class TrendLine:
    """A trendline defined by two points (index, price)."""
    start_idx: int
    start_price: float
    end_idx: int
    end_price: float
    slope: float
    intercept: float
    touches: int = 0
    quality: float = 0.0

    def price_at(self, idx: int) -> float:
        return self.slope * idx + self.intercept

    def distance_at(self, idx: int, price: float) -> float:
        return abs(price - self.price_at(idx))


@dataclass
class ChartPattern:
    pattern_type: PatternType
    direction: PatternDirection
    timeframe: str
    entry_tf: str
    start_idx: int
    end_idx: int
    height_pips: float
    width_bars: int
    confidence: float
    quality: float
    # Pattern-specific data
    upper_line: Optional[TrendLine] = None
    lower_line: Optional[TrendLine] = None
    neckline: Optional[TrendLine] = None
    flagpole_height: Optional[float] = None
    breakout_idx: Optional[int] = None
    breakout_price: Optional[float] = None


def _find_swings(candles: list, left_bars: int = 3, right_bars: int = 3) -> tuple:
    """Find swing highs and lows using local extrema."""
    highs = np.array([c.high for c in candles])
    lows = np.array([c.low for c in candles])

    high_idx = argrelextrema(highs, np.greater_equal, order=left_bars)[0]
    low_idx = argrelextrema(lows, np.less_equal, order=left_bars)[0]

    return high_idx, low_idx


def _fit_trendline(indices: np.ndarray, prices: np.ndarray) -> TrendLine:
    """Fit a trendline using linear regression."""
    if len(indices) < 2:
        return None
    coeffs = np.polyfit(indices, prices, 1)
    slope, intercept = coeffs[0], coeffs[1]
    return TrendLine(
        start_idx=int(indices[0]),
        start_price=float(prices[0]),
        end_idx=int(indices[-1]),
        end_price=float(prices[-1]),
        slope=float(slope),
        intercept=float(intercept),
    )


def _count_touches(candles: list, line: TrendLine, tolerance_pips: float, pip_size: float) -> int:
    """Count how many candles touch the trendline within tolerance."""
    tolerance = tolerance_pips * pip_size
    touches = 0
    for i, c in enumerate(candles):
        dist = line.distance_at(i, c.high) if line.slope >= 0 else line.distance_at(i, c.low)
        if dist <= tolerance:
            touches += 1
    return touches


def _calculate_quality(line: TrendLine, candles: list, pip_size: float) -> float:
    """Calculate trendline quality based on touches and fit."""
    if not line or len(candles) < 2:
        return 0.0
    # R-squared approximation - handle case where line indices exceed candles list
    start = max(0, line.start_idx)
    end = min(len(candles) - 1, line.end_idx)
    if start >= end:
        return 0.0

    indices = np.arange(start, end + 1)
    predicted = line.slope * indices + line.intercept

    try:
        actual_highs = np.array([candles[i].high for i in indices])
        actual_lows = np.array([candles[i].low for i in indices])
    except IndexError:
        return 0.0

    if line.slope >= 0:
        ss_res = np.sum((actual_highs - predicted) ** 2)
        ss_tot = np.sum((actual_highs - np.mean(actual_highs)) ** 2)
    else:
        ss_res = np.sum((actual_lows - predicted) ** 2)
        ss_tot = np.sum((actual_lows - np.mean(actual_lows)) ** 2)

    if ss_tot == 0:
        return 0.0
    r2 = 1 - (ss_res / ss_tot)
    return max(0.0, min(1.0, r2))


# ═══════════════════════════════════════════════════════════════════════════════
# WEDGE DETECTOR
# ════════════════════════════════════════════════════════════════════════════════
# Wedge = converging trendlines (both sloping same direction)
# Rising Wedge = bearish reversal (both up, upper steeper)
# Falling Wedge = bullish reversal (both down, lower steeper)
# Imperfections handled: allow slight divergence, require 2+ touches each line
# ════════════════════════════════════════════════════════════════════════════════

def detect_wedges(
    candles: list,
    pip: float,
    min_bars: int = 20,
    max_bars: int = 100,
    min_touches: int = 2,
    tolerance_pips: float = 1.5,
) -> list[ChartPattern]:
    """
    Detect Rising and Falling Wedges.
    Real-market imperfections: allow 1-2 pip tolerance, non-perfect convergence.
    Only returns the best wedge in the recent window.
    """
    if len(candles) < min_bars:
        return []

    highs = np.array([c.high for c in candles])
    lows = np.array([c.low for c in candles])
    closes = np.array([c.close for c in candles])

    high_idx, low_idx = _find_swings(candles, left_bars=3, right_bars=3)

    # Need at least 4 swing points (2 highs, 2 lows) to form converging lines
    if len(high_idx) < 2 or len(low_idx) < 2:
        return []

    # Look at recent window
    window_end = len(candles) - 1
    window_start = max(0, window_end - max_bars)

    # Filter swings within window
    high_idx = high_idx[(high_idx >= window_start) & (high_idx <= window_end)]
    low_idx = low_idx[(low_idx >= window_start) & (low_idx <= window_end)]

    if len(high_idx) < 2 or len(low_idx) < 2:
        return []

    # Fit trendlines to recent swings
    upper_line = _fit_trendline(high_idx, highs[high_idx])
    lower_line = _fit_trendline(low_idx, lows[low_idx])

    if not upper_line or not lower_line:
        return []

    # Count touches
    upper_touches = _count_touches(candles, upper_line, tolerance_pips, pip)
    lower_touches = _count_touches(candles, lower_line, tolerance_pips, pip)

    if upper_touches < min_touches or lower_touches < min_touches:
        return []

    # Check convergence: lines must converge toward each other
    upper_at_end = upper_line.price_at(window_end)
    lower_at_end = lower_line.price_at(window_end)
    upper_at_start = upper_line.price_at(window_start)
    lower_at_start = lower_line.price_at(window_start)

    width_start = upper_at_start - lower_at_start
    width_end = upper_at_end - lower_at_end

    # Must be converging (width decreasing)
    if width_end >= width_start * 0.95:
        return []

    convergence_ratio = width_end / width_start if width_start > 0 else 0

    # Determine wedge type
    both_up = upper_line.slope > 0 and lower_line.slope > 0
    both_down = upper_line.slope < 0 and lower_line.slope < 0

    if not (both_up or both_down):
        return []  # Not a wedge

    # Quality metrics
    upper_quality = _calculate_quality(upper_line, candles, pip)
    lower_quality = _calculate_quality(lower_line, candles, pip)
    quality = (upper_quality + lower_quality) / 2

    # Pattern height in pips
    height_pips = (width_start / pip) if pip > 0 else 0
    width_bars = window_end - window_start

    if both_up:
        pattern_type = PatternType.WEDGE_RISING
        direction = PatternDirection.BEARISH
    else:
        pattern_type = PatternType.WEDGE_FALLING
        direction = PatternDirection.BULLISH

    pattern = ChartPattern(
        pattern_type=pattern_type,
        direction=direction,
        timeframe="",
        entry_tf="",
        start_idx=window_start,
        end_idx=window_end,
        height_pips=height_pips,
        width_bars=width_bars,
        confidence=min(0.9, 0.5 + quality * 0.3 + (1 - convergence_ratio) * 0.2),
        quality=quality,
        upper_line=upper_line,
        lower_line=lower_line,
    )

    log.info(f"[CX Wedge] Detected {pattern.pattern_type.value} at bar {window_end}, "
             f"confidence={pattern.confidence:.2f}, quality={quality:.2f}")
    return [pattern]


# ═══════════════════════════════════════════════════════════════════════════════
# FLAG DETECTOR
# ════════════════════════════════════════════════════════════════════════════════
# Flag = strong move (flagpole) + rectangular/slightly tilted consolidation
# Bullish Flag = up pole, down/horizontal consolidation
# Bearish Flag = down pole, up/horizontal consolidation
# Imperfections: allow slightly tilted flag, not perfectly rectangular
# ════════════════════════════════════════════════════════════════════════════════

def detect_flags(
    candles: list,
    pip: float,
    min_bars: int = 10,
    max_bars: int = 60,
    min_touches: int = 2,
    tolerance_pips: float = 1.5,
) -> list[ChartPattern]:
    """
    Detect Bullish and Bearish Flags.
    Real-market imperfections: flag doesn't need to be perfectly rectangular.
    Returns the best flag in the recent window.
    """
    if len(candles) < min_bars + 5:
        return []

    highs = np.array([c.high for c in candles])
    lows = np.array([c.low for c in candles])
    closes = np.array([c.close for c in candles])

    # Look at recent window only
    window_end = len(candles) - 1
    window_start = max(0, window_end - max_bars)

    # Check for a strong move before the consolidation
    pole_end = window_start + (window_end - window_start) // 3
    if pole_end <= window_start + 3:
        return []

    pole_start_price = closes[window_start]
    pole_end_price = closes[pole_end]
    pole_move = abs(pole_end_price - pole_start_price)
    pole_height_pips = pole_move / pip if pip > 0 else 0

    if pole_height_pips < 20:
        return []

    # Flag consolidation area
    flag_highs = highs[pole_end:window_end+1]
    flag_lows = lows[pole_end:window_end+1]

    if len(flag_highs) < 5:
        return []

    # Fit horizontal/slightly tilted lines to flag
    flag_indices = np.arange(pole_end, window_end + 1)
    upper_line = _fit_trendline(flag_indices, flag_highs)
    lower_line = _fit_trendline(flag_indices, flag_lows)

    if not upper_line or not lower_line:
        return []

    # Flag should be relatively horizontal or slightly against pole
    pole_direction = 1 if pole_end_price > pole_start_price else -1
    flag_slope = (upper_line.slope + lower_line.slope) / 2

    if abs(flag_slope) > abs(pole_move / (window_end - window_start)) * 0.5:
        return []

    # Check touches
    upper_touches = _count_touches(candles[pole_end:window_end+1], upper_line, tolerance_pips, pip)
    lower_touches = _count_touches(candles[pole_end:window_end+1], lower_line, tolerance_pips, pip)

    if upper_touches < 2 or lower_touches < 2:
        return []

    # Flag width should be smaller than pole height
    flag_height = upper_line.price_at(window_end) - lower_line.price_at(window_end)
    flag_height_pips = flag_height / pip if pip > 0 else 0

    if flag_height_pips > pole_height_pips * 0.6:
        return []

    # Quality
    upper_quality = _calculate_quality(upper_line, candles[pole_end:window_end+1], pip)
    lower_quality = _calculate_quality(lower_line, candles[pole_end:window_end+1], pip)
    quality = (upper_quality + lower_quality) / 2

    width_bars = window_end - pole_end

    if pole_direction > 0:
        pattern_type = PatternType.FLAG_BULLISH
        direction = PatternDirection.BULLISH
    else:
        pattern_type = PatternType.FLAG_BEARISH
        direction = PatternDirection.BEARISH

    pattern = ChartPattern(
        pattern_type=pattern_type,
        direction=direction,
        timeframe="",
        entry_tf="",
        start_idx=window_start,
        end_idx=window_end,
        height_pips=pole_height_pips,
        width_bars=width_bars + (pole_end - window_start),
        confidence=min(0.9, 0.5 + quality * 0.3),
        quality=quality,
        upper_line=upper_line,
        lower_line=lower_line,
        flagpole_height=pole_height_pips,
        breakout_idx=window_end,
        breakout_price=closes[window_end],
    )

    log.info(f"[CX Flag] Detected {pattern.pattern_type.value} at bar {window_end}, "
             f"confidence={pattern.confidence:.2f}, pole={pole_height_pips:.1f}pips")
    return [pattern]


# ════════════════════════════════════════════════════════════════════════════════
# DOUBLE TOP / BOTTOM DETECTOR
# ════════════════════════════════════════════════════════════════════════════════
# Double Top = two equal peaks (bearish reversal)
# Double Bottom = two equal troughs (bullish reversal)
# Imperfections: allow 1-2% price difference between peaks/troughs
# Neckline break confirms
# ════════════════════════════════════════════════════════════════════════════════

def detect_double_top_bottom(
    candles: list,
    pip: float,
    min_bars: int = 20,
    max_bars: int = 120,
    min_touches: int = 1,
    tolerance_pips: float = 1.5,
    price_tolerance_pct: float = 0.02,  # 2% max difference between peaks
) -> list[ChartPattern]:
    """
    Detect Double Tops and Double Bottoms.
    Real-market imperfections: peaks/troughs don't need to be exactly equal.
    Deduplicates overlapping patterns at the same breakout.
    """
    patterns = []
    if len(candles) < min_bars:
        return patterns

    highs = np.array([c.high for c in candles])
    lows = np.array([c.low for c in candles])
    closes = np.array([c.close for c in candles])

    high_idx, low_idx = _find_swings(candles, left_bars=5, right_bars=5)

    # Look for two swing highs (double top) or two swing lows (double bottom)
    window_end = len(candles) - 1
    window_start = max(0, window_end - max_bars)

    high_idx = high_idx[(high_idx >= window_start) & (high_idx <= window_end)]
    low_idx = low_idx[(low_idx >= window_start) & (low_idx <= window_end)]

    # DOUBLE TOP: Two swing highs with a valley between
    if len(high_idx) >= 2:
        seen_breakouts = set()
        for i in range(len(high_idx) - 1):
            for j in range(i + 1, len(high_idx)):
                idx1, idx2 = high_idx[i], high_idx[j]
                price1, price2 = highs[idx1], highs[idx2]

                # Check if peaks are roughly equal (within tolerance)
                avg_price = (price1 + price2) / 2
                diff_pct = abs(price1 - price2) / avg_price

                if diff_pct > price_tolerance_pct:
                    continue

                # Must have a valley between them
                between_lows = lows[idx1:idx2+1]
                if len(between_lows) < 3:
                    continue
                valley_price = np.min(between_lows)
                valley_idx = idx1 + np.argmin(between_lows)

                # Valley should be significantly lower (at least 1% retracement)
                retrace_pct = (avg_price - valley_price) / avg_price
                if retrace_pct < 0.01:
                    continue

                # Neckline = horizontal line at valley level
                neckline = TrendLine(
                    start_idx=idx1,
                    start_price=valley_price,
                    end_idx=idx2,
                    end_price=valley_price,
                    slope=0.0,
                    intercept=valley_price,
                )

                # Check for neckline break after second peak
                breakout_idx = None
                breakout_price = None
                for k in range(idx2 + 1, min(idx2 + 20, len(candles))):
                    if closes[k] < valley_price:
                        breakout_idx = k
                        breakout_price = closes[k]
                        break

                if breakout_idx is None:
                    continue  # No confirmation yet

                # Deduplicate
                if breakout_idx in seen_breakouts:
                    continue
                seen_breakouts.add(breakout_idx)

                height_pips = (avg_price - valley_price) / pip if pip > 0 else 0
                width_bars = idx2 - idx1

                quality = 1.0 - diff_pct / price_tolerance_pct  # Higher quality = more equal peaks

                pattern = ChartPattern(
                    pattern_type=PatternType.DOUBLE_TOP,
                    direction=PatternDirection.BEARISH,
                    timeframe="",
                    entry_tf="",
                    start_idx=idx1,
                    end_idx=breakout_idx,
                    height_pips=height_pips,
                    width_bars=width_bars,
                    confidence=min(0.9, 0.6 + quality * 0.3),
                    quality=quality,
                    upper_line=None,
                    lower_line=None,
                    neckline=neckline,
                    breakout_idx=breakout_idx,
                    breakout_price=breakout_price,
                )
                patterns.append(pattern)
                log.info(f"[CX DoubleTop] Detected at bar {breakout_idx}, "
                         f"confidence={pattern.confidence:.2f}, height={height_pips:.1f}pips")

    # DOUBLE BOTTOM: Two swing lows with a peak between
    if len(low_idx) >= 2:
        seen_breakouts = set()
        for i in range(len(low_idx) - 1):
            for j in range(i + 1, len(low_idx)):
                idx1, idx2 = low_idx[i], low_idx[j]
                price1, price2 = lows[idx1], lows[idx2]

                avg_price = (price1 + price2) / 2
                diff_pct = abs(price1 - price2) / avg_price

                if diff_pct > price_tolerance_pct:
                    continue

                # Must have a peak between them
                between_highs = highs[idx1:idx2+1]
                if len(between_highs) < 3:
                    continue
                peak_price = np.max(between_highs)
                peak_idx = idx1 + np.argmax(between_highs)

                # Peak should be significantly higher
                retrace_pct = (peak_price - avg_price) / avg_price
                if retrace_pct < 0.01:
                    continue

                # Neckline at peak level
                neckline = TrendLine(
                    start_idx=idx1,
                    start_price=peak_price,
                    end_idx=idx2,
                    end_price=peak_price,
                    slope=0.0,
                    intercept=peak_price,
                )

                # Check for neckline break after second trough
                breakout_idx = None
                breakout_price = None
                for k in range(idx2 + 1, min(idx2 + 20, len(candles))):
                    if closes[k] > peak_price:
                        breakout_idx = k
                        breakout_price = closes[k]
                        break

                if breakout_idx is None:
                    continue

                # Deduplicate
                if breakout_idx in seen_breakouts:
                    continue
                seen_breakouts.add(breakout_idx)

                height_pips = (peak_price - avg_price) / pip if pip > 0 else 0
                width_bars = idx2 - idx1

                quality = 1.0 - diff_pct / price_tolerance_pct

                pattern = ChartPattern(
                    pattern_type=PatternType.DOUBLE_BOTTOM,
                    direction=PatternDirection.BULLISH,
                    timeframe="",
                    entry_tf="",
                    start_idx=idx1,
                    end_idx=breakout_idx,
                    height_pips=height_pips,
                    width_bars=width_bars,
                    confidence=min(0.9, 0.6 + quality * 0.3),
                    quality=quality,
                    upper_line=None,
                    lower_line=None,
                    neckline=neckline,
                    breakout_idx=breakout_idx,
                    breakout_price=breakout_price,
                )
                patterns.append(pattern)
                log.info(f"[CX DoubleBottom] Detected at bar {breakout_idx}, "
                         f"confidence={pattern.confidence:.2f}, height={height_pips:.1f}pips")

    return patterns


# ════════════════════════════════════════════════════════════════════════════════
# HEAD AND SHOULDERS DETECTOR
# ════════════════════════════════════════════════════════════════════════════════
# H&S = three peaks, middle highest (head), outer two roughly equal (shoulders)
# Inverse H&S = three troughs, middle lowest
# Neckline connects the two troughs/peaks between shoulders
# Imperfections: shoulders don't need to be exactly equal, head can be slightly off-center
# ═════════════════════════════════════════════════════════════════════════════════

def detect_head_shoulders(
    candles: list,
    pip: float,
    min_bars: int = 30,
    max_bars: int = 150,
    min_touches: int = 1,
    tolerance_pips: float = 1.5,
    shoulder_tolerance_pct: float = 0.03,  # 3% max difference between shoulders
) -> list[ChartPattern]:
    """
    Detect Head & Shoulders and Inverse Head & Shoulders.
    Real-market imperfections: shoulders ~equal, head clearly higher/lower.
    Deduplicates overlapping patterns at the same breakout.
    """
    patterns = []
    if len(candles) < min_bars:
        return patterns

    highs = np.array([c.high for c in candles])
    lows = np.array([c.low for c in candles])
    closes = np.array([c.close for c in candles])

    high_idx, low_idx = _find_swings(candles, left_bars=5, right_bars=5)

    window_end = len(candles) - 1
    window_start = max(0, window_end - max_bars)

    high_idx = high_idx[(high_idx >= window_start) & (high_idx <= window_end)]
    low_idx = low_idx[(low_idx >= window_start) & (low_idx <= window_end)]

    # HEAD & SHOULDERS: Three swing highs (left shoulder, head, right shoulder)
    if len(high_idx) >= 3:
        seen_breakouts = set()
        for i in range(len(high_idx) - 2):
            for j in range(i + 1, len(high_idx) - 1):
                for k in range(j + 1, len(high_idx)):
                    ls_idx, head_idx, rs_idx = high_idx[i], high_idx[j], high_idx[k]
                    ls_price, head_price, rs_price = highs[ls_idx], highs[head_idx], highs[rs_idx]

                    # Head must be higher than both shoulders
                    if head_price <= ls_price or head_price <= rs_price:
                        continue

                    # Shoulders roughly equal (within tolerance)
                    shoulder_avg = (ls_price + rs_price) / 2
                    shoulder_diff_pct = abs(ls_price - rs_price) / shoulder_avg
                    if shoulder_diff_pct > shoulder_tolerance_pct:
                        continue

                    # Find the two troughs between L-S/Head and Head/R-S
                    # Trough 1: between left shoulder and head
                    trough1_lows = lows[ls_idx:head_idx+1]
                    if len(trough1_lows) < 3:
                        continue
                    trough1_price = np.min(trough1_lows)
                    trough1_idx = ls_idx + np.argmin(trough1_lows)

                    # Trough 2: between head and right shoulder
                    trough2_lows = lows[head_idx:rs_idx+1]
                    if len(trough2_lows) < 3:
                        continue
                    trough2_price = np.min(trough2_lows)
                    trough2_idx = head_idx + np.argmin(trough2_lows)

                    # Neckline connects the two troughs
                    neckline = _fit_trendline(
                        np.array([trough1_idx, trough2_idx]),
                        np.array([trough1_price, trough2_price])
                    )

                    if not neckline:
                        continue

                    # Check for neckline break after right shoulder
                    breakout_idx = None
                    breakout_price = None
                    for m in range(rs_idx + 1, min(rs_idx + 30, len(candles))):
                        neckline_price = neckline.price_at(m)
                        if closes[m] < neckline_price:
                            breakout_idx = m
                            breakout_price = closes[m]
                            break

                    if breakout_idx is None:
                        continue

                    # Deduplicate: skip if we already found a pattern breaking at this bar
                    if breakout_idx in seen_breakouts:
                        continue
                    seen_breakouts.add(breakout_idx)

                    # Height = head to neckline distance
                    neckline_at_head = neckline.price_at(head_idx)
                    height_pips = (head_price - neckline_at_head) / pip if pip > 0 else 0
                    width_bars = rs_idx - ls_idx

                    # Quality: head prominence + shoulder symmetry
                    head_prominence = (head_price - shoulder_avg) / shoulder_avg
                    quality = (1.0 - shoulder_diff_pct / shoulder_tolerance_pct) * 0.5 + min(1.0, head_prominence * 5) * 0.5

                    pattern = ChartPattern(
                        pattern_type=PatternType.HEAD_SHOULDERS,
                        direction=PatternDirection.BEARISH,
                        timeframe="",
                        entry_tf="",
                        start_idx=ls_idx,
                        end_idx=breakout_idx,
                        height_pips=height_pips,
                        width_bars=width_bars,
                        confidence=min(0.95, 0.65 + quality * 0.3),
                        quality=quality,
                        neckline=neckline,
                        breakout_idx=breakout_idx,
                        breakout_price=breakout_price,
                    )
                    patterns.append(pattern)
                    log.info(f"[CX H&S] Detected at bar {breakout_idx}, "
                             f"confidence={pattern.confidence:.2f}, height={height_pips:.1f}pips")

    # INVERSE HEAD & SHOULDERS: Three swing lows
    if len(low_idx) >= 3:
        seen_breakouts = set()
        for i in range(len(low_idx) - 2):
            for j in range(i + 1, len(low_idx) - 1):
                for k in range(j + 1, len(low_idx)):
                    ls_idx, head_idx, rs_idx = low_idx[i], low_idx[j], low_idx[k]
                    ls_price, head_price, rs_price = lows[ls_idx], lows[head_idx], lows[rs_idx]

                    # Head must be lower than both shoulders
                    if head_price >= ls_price or head_price >= rs_price:
                        continue

                    # Shoulders roughly equal
                    shoulder_avg = (ls_price + rs_price) / 2
                    shoulder_diff_pct = abs(ls_price - rs_price) / shoulder_avg
                    if shoulder_diff_pct > shoulder_tolerance_pct:
                        continue

                    # Find two peaks between shoulders
                    peak1_highs = highs[ls_idx:head_idx+1]
                    if len(peak1_highs) < 3:
                        continue
                    peak1_price = np.max(peak1_highs)
                    peak1_idx = ls_idx + np.argmax(peak1_highs)

                    peak2_highs = highs[head_idx:rs_idx+1]
                    if len(peak2_highs) < 3:
                        continue
                    peak2_price = np.max(peak2_highs)
                    peak2_idx = head_idx + np.argmax(peak2_highs)

                    # Neckline connects the two peaks
                    neckline = _fit_trendline(
                        np.array([peak1_idx, peak2_idx]),
                        np.array([peak1_price, peak2_price])
                    )

                    if not neckline:
                        continue

                    # Check for neckline break after right shoulder
                    breakout_idx = None
                    breakout_price = None
                    for m in range(rs_idx + 1, min(rs_idx + 30, len(candles))):
                        neckline_price = neckline.price_at(m)
                        if closes[m] > neckline_price:
                            breakout_idx = m
                            breakout_price = closes[m]
                            break

                    if breakout_idx is None:
                        continue

                    # Deduplicate
                    if breakout_idx in seen_breakouts:
                        continue
                    seen_breakouts.add(breakout_idx)

                    # Height = neckline to head distance
                    neckline_at_head = neckline.price_at(head_idx)
                    height_pips = (neckline_at_head - head_price) / pip if pip > 0 else 0
                    width_bars = rs_idx - ls_idx

                    head_prominence = (shoulder_avg - head_price) / shoulder_avg
                    quality = (1.0 - shoulder_diff_pct / shoulder_tolerance_pct) * 0.5 + min(1.0, head_prominence * 5) * 0.5

                    pattern = ChartPattern(
                        pattern_type=PatternType.INVERSE_HS,
                        direction=PatternDirection.BULLISH,
                        timeframe="",
                        entry_tf="",
                        start_idx=ls_idx,
                        end_idx=breakout_idx,
                        height_pips=height_pips,
                        width_bars=width_bars,
                        confidence=min(0.95, 0.65 + quality * 0.3),
                        quality=quality,
                        neckline=neckline,
                        breakout_idx=breakout_idx,
                        breakout_price=breakout_price,
                    )
                    patterns.append(pattern)
                    log.info(f"[CX Inverse H&S] Detected at bar {breakout_idx}, "
                             f"confidence={pattern.confidence:.2f}, height={height_pips:.1f}pips")

    return patterns


# ════════════════════════════════════════════════════════════════════════════════
# PENNANT DETECTOR
# ════════════════════════════════════════════════════════════════════════════════
# Pennant = strong move (pole) + symmetrical triangle consolidation
# Bullish Pennant = up pole, converging consolidation
# Bearish Pennant = down pole, converging consolidation
# Imperfections: triangle doesn't need to be perfectly symmetrical
# ════════════════════════════════════════════════════════════════════════════════

def detect_pennants(
    candles: list,
    pip: float,
    min_bars: int = 8,
    max_bars: int = 40,
    min_touches: int = 2,
    tolerance_pips: float = 1.5,
) -> list[ChartPattern]:
    """
    Detect Bullish and Bearish Pennants.
    Real-market imperfections: triangle can be slightly asymmetrical.
    Returns the best pennant in the recent window.
    """
    if len(candles) < min_bars + 5:
        return []

    highs = np.array([c.high for c in candles])
    lows = np.array([c.low for c in candles])
    closes = np.array([c.close for c in candles])

    # Look at recent window only
    window_end = len(candles) - 1
    window_start = max(0, window_end - max_bars)

    # Strong pole move in first 30%
    pole_end = window_start + (window_end - window_start) // 3
    if pole_end <= window_start + 2:
        return []

    pole_start_price = closes[window_start]
    pole_end_price = closes[pole_end]
    pole_move = abs(pole_end_price - pole_start_price)
    pole_height_pips = pole_move / pip if pip > 0 else 0

    if pole_height_pips < 15:
        return []

    # Pennant consolidation (converging trendlines)
    flag_highs = highs[pole_end:window_end+1]
    flag_lows = lows[pole_end:window_end+1]
    flag_indices = np.arange(pole_end, window_end + 1)

    upper_line = _fit_trendline(flag_indices, flag_highs)
    lower_line = _fit_trendline(flag_indices, flag_lows)

    if not upper_line or not lower_line:
        return []

    # Check convergence
    upper_at_end = upper_line.price_at(window_end)
    lower_at_end = lower_line.price_at(window_end)
    upper_at_pole = upper_line.price_at(pole_end)
    lower_at_pole = lower_line.price_at(pole_end)

    width_start = upper_at_pole - lower_at_pole
    width_end = upper_at_end - lower_at_end

    if width_end >= width_start * 0.9:
        return []

    convergence_ratio = width_end / width_start if width_start > 0 else 0

    # Touches
    upper_touches = _count_touches(candles[pole_end:window_end+1], upper_line, tolerance_pips, pip)
    lower_touches = _count_touches(candles[pole_end:window_end+1], lower_line, tolerance_pips, pip)

    if upper_touches < 2 or lower_touches < 2:
        return []

    # Quality
    upper_quality = _calculate_quality(upper_line, candles[pole_end:window_end+1], pip)
    lower_quality = _calculate_quality(lower_line, candles[pole_end:window_end+1], pip)
    quality = (upper_quality + lower_quality) / 2

    pole_direction = 1 if pole_end_price > pole_start_price else -1
    width_bars = window_end - pole_end

    if pole_direction > 0:
        pattern_type = PatternType.PENNANT_BULLISH
        direction = PatternDirection.BULLISH
    else:
        pattern_type = PatternType.PENNANT_BEARISH
        direction = PatternDirection.BEARISH

    pattern = ChartPattern(
        pattern_type=pattern_type,
        direction=direction,
        timeframe="",
        entry_tf="",
        start_idx=window_start,
        end_idx=window_end,
        height_pips=pole_height_pips,
        width_bars=width_bars + (pole_end - window_start),
        confidence=min(0.9, 0.5 + quality * 0.3 + (1 - convergence_ratio) * 0.2),
        quality=quality,
        upper_line=upper_line,
        lower_line=lower_line,
        flagpole_height=pole_height_pips,
        breakout_idx=window_end,
        breakout_price=closes[window_end],
    )

    log.info(f"[CX Pennant] Detected {pattern.pattern_type.value} at bar {window_end}, "
             f"confidence={pattern.confidence:.2f}, pole={pole_height_pips:.1f}pips")
    return [pattern]