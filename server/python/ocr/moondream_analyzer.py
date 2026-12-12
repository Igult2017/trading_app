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
        prompt = """Extract all trade data from this trading screenshot. Return ONLY JSON with these fields:
{
  "instrument": "e.g. EUR/USD, GBP/JPY, XAUUSD",
  "direction": "Long or Short",
  "entryPrice": "e.g. 1.0925",
  "stopLoss": "e.g. 1.0900",
  "takeProfit": "e.g. 1.0975",
  "lotSize": "e.g. 0.5",
  "entryTime": "ISO timestamp if visible, e.g. 2024-01-15T10:30:00",
  "exitTime": "ISO timestamp if visible",
  "closedPLPoints": "P/L in points if visible",
  "riskReward": "RR ratio if visible",
  "outcome": "Win, Loss, Breakeven, or null if unknown",
  "dayOfWeek": "Monday-Sunday if date visible",
  "sessionName": "London, New York, Asian, or Sydney",
  "confidence": "high, medium, or low"
}"""

        result = model.query(image_data, prompt)
        
        # Parse the response
        try:
            # Try to extract JSON from response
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

    # Check for API key in environment
    api_key = os.environ.get("MOONDREAM_API_KEY")
    use_local = os.environ.get("MOONDREAM_LOCAL", "false").lower() == "true"

    result = analyze_with_moondream(b64, api_key, use_local)
    print(json.dumps(result, indent=2, default=str))


if __name__ == "__main__":
    main()