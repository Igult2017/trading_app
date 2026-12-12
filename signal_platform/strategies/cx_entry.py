"""
CX Entry Refinement — Lower Timeframe Breakout Confirmation with CHOCH + Pullback Entry.

Implements the methodology:
1. Pattern detected on HTF (4HR/1HR), neckline break confirmed
2. Mark neckline break candle close as reference line
3. Drop to LTF (5M for 4HR, 1M for 1HR)
5. Wait for CHOCH / structure break on LTF
6. Wait for pullback to neckline/level
6. Place stop order after pullback completes
"""

import logging
from dataclasses import dataclass
from typing import Optional
from enum import Enum

from core.types import Direction
from shared.pip import pip_size

log = logging.getLogger(__name__)


class OrderType(Enum):
    BUY_STOP  = "BUY STOP"
    SELL_STOP = "SELL STOP"
    BUY_LIMIT = "BUY LIMIT"
    SELL_LIMIT = "SELL LIMIT"


class EntryState(Enum):
    """Entry refinement state machine."""
    WAITING_CHOCH = "waiting_choch"      # Waiting for CHOCH/structure break on LTF
    WAITING_PULLBACK = "waiting_pullback"  # CHOCH occurred, waiting for pullback
    READY = "ready"                        # Pullback complete, ready for stop order


@dataclass
class RefinedEntry:
    direction: Direction
    entry_price: float
    stop_loss: float
    take_profit: float
    risk_reward: float
    order_type: OrderType
    chart_bands: list  # [(low, high, color, label)]
    confidence: float
    # New fields for CHOCH+pullback methodology
    neckline_break_price: float = 0.0
    neckline_break_time: int = 0
    choch_price: float = 0.0
    choch_time: int = 0
    pullback_price: float = 0.0
    pullback_time: int = 0
    entry_method: str = "choch_pullback"  # "neckline_immediate" | "choch_pullback"


def _detect_choch(candles: list, pattern_direction: Direction) -> Optional[dict]:
    """
    Detect the FIRST Change of Character (CHOCH) after neckline break.
    Scans candles chronologically and returns the first CHOCH detected.
    """
    if len(candles) < 10:
        return None

    closes = [c.close for c in candles]
    highs = [c.high for c in candles]
    lows = [c.low for c in candles]
    times = [c.time for c in candles]

    is_bullish = pattern_direction.value == "bullish"

    # Track swing points as we scan chronologically
    swing_highs = []  # (idx, price, time)
    swing_lows = []   # (idx, price, time)

    # First pass: identify all swing points
    for i in range(2, len(candles) - 2):
        # Swing high
        if highs[i] > highs[i-1] and highs[i] > highs[i-2] and \
           highs[i] > highs[i+1] and highs[i] > highs[i+2]:
            swing_highs.append((i, highs[i], times[i]))
        # Swing low
        if lows[i] < lows[i-1] and lows[i] < lows[i-2] and \
           lows[i] < lows[i+1] and lows[i] < lows[i+2]:
            swing_lows.append((i, lows[i], times[i]))

    if is_bullish:
        # Bullish CHOCH: price breaks above a swing HIGH
        if not swing_highs:
            return None
        
        # Scan chronologically for first break above a swing high
        last_swing_high_idx = -1
        last_swing_high_price = None
        last_swing_high_time = None
        
        for i in range(len(candles)):
            # Update last swing high if we passed one
            while swing_highs and swing_highs[0][0] <= i:
                last_swing_high_idx, last_swing_high_price, last_swing_high_time = swing_highs.pop(0)
            
            # Check if current candle breaks above the last swing high
            if last_swing_high_price is not None and highs[i] > last_swing_high_price:
                return {
                    "choch_type": "bullish_choch",
                    "choch_price": last_swing_high_price,
                    "choch_time": last_swing_high_time,
                    "break_price": highs[i],
                    "break_time": times[i],
                    "swing_idx": i,  # approximate
                }
        
        return None

    else:
        # Bearish CHOCH: price breaks below a swing LOW
        if not swing_lows:
            return None
        
        # Scan chronologically for first break below a swing low
        last_swing_low_idx = -1
        last_swing_low_price = None
        last_swing_low_time = None
        
        for i in range(len(candles)):
            # Update last swing low if we passed one
            while swing_lows and swing_lows[0][0] <= i:
                last_swing_low_idx, last_swing_low_price, last_swing_low_time = swing_lows.pop(0)
            
            # Check if current candle breaks below the last swing low
            if last_swing_low_price is not None and lows[i] < last_swing_low_price:
                return {
                    "choch_type": "bearish_choch",
                    "choch_price": last_swing_low_price,
                    "choch_time": last_swing_low_time,
                    "break_price": lows[i],
                    "break_time": times[i],
                    "swing_idx": i,
                }
        
        return None


def _detect_pullback(candles: list, choch_info: dict, neckline_price: float, 
                     pattern_direction: Direction, pip: float, lookback: int = 30) -> Optional[dict]:
    """
    Detect pullback to neckline/level after CHOCH.
    Returns pullback info or None.
    """
    if len(candles) < 10:
        return None

    closes = [c.close for c in candles]
    highs = [c.high for c in candles]
    lows = [c.low for c in candles]
    times = [c.time for c in candles]

    is_bullish = pattern_direction.value == "bullish"
    choch_time = choch_info["break_time"]
    choch_price = choch_info["break_price"]

    # Find candles after CHOCH
    choch_idx = None
    for i, t in enumerate(times):
        if t >= choch_time:
            choch_idx = i
            break

    if choch_idx is None:
        return None

    # Look for pullback AFTER CHOCH
    post_choch_candles = list(zip(highs[choch_idx:], lows[choch_idx:], closes[choch_idx:], times[choch_idx:]))

    if is_bullish:
        # Bullish: look for pullback DOWN to neckline area after bullish CHOCH
        # Pullback = price comes down to test neckline/support
        neckline_zone = neckline_price + (2 * 0.0001)  # Small buffer

        for i, (h, l, c, t) in enumerate(post_choch_candles):
            # Check if price pulled back to neckline zone
            if l <= neckline_zone:
                # Found pullback - wait for it to complete (next candle closes above pullback low)
                pullback_low = l
                pullback_time = t

                # Verify pullback completes: next candle should close above pullback low
                if i + 1 < len(post_choch_candles):
                    next_close = post_choch_candles[i + 1][2]
                    if next_close > pullback_low:
                        return {
                            "pullback_price": pullback_low,
                            "pullback_time": pullback_time,
                            "pullback_type": "bullish_pullback_to_neckline",
                            "confirmation_price": next_close,
                            "confirmation_time": post_choch_candles[i + 1][3],
                        }

    else:
        # Bearish: look for pullback UP to neckline area after bearish CHOCH
        neckline_zone = neckline_price - (2 * 0.0001)

        for i, (h, l, c, t) in enumerate(post_choch_candles):
            if h >= neckline_zone:
                pullback_high = h
                pullback_time = t

                if i + 1 < len(post_choch_candles):
                    next_close = post_choch_candles[i + 1][2]
                    if next_close < pullback_high:
                        return {
                            "pullback_price": pullback_high,
                            "pullback_time": pullback_time,
                            "pullback_type": "bearish_pullback_to_neckline",
                            "confirmation_price": next_close,
                            "confirmation_time": post_choch_candles[i + 1][3],
                        }

    return None


def refine_entry_on_lower_tf(
    pattern,
    entry_candles: list,
    higher_tf_candles: list,
    pip: float,
    spread: float,
    min_rr: float = 2.0,
) -> Optional[RefinedEntry]:
    """
    Refine pattern entry using CHOCH + Pullback methodology:
    1. Pattern detected on HTF, neckline break confirmed
    2. Mark neckline break candle close as reference line
    3. Drop to LTF (5M for 4HR, 1M for 1HR)
    4. Wait for CHOCH / structure break on LTF
    5. Wait for pullback to neckline/level
    5. Place stop order after pullback completes
    """
    if not entry_candles or len(entry_candles) < 30:
        return None

    # Get pattern breakout info
    breakout_idx = pattern.breakout_idx
    breakout_price = pattern.breakout_price
    breakout_time = pattern.breakout_time
    pattern_direction = pattern.direction

    if breakout_idx is None or breakout_price is None or breakout_time is None:
        return None

    # Determine entry direction
    is_bullish = pattern.direction.value == "bullish"
    direction = Direction.BUY if is_bullish else Direction.SELL
    order_type = OrderType.BUY_STOP if is_bullish else OrderType.SELL_STOP

    # Get neckline price at the breakout time (using HTF breakout index)
    neckline_price = None
    if pattern.neckline:
        # Use HTF breakout index for neckline trendline (which was created on HTF)
        neckline_price = pattern.neckline.price_at(breakout_idx)

    if neckline_price is None:
        return None

    # 1. MARK: Neckline break reference (from HTF breakout)
    neckline_break_price = breakout_price
    neckline_break_time = breakout_time

    # Slice entry_candles to only include candles AFTER the neckline break time
    # This ensures we only look at LTF price action AFTER the HTF neckline break
    post_break_candles = [c for c in entry_candles if c.time >= neckline_break_time]

    if len(post_break_candles) < 30:
        # Not enough LTF data after neckline break
        return None

    # 2. CHOCH DETECTION on LTF (using only post-break candles)
    choch_info = _detect_choch(post_break_candles, pattern.direction)
    if not choch_info:
        # CHOCH not yet occurred on LTF - not ready
        return None

    choch_price = choch_info["break_price"]
    choch_time = choch_info["break_time"]

    # 3. PULLBACK DETECTION after CHOCH (using post-break candles)
    pullback_info = _detect_pullback(post_break_candles, choch_info, neckline_price, pattern_direction, pip)
    if not pullback_info:
        # Pullback not yet completed - not ready
        return None

    pullback_price = pullback_info["pullback_price"]
    pullback_time = pullback_info["pullback_time"]

    # 6. ENTRY: Stop order at pullback completion
    if is_bullish:
        entry_trigger_price = pullback_info["confirmation_price"] + spread
        # Stop below pullback low
        recent_lows = [c.low for c in post_break_candles[-10:]]
        stop_loss_price = min(recent_lows) - (spread * 2)
    else:
        entry_trigger_price = pullback_info["confirmation_price"] - spread
        recent_highs = [c.high for c in post_break_candles[-10:]]
        stop_loss_price = max(recent_highs) + (spread * 2)

    if entry_trigger_price is None or stop_loss_price is None:
        return None

    # Validate stop distance
    stop_distance = abs(entry_trigger_price - stop_loss_price)
    stop_distance_pips = stop_distance / pip if pip > 0 else 0

    if stop_distance_pips < 5:
        return None

    # Take profit based on pattern height (measured move)
    pattern_height = pattern.height_pips * pip
    if is_bullish:
        take_profit_price = entry_trigger_price + pattern_height
    else:
        take_profit_price = entry_trigger_price - pattern_height

    # Risk:Reward
    risk = stop_distance
    reward = abs(take_profit_price - entry_trigger_price)
    rr = reward / risk if risk > 0 else 0

    if rr < min_rr:
        if is_bullish:
            take_profit_price = entry_trigger_price + (risk * min_rr)
        else:
            take_profit_price = entry_trigger_price - (risk * min_rr)
        rr = min_rr

    # Final validation - evaluate at pullback confirmation time, not current time
    confirmation_price = pullback_info["confirmation_price"]
    entry_distance = abs(entry_trigger_price - confirmation_price)
    entry_distance_pips = entry_distance / pip if pip > 0 else 0

    if entry_distance_pips > 50:
        return None

    # Chart bands for visualization
    chart_bands = []
    # Neckline reference
    chart_bands.append((
        neckline_price - 5 * pip,
        neckline_price + 5 * pip,
        "yellow",
        "Neckline (HTF break)"
    ))
    # CHOCH level
    chart_bands.append((
        choch_info["choch_price"] - 3 * pip,
        choch_info["choch_price"] + 3 * pip,
        "orange",
        f"CHOCH ({choch_info['choch_type']})"
    ))
    # Pullback level
    chart_bands.append((
        pullback_price - 3 * pip,
        pullback_price + 3 * pip,
        "cyan",
        f"Pullback ({pullback_info['pullback_type']})"
    ))

    entry_confidence = min(0.95, 0.85 + 0.1)  # High confidence for CHOCH+pullback

    return RefinedEntry(
        direction=direction,
        entry_price=entry_trigger_price,
        stop_loss=stop_loss_price,
        take_profit=take_profit_price,
        risk_reward=rr,
        order_type=order_type,
        chart_bands=chart_bands,
        confidence=entry_confidence,
        neckline_break_price=neckline_break_price,
        neckline_break_time=neckline_break_time,
        choch_price=choch_price,
        choch_time=choch_time,
        pullback_price=pullback_price,
        pullback_time=pullback_time,
        entry_method="choch_pullback",
    )