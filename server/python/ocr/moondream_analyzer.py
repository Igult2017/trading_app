#!/usr/bin/env python3
"""
moondream_analyzer.py
─────────────────────
Moondream VLM-based screenshot analyzer for trade data extraction.
Can use local Photon engine or cloud API.
"""

import sys
import os
import json
import base64
import traceback

_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _HERE)

try:
    import moondream as md
except ImportError:
    print(json.dumps({
        "success": False,
        "error": "moondream not installed. Run: pip install moondream",
        "method": "moondream",
    }))
    sys.exit(1)


# ─────────────────────────────────────────────────────────────────────────────
# DETAILED PROMPT — mirrors Gemini's extraction logic for trading screenshots
# ─────────────────────────────────────────────────────────────────────────────
MOONDREAM_PROMPT = """You are an expert trading chart and platform screenshot analyzer.

Extract ALL trading data from this screenshot. Return ONLY valid JSON (no markdown, no explanation) with ALL fields below. Use null only when a value is genuinely not visible — never omit a field, never guess.

{
  "instrument": "symbol exactly as shown (EUR/USD, XAU/USD, NAS100, BTCUSD)",
  "pairCategory": "Major, Minor, Exotic, Index, Crypto, Commodity, or Stock",
  "timeframe": "e.g. 4H, 1H, 15M, 1D",
  "direction": "Long or Short",
  "orderType": "Market, Limit, or Stop",
  "entryPrice": number or null,
  "openingPrice": number or null,
  "closingPrice": number or null,
  "stopLoss": number or null,
  "takeProfit": number or null,
  "plannedSlPips": number or null,
  "plannedTpPips": number or null,
  "actualSlPips": number or null,
  "actualTpPips": number or null,
  "stopLossDistance": number or null,
  "takeProfitDistance": number or null,
  "lotSize": number or null,
  "units": number or null,
  "contractSize": number or null,
  "plannedRR": number or null,
  "riskReward": number or null,
  "achievedRR": number or null,
  "priceExcursionR": number or null,
  "entryTime": "YYYY-MM-DDTHH:mm:ss or null",
  "exitTime": "YYYY-MM-DDTHH:mm:ss or null",
  "brokerTimezone": number or null,
  "sessionName": "Sydney, Tokyo, London, Overlap, New York, or null",
  "sessionPhase": "Open, Mid, Close, or null",
  "dayOfWeek": "Monday-Sunday or null",
  "outcome": "Win, Loss, BE, or Open",
  "openPLPips": number or null,
  "closedPLPips": number or null,
  "profitLossPoints": number or null,
  "drawdownPoints": number or null,
  "runUpPoints": number or null,
  "primaryExitReason": "Target Hit, Partial TP, Trailing Stop, Stop Hit, Break-Even, Time Exit, Manual, or null",
  "chartType": "Candles, Bars, or Line",
  "spreadInfo": "any spread data visible or null",
  "additionalNotes": "any other relevant data visible or null"
}

══════════════════════════════════════════════════════════════════════════════
CRITICAL EXTRACTION RULES — FOLLOW EXACTLY
══════════════════════════════════════════════════════════════════════════════

TIMESTAMPS — CHECK THESE LOCATIONS FIRST:
1. STATUS BAR (bottom): "Replay mode... Last processed tick: YYYY-MM-DD HH:MM:SS" → exitTime
2. X-AXIS: highlighted/coloured date labels. LEFTMOST = entryTime, RIGHTMOST = exitTime
3. TRADE PANEL: "Open time:", "Close time:", "Entry:", "Exit:" labels
Combine date + nearest time. Example: "Mon 09 Sept'19" + "15:58" → "2019-09-09T15:58:00"

DIRECTION — use priority order (first match wins):
- EXPLICIT TEXT: "Buy"/"BUY"/"Long"/"LONG" → Long | "Sell"/"SELL"/"Short"/"SHORT" → Short
- MT4/MT5 "Type" or "Direction" column: "buy" → Long, "sell" → Short
- ARROW/ICON: Blue/green UP arrow → Long, Red/orange DOWN arrow → Short
- SL/TP GEOMETRY: SL ABOVE entry + TP BELOW → Short | SL BELOW + TP ABOVE → Long
- NEVER guess from candle colours alone

OUTCOME — use priority order:
- EXPLICIT P&L NUMBER: Positive (green, "+") → Win | Negative (red, "−") → Loss | ~0 → BE
- PRICE AT TP/SL: Exit at TP level → Win | Exit at SL level → Loss
- PLATFORM LABELS: "TP hit"/"Target reached" → Win | "SL hit"/"Stopped out" → Loss
- "Open"/"Active"/no exit time → Open

RISK/REWARD (plannedRR, achievedRR) — THE KEY FIELDS:
- EXPLICIT LABEL: "Ratio"/"R:R"/"RR"/"Risk:Reward" → copy number (e.g. "2.31" from "1:2.31")
- TWO BOXES: Risk pips / Reward pips → divide (Reward/Risk)
- COMPUTE FROM PRICES: achievedRR = |close-entry|/|entry-SL|, plannedRR = |TP-entry|/|entry-SL|
- ALWAYS POSITIVE NUMBER — sign is in "outcome" field

LOT SIZE: Labels "Lots"/"Volume"/"Size"/"Lot"/"Qty" → copy exact decimal (0.01, 0.1, 0.5, 1.0)

ENTRY PRICE: "Open"/"Price"/"Entry"/"@"/dashed line on right axis → copy exact (1.09250 not 1.09)

CLOSING PRICE: "Close"/"Exit"/end of trade bracket/orange arrow on right axis → copy exact

BROKER TIMEZONE: MT4/MT5 default UTC+2 winter / UTC+3 summer. Check chart footer. Return integer (2 or 3).

CHART TYPE: "Candles"/"Bars"/"Line"

OUTCOME REASON: "Target Hit" if TP reached, "Stop Hit" if SL reached, "Manual" if closed manually, etc.

COPY EXACT NUMBERS — do not round. Return null only if genuinely not visible anywhere.
"""


def analyze_with_moondream(b64_image: str, api_key: str = None, use_local: bool = False) -> dict:
    """
    Analyze trading screenshot with Moondream VLM.
    Returns structured trade data matching the journal schema.
    """
    try:
        # Initialize Moondream
        if use_local:
            model = md.vl(local=True, model="moondream2")
        else:
            if not api_key:
                return {
                    "success": False,
                    "error": "MOONDREAM_API_KEY required for cloud mode",
                    "method": "moondream",
                }
            model = md.vl(api_key=api_key)

        # Decode image
        image_data = base64.b64decode(b64_image)
        
        # Query for trade data extraction
        result = model.query(image_data, MOONDREAM_PROMPT)
        
        # Parse the response
        try:
            import re
            json_match = re.search(r'\{.*\}', result.get('answer', ''), re.DOTALL)
            if json_match:
                fields = json.loads(json_match.group())
            else:
                fields = {"raw_response": result.get('answer', '')}
        except json.JSONDecodeError:
            fields = {"raw_response": result.get('answer', '')}

        return {
            "success": True,
            "fields": fields,
            "method": "moondream",
            "confidence": fields.get("confidence", "medium"),
        }

    except Exception as e:
        return {
            "success": False,
            "error": f"Moondream analysis failed: {str(e)}",
            "method": "moondream",
        }


def main():
    b64 = sys.stdin.read().strip()
    if not b64:
        print(json.dumps({
            "success": False,
            "error": "No image data received on stdin",
            "method": "moondream",
        }))
        return

    api_key = os.environ.get("MOONDREAM_API_KEY")
    use_local = os.environ.get("MOONDREAM_LOCAL", "false").lower() == "true"

    result = analyze_with_moondream(b64, api_key, use_local)
    print(json.dumps(result, indent=2, default=str))


if __name__ == "__main__":
    main()