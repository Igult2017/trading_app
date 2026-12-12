"""
CX Entry Refinement — Lower Timeframe Breakout Confirmation.

Refines pattern breakouts on entry timeframes (5M for 4HR patterns, 1M for 1HR patterns).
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


def refine_entry_on_lower_tf(
    pattern,
    entry_candles: list,
    higher_tf_candles: list,
    pip: float,
    spread: float,
    min_rr: float = 2.0,
) -> Optional[RefinedEntry]:
    """
    Refine pattern entry on lower timeframe.
    Looks for breakout confirmation and clean entry/stop placement.
    """
    if not entry_candles or len(entry_candles) < 20:
        return None

    # Get pattern breakout info
    breakout_idx = pattern.breakout_idx
    breakout_price = pattern.breakout_price
    pattern_direction = pattern.direction

    if breakout_idx is None or breakout_price is None:
        return None

    # Determine entry direction
    is_bullish = pattern_direction.value == "bullish"
    direction = Direction.BUY if is_bullish else Direction.SELL
    order_type = OrderType.BUY_STOP if is_bullish else OrderType.SELL_STOP

    # Find the breakout candle on entry timeframe
    # We need to align the higher TF breakout with entry TF
    entry_highs = [c.high for c in entry_candles]
    entry_lows = [c.low for c in entry_candles]
    entry_closes = [c.close for c in entry_candles]

    # For patterns with neckline (H&S, Double Top/Bottom), use neckline break
    # For wedges/flags/pennants, use trendline break
    entry_trigger_price = None
    stop_loss_price = None

    if pattern.neckline:
        # Neckline pattern (H&S, Double Top/Bottom)
        neckline_price = pattern.neckline.price_at(len(entry_candles) - 1)
        if is_bullish:
            entry_trigger_price = neckline_price + spread  # Buy stop above neckline
            # Stop below the right shoulder / second bottom
            recent_lows = entry_lows[-10:]
            stop_loss_price = min(recent_lows) - (spread * 2)
        else:
            entry_trigger_price = neckline_price - spread  # Sell stop below neckline
            recent_highs = entry_highs[-10:]
            stop_loss_price = max(recent_highs) + (spread * 2)

    elif pattern.upper_line and pattern.lower_line:
        # Wedge/Flag/Pennant with two trendlines
        if is_bullish:
            # Break above upper trendline
            entry_trigger_price = pattern.upper_line.price_at(len(entry_candles) - 1) + spread
            # Stop below lower trendline or recent low
            recent_lows = entry_lows[-5:]
            stop_loss_price = min(min(recent_lows), pattern.lower_line.price_at(len(entry_candles) - 1)) - (spread * 2)
        else:
            # Break below lower trendline
            entry_trigger_price = pattern.lower_line.price_at(len(entry_candles) - 1) - spread
            recent_highs = entry_highs[-5:]
            stop_loss_price = max(max(recent_highs), pattern.upper_line.price_at(len(entry_candles) - 1)) + (spread * 2)

    else:
        # Fallback: use pattern breakout price
        if is_bullish:
            entry_trigger_price = breakout_price + spread
            recent_lows = entry_lows[-10:]
            stop_loss_price = min(recent_lows) - (spread * 2)
        else:
            entry_trigger_price = breakout_price - spread
            recent_highs = entry_highs[-10:]
            stop_loss_price = max(recent_highs) + (spread * 2)

    if entry_trigger_price is None or stop_loss_price is None:
        return None

    # Validate stop is not too tight (at least 5 pips)
    stop_distance = abs(entry_trigger_price - stop_loss_price)
    stop_distance_pips = stop_distance / pip if pip > 0 else 0

    if stop_distance_pips < 5:
        return None

    # Calculate take profit based on pattern height (measured move)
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
        # Try to adjust TP to meet min RR
        if is_bullish:
            take_profit_price = entry_trigger_price + (risk * min_rr)
        else:
            take_profit_price = entry_trigger_price - (risk * min_rr)
        rr = min_rr

    # Final validation: entry must be reasonable distance from current price
    current_price = entry_closes[-1]
    entry_distance = abs(entry_trigger_price - current_price)
    entry_distance_pips = entry_distance / pip if pip > 0 else 0

    # Entry should be within 50 pips of current price (not chasing)
    if entry_distance_pips > 50:
        return None

    # Chart bands for visualization
    chart_bands = []
    if pattern.neckline:
        chart_bands.append((
            pattern.neckline.price_at(len(entry_candles) - 1) - 5 * pip,
            pattern.neckline.price_at(len(entry_candles) - 1) + 5 * pip,
            "yellow",
            "Neckline"
        ))
    if pattern.upper_line:
        chart_bands.append((
            pattern.upper_line.price_at(len(entry_candles) - 1) - 3 * pip,
            pattern.upper_line.price_at(len(entry_candles) - 1) + 3 * pip,
            "red" if not is_bullish else "green",
            "Upper Trendline"
        ))
    if pattern.lower_line:
        chart_bands.append((
            pattern.lower_line.price_at(len(entry_candles) - 1) - 3 * pip,
            pattern.lower_line.price_at(len(entry_candles) - 1) + 3 * pip,
            "green" if is_bullish else "red",
            "Lower Trendline"
        ))

    # Confidence based on pattern confidence and entry quality
    entry_confidence = min(0.95, pattern.confidence * 0.9 + 0.1)

    return RefinedEntry(
        direction=direction,
        entry_price=entry_trigger_price,
        stop_loss=stop_loss_price,
        take_profit=take_profit_price,
        risk_reward=rr,
        order_type=order_type,
        chart_bands=chart_bands,
        confidence=entry_confidence,
    )