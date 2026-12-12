"""
CX Pattern Detectors — Classical Chart Pattern Detection.

Based on "Mastering Chart Patterns" by Lalit Mohanty and reference implementation
from zeta-zetra/chart_patterns (131 stars). All detectors use pivot-point based
approach for robustness against market noise.
"""

import logging
from dataclasses import dataclass
from typing import Optional
from enum import Enum
import numpy as np
from scipy.signal import argrelextrema
from scipy.stats import linregress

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
    RECTANGLE_BULLISH = "rectangle_bullish"
    RECTANGLE_BEARISH = "rectangle_bearish"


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
    breakout_time: Optional[int] = None  # Unix timestamp of neckline break candle close


def _find_pivot_points(highs: np.ndarray, lows: np.ndarray, left: int = 3, right: int = 3) -> tuple:
    """Find pivot points (peaks and valleys) using local extrema."""
    high_idx = argrelextrema(highs, np.greater_equal, order=left)[0]
    low_idx = argrelextrema(lows, np.less_equal, order=right)[0]
    return high_idx, low_idx


def _fit_trendline(indices: np.ndarray, prices: np.ndarray) -> Optional[TrendLine]:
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


def _count_touches(candles: list, line: TrendLine, tolerance_pips: float, pip_size: float, base_idx: int = 0) -> int:
    """Count how many candles touch the trendline within tolerance."""
    tolerance = tolerance_pips * pip_size
    touches = 0
    for i, c in enumerate(candles):
        abs_idx = base_idx + i
        dist = line.distance_at(abs_idx, c.high) if line.slope >= 0 else line.distance_at(abs_idx, c.low)
        if dist <= tolerance:
            touches += 1
    return touches


def _calculate_quality(line: TrendLine, candles: list, pip_size: float, base_idx: int = 0) -> float:
    """Calculate trendline quality based on R-squared fit."""
    if not line or len(candles) < 2:
        return 0.0
    start = max(0, line.start_idx - base_idx)
    end = min(len(candles) - 1, line.end_idx - base_idx)
    if start >= end:
        return 0.0

    abs_indices = np.arange(line.start_idx, line.end_idx + 1)
    predicted = line.slope * abs_indices + line.intercept

    try:
        actual_highs = np.array([candles[i].high for i in range(start, end + 1)])
        actual_lows = np.array([candles[i].low for i in range(start, end + 1)])
    except IndexError:
        return 0.0

    if line.slope >= 0:
        ss_res = np.sum((actual_highs - predicted[:len(actual_highs)]) ** 2)
        ss_tot = np.sum((actual_highs - np.mean(actual_highs)) ** 2)
    else:
        ss_res = np.sum((actual_lows - predicted[:len(actual_lows)]) ** 2)
        ss_tot = np.sum((actual_lows - np.mean(actual_lows)) ** 2)

    if ss_tot == 0:
        return 0.0
    r2 = 1 - (ss_res / ss_tot)
    return max(0.0, min(1.0, r2))


# ═════════════════════════════════════════════════════════════════════════════════
# WEDGE DETECTOR (converging trendlines, both sloping same direction)
# ═════════════════════════════════════════════════════════════════════════════════

def detect_wedges(
    candles: list,
    pip: float,
    min_bars: int = 20,
    max_bars: int = 100,
    min_touches: int = 2,
    tolerance_pips: float = 1.5,
) -> list[ChartPattern]:
    """Detect Rising and Falling Wedges using pivot-point based trendlines."""
    if len(candles) < min_bars:
        return []

    highs = np.array([c.high for c in candles])
    lows = np.array([c.low for c in candles])
    closes = np.array([c.close for c in candles])

    high_idx, low_idx = _find_pivot_points(highs, lows, left=3, right=3)

    if len(high_idx) < 2 or len(low_idx) < 2:
        return []

    window_end = len(candles) - 1
    window_start = max(0, window_end - max_bars)

    high_idx = high_idx[(high_idx >= window_start) & (high_idx <= window_end)]
    low_idx = low_idx[(low_idx >= window_start) & (low_idx <= window_end)]

    if len(high_idx) < 2 or len(low_idx) < 2:
        return []

    upper_line = _fit_trendline(high_idx, np.array([c.high for c in candles])[high_idx])
    lower_line = _fit_trendline(low_idx, np.array([c.low for c in candles])[low_idx])

    if not upper_line or not lower_line:
        return []

    upper_touches = _count_touches(candles, upper_line, tolerance_pips, pip)
    lower_touches = _count_touches(candles, lower_line, tolerance_pips, pip)

    if upper_touches < min_touches or lower_touches < min_touches:
        return []

    upper_at_end = upper_line.price_at(window_end)
    lower_at_end = lower_line.price_at(window_end)
    upper_at_start = upper_line.price_at(window_start)
    lower_at_start = lower_line.price_at(window_start)

    width_start = upper_at_start - lower_at_start
    width_end = upper_at_end - lower_at_end

    if width_end >= width_start * 0.95:
        return []

    convergence_ratio = width_end / width_start if width_start > 0 else 0

    both_up = upper_line.slope > 0 and lower_line.slope > 0
    both_down = upper_line.slope < 0 and lower_line.slope < 0

    if not (both_up or both_down):
        return []

    upper_quality = _calculate_quality(upper_line, candles, pip)
    lower_quality = _calculate_quality(lower_line, candles, pip)
    quality = (upper_quality + lower_quality) / 2

    height_pips = (width_start / pip) if pip > 0 else 0
    width_bars = window_end - window_start

    if both_up:
        pattern = ChartPattern(
            pattern_type=PatternType.WEDGE_RISING,
            direction=PatternDirection.BEARISH,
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
    else:
        pattern = ChartPattern(
            pattern_type=PatternType.WEDGE_FALLING,
            direction=PatternDirection.BULLISH,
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


# ═════════════════════════════════════════════════════════════════════════════════
# FLAG DETECTOR (pivot-point based, parallel lines)
# Based on zeta-zetra/chart_patterns flag.py
# ═════════════════════════════════════════════════════════════════════════════════

def detect_flags(
    candles: list,
    pip: float,
    min_bars: int = 10,
    max_bars: int = 60,
    min_touches: int = 2,
    tolerance_pips: float = 1.5,
    r_min: float = 0.9,
    slope_ratio_min: float = 0.9,
    slope_ratio_max: float = 1.05,
) -> list[ChartPattern]:
    """Detect Bullish and Bearish Flags using pivot-point based parallel trendlines."""
    if len(candles) < min_bars + 5:
        return []

    highs = np.array([c.high for c in candles])
    lows = np.array([c.low for c in candles])
    closes = np.array([c.close for c in candles])

    high_idx, low_idx = _find_pivot_points(highs, lows, left=3, right=3)

    window_end = len(candles) - 1
    window_start = max(0, window_end - max_bars)

    high_idx = high_idx[(high_idx >= window_start) & (high_idx <= window_end)]
    low_idx = low_idx[(low_idx >= window_start) & (low_idx <= window_end)]

    if len(high_idx) < 3 or len(low_idx) < 3:
        return []

    # Fit trendlines to pivot points using linear regression
    slmax, intercmax, rmax, _, _ = linregress(high_idx, np.array([c.high for c in candles])[high_idx])
    slmin, intercmin, rmin_val, _, _ = linregress(low_idx, np.array([c.low for c in candles])[low_idx])

    # Check R-squared for both lines
    if abs(rmax) < r_min or abs(rmin_val) < r_min:
        return []

    # Check slope ratio (parallel lines = slope ratio ~1.0)
    if slmax == 0 or slmin == 0:
        return []
    slope_ratio = slmin / slmax

    if not (slope_ratio_min <= abs(slope_ratio) <= slope_ratio_max):
        return []

    # Both lines must slope same direction (both up or both down)
    if slmax * slmin <= 0:
        return []

    # Create trendlines
    upper_line = _fit_trendline(high_idx, np.array([c.high for c in candles])[high_idx])
    lower_line = _fit_trendline(low_idx, np.array([c.low for c in candles])[low_idx])

    if not upper_line or not lower_line:
        return []

    # Count touches
    upper_touches = _count_touches(candles, upper_line, tolerance_pips, pip)
    lower_touches = _count_touches(candles, lower_line, tolerance_pips, pip)

    if upper_touches < 2 or lower_touches < 2:
        return []

    # Check flag height vs pole height
    pole_end = window_start + (window_end - window_start) // 3
    if pole_end <= window_start + 3:
        return []

    pole_start_price = np.array([c.close for c in candles])[window_start]
    pole_end_price = np.array([c.close for c in candles])[pole_end]
    pole_move = abs(pole_end_price - pole_start_price)
    pole_height_pips = pole_move / pip if pip > 0 else 0

    if pole_height_pips < 20:
        return []

    flag_height = upper_line.price_at(window_end) - lower_line.price_at(window_end)
    flag_height_pips = flag_height / pip if pip > 0 else 0

    if flag_height_pips > pole_height_pips * 0.6:
        return []

    # Quality
    upper_quality = _calculate_quality(upper_line, candles, pip)
    lower_quality = _calculate_quality(lower_line, candles, pip)
    quality = (upper_quality + lower_quality) / 2

    pole_direction = 1 if pole_end_price > pole_start_price else -1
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


# ═════════════════════════════════════════════════════════════════════════════════
# DOUBLE TOP / BOTTOM DETECTOR (pivot-point based, 3-pivot structure)
# Based on zeta-zetra/chart_patterns doubles.py
# ═════════════════════════════════════════════════════════════════════════════════

def detect_double_top_bottom(
    candles: list,
    pip: float,
    min_bars: int = 20,
    max_bars: int = 120,
    min_touches: int = 1,
    tolerance_pips: float = 1.5,
    price_tolerance_pct: float = 0.02,
) -> list[ChartPattern]:
    """
    Detect Double Tops and Double Bottoms using 3-pivot structure (2 peaks + 1 trough or 2 troughs + 1 peak).
    Based on zeta-zetra/chart_patterns doubles.py approach.
    """
    if len(candles) < min_bars:
        return []

    highs = np.array([c.high for c in candles])
    lows = np.array([c.low for c in candles])
    closes = np.array([c.close for c in candles])

    high_idx, low_idx = _find_pivot_points(highs, lows, left=5, right=5)

    window_end = len(candles) - 1
    window_start = max(0, window_end - max_bars)

    high_idx = high_idx[(high_idx >= window_start) & (high_idx <= window_end)]
    low_idx = low_idx[(low_idx >= window_start) & (low_idx <= window_end)]

    patterns = []
    seen_breakouts = set()

    # DOUBLE TOP: 2 peaks, 1 trough between them
    if len(high_idx) >= 2 and len(low_idx) >= 1:
        for i in range(len(high_idx) - 1):
            for j in range(i + 1, len(high_idx)):
                idx1, idx2 = high_idx[i], high_idx[j]
                price1, price2 = highs[idx1], highs[idx2]

                avg_price = (price1 + price2) / 2
                diff_pct = abs(price1 - price2) / avg_price

                if diff_pct > price_tolerance_pct:
                    continue

                # Must have a trough between peaks
                between_lows = lows[idx1:idx2+1]
                if len(between_lows) < 3:
                    continue
                valley_price = np.min(between_lows)
                valley_idx = idx1 + np.argmin(between_lows)

                # Valley should be significantly lower
                retrace_pct = (avg_price - valley_price) / avg_price
                if retrace_pct < 0.01:
                    continue

                # Neckline = horizontal at valley
                neckline = TrendLine(
                    start_idx=idx1, start_price=valley_price,
                    end_idx=idx2, end_price=valley_price,
                    slope=0.0, intercept=valley_price,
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
                    continue

                if breakout_idx in seen_breakouts:
                    continue
                seen_breakouts.add(breakout_idx)

                height_pips = (avg_price - valley_price) / pip if pip > 0 else 0
                width_bars = idx2 - idx1

                quality = 1.0 - diff_pct / price_tolerance_pct

                breakout_time = candles[breakout_idx].time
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
                    neckline=neckline,
                    breakout_idx=breakout_idx,
                    breakout_price=breakout_price,
                    breakout_time=breakout_time,
                )
                patterns.append(pattern)
                log.info(f"[CX DoubleTop] Detected at bar {breakout_idx}, "
                         f"confidence={pattern.confidence:.2f}, height={height_pips:.1f}pips")

    # DOUBLE BOTTOM: 2 troughs, 1 peak between
    if len(low_idx) >= 2 and len(high_idx) >= 1:
        for i in range(len(low_idx) - 1):
            for j in range(i + 1, len(low_idx)):
                idx1, idx2 = low_idx[i], low_idx[j]
                price1, price2 = lows[idx1], lows[idx2]

                avg_price = (price1 + price2) / 2
                diff_pct = abs(price1 - price2) / avg_price

                if diff_pct > price_tolerance_pct:
                    continue

                # Must have a peak between troughs
                between_highs = highs[idx1:idx2+1]
                if len(between_highs) < 3:
                    continue
                peak_price = np.max(between_highs)
                peak_idx = idx1 + np.argmax(between_highs)

                retrace_pct = (peak_price - avg_price) / avg_price
                if retrace_pct < 0.01:
                    continue

                # Neckline at peak level
                neckline = TrendLine(
                    start_idx=idx1, start_price=peak_price,
                    end_idx=idx2, end_price=peak_price,
                    slope=0.0, intercept=peak_price,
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

                if breakout_idx in seen_breakouts:
                    continue
                seen_breakouts.add(breakout_idx)

                height_pips = (peak_price - avg_price) / pip if pip > 0 else 0
                width_bars = idx2 - idx1

                quality = 1.0 - diff_pct / price_tolerance_pct

                breakout_time = candles[breakout_idx].time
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
                    neckline=neckline,
                    breakout_idx=breakout_idx,
                    breakout_price=breakout_price,
                    breakout_time=breakout_time,
                )
                patterns.append(pattern)
                log.info(f"[CX DoubleBottom] Detected at bar {breakout_idx}, "
                         f"confidence={pattern.confidence:.2f}, height={height_pips:.1f}pips")

    return patterns


# ═════════════════════════════════════════════════════════════════════════════════
# HEAD AND SHOULDERS DETECTOR (5-pivot structure: peak-trough-peak-trough-peak)
# Based on zeta-zetra/chart_patterns head_and_shoulders.py
# ═════════════════════════════════════════════════════════════════════════════════

def detect_head_shoulders(
    candles: list,
    pip: float,
    min_bars: int = 30,
    max_bars: int = 150,
    min_touches: int = 1,
    tolerance_pips: float = 1.5,
    shoulder_tolerance_pct: float = 0.03,
) -> list[ChartPattern]:
    """
    Detect Head & Shoulders and Inverse Head & Shoulders using 5-pivot structure.
    Based on zeta-zetra/chart_patterns head_and_shoulders.py approach.
    """
    if len(candles) < min_bars:
        return []

    highs = np.array([c.high for c in candles])
    lows = np.array([c.low for c in candles])
    closes = np.array([c.close for c in candles])

    high_idx, low_idx = _find_pivot_points(highs, lows, left=5, right=5)

    window_end = len(candles) - 1
    window_start = max(0, window_end - max_bars)

    high_idx = high_idx[(high_idx >= window_start) & (high_idx <= window_end)]
    low_idx = low_idx[(low_idx >= window_start) & (low_idx <= window_end)]

    patterns = []
    seen_breakouts = set()

    # HEAD & SHOULDERS: 3 peaks, 2 troughs (peak-trough-peak-trough-peak)
    if len(high_idx) >= 3 and len(low_idx) >= 2:
        for i in range(len(high_idx) - 2):
            for j in range(i + 1, len(high_idx) - 1):
                for k in range(j + 1, len(high_idx)):
                    p1, head, p3 = high_idx[i], high_idx[j], high_idx[k]
                    price1, head_price, price3 = highs[p1], highs[head], highs[p3]

                    # Head must be higher than both shoulders
                    if head_price <= price1 or head_price <= price3:
                        continue

                    # Shoulders roughly equal (within tolerance)
                    shoulder_avg = (price1 + price3) / 2
                    shoulder_diff_pct = abs(price1 - price3) / shoulder_avg
                    if shoulder_diff_pct > shoulder_tolerance_pct:
                        continue

                    # Find troughs between peaks
                    trough1_lows = lows[p1:head+1]
                    trough2_lows = lows[head:p3+1]
                    if len(trough1_lows) < 3 or len(trough2_lows) < 3:
                        continue

                    trough1_price = np.min(trough1_lows)
                    trough1_idx = p1 + np.argmin(trough1_lows)
                    trough2_price = np.min(trough2_lows)
                    trough2_idx = head + np.argmin(trough2_lows)

                    # Neckline
                    neckline = _fit_trendline(
                        np.array([trough1_idx, trough2_idx]),
                        np.array([trough1_price, trough2_price])
                    )
                    if not neckline:
                        continue

                    # Check for neckline break after right shoulder
                    breakout_idx = None
                    breakout_price = None
                    for m in range(p3 + 1, min(p3 + 30, len(candles))):
                        if closes[m] < neckline.price_at(m):
                            breakout_idx = m
                            breakout_price = closes[m]
                            break

                    if breakout_idx is None:
                        continue

                    if breakout_idx in seen_breakouts:
                        continue
                    seen_breakouts.add(breakout_idx)

                    height_pips = (head_price - neckline.price_at(head)) / pip if pip > 0 else 0
                    width_bars = p3 - p1

                    head_prominence = (head_price - shoulder_avg) / shoulder_avg
                    quality = (1.0 - shoulder_diff_pct / shoulder_tolerance_pct) * 0.5 + min(1.0, head_prominence * 5) * 0.5

                    breakout_time = candles[breakout_idx].time
                    pattern = ChartPattern(
                        pattern_type=PatternType.HEAD_SHOULDERS,
                        direction=PatternDirection.BEARISH,
                        timeframe="",
                        entry_tf="",
                        start_idx=p1,
                        end_idx=breakout_idx,
                        height_pips=height_pips,
                        width_bars=width_bars,
                        confidence=min(0.95, 0.65 + quality * 0.3),
                        quality=quality,
                        neckline=neckline,
                        breakout_idx=breakout_idx,
                        breakout_price=breakout_price,
                        breakout_time=breakout_time,
                    )
                    patterns.append(pattern)
                    log.info(f"[CX H&S] Detected at bar {breakout_idx}, "
                             f"confidence={pattern.confidence:.2f}, height={height_pips:.1f}pips")

    # INVERSE HEAD & SHOULDERS: 3 troughs, 2 peaks
    if len(low_idx) >= 3 and len(high_idx) >= 2:
        for i in range(len(low_idx) - 2):
            for j in range(i + 1, len(low_idx) - 1):
                for k in range(j + 1, len(low_idx)):
                    p1, head, p3 = low_idx[i], low_idx[j], low_idx[k]
                    price1, head_price, price3 = lows[p1], lows[head], lows[p3]

                    # Head must be lower than both shoulders
                    if head_price >= price1 or head_price >= price3:
                        continue

                    # Shoulders roughly equal
                    shoulder_avg = (price1 + price3) / 2
                    shoulder_diff_pct = abs(price1 - price3) / shoulder_avg
                    if shoulder_diff_pct > shoulder_tolerance_pct:
                        continue

                    # Find peaks between troughs
                    peak1_highs = highs[p1:head+1]
                    peak2_highs = highs[head:p3+1]
                    if len(peak1_highs) < 3 or len(peak2_highs) < 3:
                        continue

                    peak1_price = np.max(peak1_highs)
                    peak1_idx = p1 + np.argmax(peak1_highs)
                    peak2_price = np.max(peak2_highs)
                    peak2_idx = head + np.argmax(peak2_highs)

                    # Neckline
                    neckline = _fit_trendline(
                        np.array([peak1_idx, peak2_idx]),
                        np.array([peak1_price, peak2_price])
                    )
                    if not neckline:
                        continue

                    # Check for neckline break after right shoulder
                    breakout_idx = None
                    breakout_price = None
                    for m in range(p3 + 1, min(p3 + 30, len(candles))):
                        if closes[m] > neckline.price_at(m):
                            breakout_idx = m
                            breakout_price = closes[m]
                            break

                    if breakout_idx is None:
                        continue

                    if breakout_idx in seen_breakouts:
                        continue
                    seen_breakouts.add(breakout_idx)

                    height_pips = (neckline.price_at(head) - head_price) / pip if pip > 0 else 0
                    width_bars = p3 - p1

                    head_prominence = (shoulder_avg - head_price) / shoulder_avg
                    quality = (1.0 - shoulder_diff_pct / shoulder_tolerance_pct) * 0.5 + min(1.0, head_prominence * 5) * 0.5

                    breakout_time = candles[breakout_idx].time
                    pattern = ChartPattern(
                        pattern_type=PatternType.INVERSE_HS,
                        direction=PatternDirection.BULLISH,
                        timeframe="",
                        entry_tf="",
                        start_idx=p1,
                        end_idx=breakout_idx,
                        height_pips=height_pips,
                        width_bars=width_bars,
                        confidence=min(0.95, 0.65 + quality * 0.3),
                        quality=quality,
                        neckline=neckline,
                        breakout_idx=breakout_idx,
                        breakout_price=breakout_price,
                        breakout_time=breakout_time,
                    )
                    patterns.append(pattern)
                    log.info(f"[CX Inverse H&S] Detected at bar {breakout_idx}, "
                             f"confidence={pattern.confidence:.2f}, height={height_pips:.1f}pips")

    return patterns


# ═════════════════════════════════════════════════════════════════════════════════
# PENNANT DETECTOR (pivot-point based, converging lines)
# Based on zeta-zetra/chart_patterns pennant.py
# ═════════════════════════════════════════════════════════════════════════════════

def detect_pennants(
    candles: list,
    pip: float,
    min_bars: int = 8,
    max_bars: int = 40,
    min_touches: int = 2,
    tolerance_pips: float = 1.5,
    r_min: float = 0.85,
    slope_ratio_min: float = 0.5,
    slope_ratio_max: float = 2.0,
    convergence_ratio_max: float = 0.9,
) -> list[ChartPattern]:
    """
    Detect Bullish and Bearish Pennants using pivot-point based converging trendlines.
    More lenient than reference to handle real-market imperfections:
    - Allows same-direction convergence (like wedges but shorter)
    - More lenient slope ratio (0.5-2.0)
    - Lower R² requirement (0.85)
    - Convergence check (width_end < 0.9 * width_start)
    """
    if len(candles) < min_bars + 5:
        return []

    highs = np.array([c.high for c in candles])
    lows = np.array([c.low for c in candles])
    closes = np.array([c.close for c in candles])

    high_idx, low_idx = _find_pivot_points(highs, lows, left=3, right=3)

    window_end = len(candles) - 1
    window_start = max(0, window_end - max_bars)

    high_idx = high_idx[(high_idx >= window_start) & (high_idx <= window_end)]
    low_idx = low_idx[(low_idx >= window_start) & (low_idx <= window_end)]

    if len(high_idx) < 3 or len(low_idx) < 3:
        return []

    # Fit trendlines to pivot points
    slmax, intercmax, rmax, _, _ = linregress(high_idx, np.array([c.high for c in candles])[high_idx])
    slmin, intercmin, rmin_val, _, _ = linregress(low_idx, np.array([c.low for c in candles])[low_idx])

    # Check R-squared (more lenient)
    if abs(rmax) < r_min or abs(rmin_val) < r_min:
        return []

    # Pennant: lines must CONVERGE (width decreasing)
    # Allow both same-direction (different steepness) and opposite-direction convergence
    if slmax == 0 or slmin == 0:
        return []
    
    # Slope ratio (allow wider range for real markets)
    slope_ratio = abs(slmax / slmin)
    if not (slope_ratio_min <= slope_ratio <= slope_ratio_max):
        return []

    # Create trendlines
    upper_line = _fit_trendline(high_idx, np.array([c.high for c in candles])[high_idx])
    lower_line = _fit_trendline(low_idx, np.array([c.low for c in candles])[low_idx])

    if not upper_line or not lower_line:
        return []

    # Check convergence
    window_end = len(candles) - 1
    window_start = max(0, window_end - max_bars)

    upper_at_end = upper_line.price_at(window_end)
    lower_at_end = lower_line.price_at(window_end)
    upper_at_pole = upper_line.price_at(window_start)
    lower_at_pole = lower_line.price_at(window_start)

    width_start = upper_at_pole - lower_at_pole
    width_end = upper_at_end - lower_at_end

    if width_end >= width_start * convergence_ratio_max:
        return []

    convergence_ratio = width_end / width_start if width_start > 0 else 0

    # Touches
    upper_touches = _count_touches(candles, upper_line, tolerance_pips, pip)
    lower_touches = _count_touches(candles, lower_line, tolerance_pips, pip)

    if upper_touches < 2 or lower_touches < 2:
        return []

    # Quality
    upper_quality = _calculate_quality(upper_line, candles, pip)
    lower_quality = _calculate_quality(lower_line, candles, pip)
    quality = (upper_quality + lower_quality) / 2

    # Pole
    pole_end = window_start + (window_end - window_start) // 3
    if pole_end <= window_start + 2:
        return []

    pole_start_price = np.array([c.close for c in candles])[window_start]
    pole_end_price = np.array([c.close for c in candles])[pole_end]
    pole_move = abs(pole_end_price - pole_start_price)
    pole_height_pips = pole_move / pip if pip > 0 else 0

    if pole_height_pips < 15:
        return []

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
             f"confidence={pattern.confidence:.2f}, pole={pole_height_pips:.1f}pips, conv={convergence_ratio:.2f}")
    return [pattern]


# ═════════════════════════════════════════════════════════════════════════════════
# RECTANGLE DETECTOR (horizontal parallel lines — support/resistance)
# Based on "Mastering Chart Patterns" Ch 7: Rectangle = horizontal parallel lines
# Continuation or reversal; multiple touches on both lines; breakout confirms
# ═════════════════════════════════════════════════════════════════════════════════

def detect_rectangles(
    candles: list,
    pip: float,
    min_bars: int = 20,
    max_bars: int = 150,
    min_touches: int = 2,
    tolerance_pips: float = 3.0,  # Wider tolerance for real market noise
    breakout_confirm_bars: int = 3,
) -> list[ChartPattern]:
    """
    Detect Rectangle patterns (horizontal support/resistance).
    Rectangle = price bouncing between horizontal support and resistance.
    Breakout above resistance = bullish; below support = bearish.
    """
    if len(candles) < min_bars:
        return []

    highs = np.array([c.high for c in candles])
    lows = np.array([c.low for c in candles])
    closes = np.array([c.close for c in candles])

    high_idx, low_idx = _find_pivot_points(highs, lows, left=5, right=5)

    window_end = len(candles) - 1
    window_start = max(0, window_end - max_bars)

    high_idx = high_idx[(high_idx >= window_start) & (high_idx <= window_end)]
    low_idx = low_idx[(low_idx >= window_start) & (low_idx <= window_end)]

    if len(high_idx) < 3 or len(low_idx) < 3:
        return []

    # Get pivot prices
    pivot_highs = np.array([c.high for c in candles])[high_idx]
    pivot_lows = np.array([c.low for c in candles])[low_idx]

    # Calculate horizontal levels as mean of pivot highs/lows
    avg_high = np.mean(pivot_highs)
    avg_low = np.mean(pivot_lows)

    # Quality: how close are pivots to the horizontal lines? (R² equivalent for horizontal)
    # For horizontal line, R² = 1 - (variance around mean / variance around line)
    # Since line is horizontal at mean, this is 1 - (var / var) = 0... wait
    # Better: use coefficient of determination for horizontal fit
    # R² = 1 - SS_res/SS_tot where SS_res = sum((y - mean)^2) and SS_tot = sum((y - mean)^2)
    # For horizontal line at mean: R² = 0. We need a different measure.
    
    # Use: quality = 1 - (std_dev / range) for each level
    high_std = np.std(pivot_highs)
    low_std = np.std(pivot_lows)
    high_range = np.max(pivot_highs) - np.min(pivot_highs) if len(pivot_highs) > 1 else 1
    low_range = np.max(pivot_lows) - np.min(pivot_lows) if len(pivot_lows) > 1 else 1
    
    high_quality = max(0.0, 1.0 - (high_std / (high_range + 1e-10)))
    low_quality = max(0.0, 1.0 - (low_std / (low_range + 1e-10)))
    quality = (high_quality + low_quality) / 2

    if quality < 0.5:  # Minimum quality threshold
        return []

    # Create horizontal trendlines at mean levels
    window_end = len(candles) - 1
    window_start = max(0, window_end - max_bars)

    upper_line = TrendLine(
        start_idx=window_start, start_price=avg_high,
        end_idx=window_end, end_price=avg_high,
        slope=0.0, intercept=avg_high,
    )
    lower_line = TrendLine(
        start_idx=window_start, start_price=avg_low,
        end_idx=window_end, end_price=avg_low,
        slope=0.0, intercept=avg_low,
    )

    # Count touches on horizontal lines
    upper_touches = _count_touches(candles, upper_line, tolerance_pips, pip)
    lower_touches = _count_touches(candles, lower_line, tolerance_pips, pip)

    if upper_touches < min_touches or lower_touches < min_touches:
        return []

    # Rectangle height
    rect_height = avg_high - avg_low
    rect_height_pips = rect_height / pip if pip > 0 else 0

    if rect_height_pips < 10:  # Minimum rectangle height
        return []

    # Check for breakout in recent bars
    breakout_idx = None
    breakout_price = None
    breakout_direction = None

    # Check recent bars for breakout
    for i in range(window_end - breakout_confirm_bars + 1, window_end + 1):
        if closes[i] > avg_high + tolerance_pips * pip:
            breakout_idx = i
            breakout_price = closes[i]
            breakout_direction = "bullish"
            break
        elif closes[i] < avg_low - tolerance_pips * pip:
            breakout_idx = i
            breakout_price = closes[i]
            breakout_direction = "bearish"
            break

    if breakout_idx is None:
        # No breakout yet — still valid pattern but lower confidence
        recent_closes = closes[window_end - 5:window_end + 1]
        if np.mean(recent_closes) > (avg_high + avg_low) / 2:
            breakout_direction = "bullish"
        else:
            breakout_direction = "bearish"
        breakout_idx = window_end
        breakout_price = closes[window_end]

    if breakout_direction == "bullish":
        pattern_type = PatternType.RECTANGLE_BULLISH
        direction = PatternDirection.BULLISH
    else:
        pattern_type = PatternType.RECTANGLE_BEARISH
        direction = PatternDirection.BEARISH

    # Height for measured move = rectangle height
    height_pips = rect_height_pips
    width_bars = window_end - window_start

    pattern = ChartPattern(
        pattern_type=pattern_type,
        direction=direction,
        timeframe="",
        entry_tf="",
        start_idx=window_start,
        end_idx=breakout_idx if breakout_idx else window_end,
        height_pips=height_pips,
        width_bars=width_bars,
        confidence=min(0.9, 0.5 + quality * 0.3),
        quality=quality,
        upper_line=upper_line,
        lower_line=lower_line,
        breakout_idx=breakout_idx,
        breakout_price=breakout_price,
    )

    log.info(f"[CX Rectangle] Detected {pattern.pattern_type.value} at bar {window_end}, "
             f"confidence={pattern.confidence:.2f}, height={height_pips:.1f}pips, touches=U{upper_touches}L{lower_touches}, quality={quality:.2f}")
    return [pattern]