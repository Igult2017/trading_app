"""HIS EUR/USD SETUP OF 03 SEP 2026 — refused as CHOP, and it was a downtrend.

THE EVENT, not a lookalike. He sent a chart of a market the platform had stayed silent on and said:

    "That was not a choppy market, it was a trending and volatile market... That market as you can
     see it is making higher highs and higher lows."
    "we can't say a trending volatile market is choppy."

The bars in `EURUSD_H1_sep03_event.csv` were pulled from the broker's own read-only feed on
2026-09-04 and spliced onto the stored history, which stops 2026-08-28. Sanity-checked for splice
artefacts (zero price jumps over 2%) before being trusted.

WHAT THE OLD RULE DID TO IT. `vix1_regime` required BOTH the last two highs AND the last two lows to
move by at least 0.50 x ATR before it would call the market a trend. At Thu 03 Sep 10:00 the lows
had fallen 2.68 x ATR and the highs only 0.26 x ATR — lower highs and lower lows, a downtrend by his
rule — so it fell through to CHOP, and `vix1_choch` refused the reversal that followed.

MEASURED THROUGH THE REAL `detect_bias`, both ways, on these exact bars:

    original vix1_regime.py   0 signals across 02-04 Sep
    direction-only            3 BUY signals on 03 Sep, via the change-of-character route

THE POINT OF THIS FILE is that the assertions run through the REAL `detect_bias` rather than
re-implementing the rule. A test that recomputes the verdict itself can pass while the strategy
refuses, which this codebase has paid for before.
"""
import datetime
import sys

import _harness  # noqa: F401
from _harness import Suite, load                                     # noqa: E402

from shared.candle_math import atr                                   # noqa: E402
from strategies import vix1_bias, vix1_regime                        # noqa: E402
from strategies.vix1_regime import TREND                             # noqa: E402
from strategies.vix1_swings import structure_turns                   # noqa: E402
from strategies.vix1_trend import trend_state                        # noqa: E402

s = Suite("HIS 03 SEP EUR/USD SETUP — a shallow downtrend is not chop")

bars = load("EURUSD_H1_sep03_event.csv", "H1")
if not bars:
    print("  SKIP — EURUSD_H1_sep03_event.csv not present on this machine")
    sys.exit(0)

_H1_SWING_N = 48


def at(when: str):
    """The index of the bar stamped `when` (UTC), so the assertions name an hour, not an offset."""
    t = int(datetime.datetime.strptime(when, "%Y-%m-%d %H:%M")
            .replace(tzinfo=datetime.timezone.utc).timestamp())
    return next(i for i, c in enumerate(bars) if c.time == t)


# ── THE HOUR HE DISPUTED ───────────────────────────────────────────────────
i = at("2026-09-03 10:00")
w = bars[max(0, i + 1 - 1500):i + 1]
turns = structure_turns(w, _H1_SWING_N)
a = atr(w, 14)
highs = [t for t in turns if t.is_high][-2:]
lows = [t for t in turns if not t.is_high][-2:]
dh = (highs[-1].price - highs[-2].price) / a
dl = (lows[-1].price - lows[-2].price) / a

# The shape first, so a later change to the DATA cannot make the verdict assertions pass vacuously.
s.check("the highs stepped DOWN", dh < 0, True)
s.check("the lows stepped DOWN too — lower highs and lower lows, his definition of a downtrend",
        dl < 0, True)
s.check("the highs moved less than the old 0.50x ATR bar (this is why it was refused)",
        abs(dh) < 0.50, True)
s.check("...while the lows moved far more than it", abs(dl) > 2.0, True)
s.check("the structural trend engine called it DOWN", trend_state(w, n=_H1_SWING_N,
        turns=turns).direction, -1)
s.check("and the regime engine now agrees it is a TREND",
        vix1_regime.classify(turns, a).kind, TREND)

# TEETH — the old rule, rebuilt here ONLY as a control, to show the fixture really does discriminate.
# Without this the test above could pass on bars that were never refused in the first place.
old_says_trend = (dh < -0.50 and dl < -0.50)
s.teeth("the OLD 0.50x ATR rule refused this exact market", old_says_trend is False)


# ── END TO END, THROUGH THE REAL detect_bias ───────────────────────────────
# These three BUYs came through the change-of-character SHORTCUT, which his instruction of 2026-09-14
# switched off for a turn up ("enable pullback to uptrend the same way we have a pullback after first
# trend run in the downtrend"). So the regime fix is proved with the shortcut ON — the thing this file
# guards is that a shallow downtrend no longer blocks that route — and the live default is asserted
# separately: with the shortcut OFF these bars trade nothing until the pullback has turned back up.
from strategies import vix1_choch                                    # noqa: E402

start = at("2026-09-02 00:00")


def fired_with(shortcut_on: bool):
    vix1_choch._EXEMPT_UP_TURNS = shortcut_on
    try:
        out = []
        for j in range(start, len(bars)):
            b = vix1_bias.detect_bias(bars[:j + 1], [], "EUR/USD")
            if b:
                out.append((datetime.datetime.utcfromtimestamp(bars[j].time), b.bullish))
        return out
    finally:
        vix1_choch._EXEMPT_UP_TURNS = False


fired = fired_with(True)
s.check("with the up-turn shortcut ON, the real detect_bias produces a bias on these bars",
        len(fired) > 0, True)
_buys = [(d, bull) for d, bull in fired if d.strftime("%Y-%m-%d") == "2026-09-03"]
s.check("...his three 03 Sep hours still carry a BUY — 11:00, 12:00 and 16:00 UTC",
        (len(_buys), all(bull for _, bull in _buys)), (3, True))

# HIS 2026-09-16 RULE ADDED TWO SELLS THE DAY BEFORE, and they are recorded rather than smoothed over:
# 02 Sep 00:00 and 06:00 UTC. They exist because a change of character whose pullback took the level
# back no longer holds its trend, so the downtrend that preceded his buys is read differently.
# Before that rule this window produced exactly the three buys and nothing else.
#
# ⚠ 2026-09-21, A ROUND TRIP WORTH RECORDING: for one day the void rule refused the 06:00 sell and
# this file said so. It refused it because that build called the TRIGGER CANDLE ITSELF a void — a
# 12.4-pip candle with nothing closed after it. A void is a BAND of price left by a move, so a
# candle can never be its own void, and both sells are back. This assertion is now the regression
# test for that: if 06:00 disappears again, the void module has gone back to measuring candles.
#
_sells_nochaos = [(d, bull) for d, bull in fired_with(True) if not bull]
s.check("...two SELLs on 02 Sep, which his 16 Sep rule adds",
        len(_sells_nochaos), 2)
s.check("...and 06:00 is one of them — a candle can never be its own void",
        sorted(d.strftime("%H:%M") for d, bull in _sells_nochaos), ["00:00", "06:00"])
_sells = [(d, bull) for d, bull in fired if not bull]
# 18 Nov 2026: the chaotic-move check (which refused both sells on 17 Nov) no longer decides any trade — his order.
s.check("...and both trade again since 18 Nov (the chaotic-move check decides nothing)", len(_sells), 2)
s.check("five hours in this window carry a bias — his three 03 Sep buys and the two 02 Sep sells", len(fired), 5)

# ⚠ WHAT THE DEFAULT DOES CHANGED ON 2026-09-29, and only for the 16:00 bar.
#
# It used to be that with the shortcut off NONE of his three BUYs traded. Two still do not. The
# 16:00 one does, and the cause is his instruction of that day: *"Pullback is just the opposite
# candle in our move so it can be detected without those complicated ineffective and inaccurate
# tools."* The re-proof rule used to ask a CONFIRMED SWING whether the market had pulled back, and
# the swing detector misses 93% of one-candle pullbacks (measured over six instruments on real
# broker H1, `tools/pullback_vs_swings.py`). Counting candles, the pullback behind that bar is
# plainly there.
#
# `test_tradeable.py` holds the same three bars and agrees: 11:00 and 12:00 silent, 16:00 trades.
# ⚠ AND ON 19 NOV 2026 HIS NEW RULE REPLACED THE NO-PULLBACK WAIT: the break candle must be a momentum candle on its
# own. 11:00 and 12:00 have no pullback behind them and their break candle qualifies, so all three buys trade by default.
# ⚠ 23 NOV 2026: THE FIRST CANDLE BY STANDARD + STOMACH RULE, else wait. The 19 Nov "break candle on its own" was
# replaced by his 23 Nov rule: "that first candle that caused CHOCH or breakout must qualify by standard not by
# memory or margin of error" + "the stomach rule must apply here". So the test now forces the first-candle rule.
fired_default = fired_with(False)
s.check("by DEFAULT all three 03 Sep BUYs trade (19 Nov rule, updated 23 Nov: first candle by standard)",
        [d.strftime("%H:%M") for d, bull in fired_default if bull], ["11:00", "12:00", "16:00"])
s.check("...plus the two 02 Sep sells and nothing else", len(fired_default), 5)
_n_buys = lambda f: sum(1 for _, bull in f if bull)
import strategies.vix1_breakout as _BO                          # noqa: E402
import strategies.vix1_open_rule as _OR                          # noqa: E402
_real_mc, _real_or = _BO.is_momentum_candle, _OR.verdict
_BO.is_momentum_candle = lambda *a, **k: False
_OR.verdict = lambda *a, **k: (False, "forced")
try:
    fired_forced = fired_with(False)
finally:
    _BO.is_momentum_candle, _OR.verdict = _real_mc, _real_or
s.teeth("the first-candle-by-standard rule decides all three BUYs — one change of character, no pullback since its break "
        "(forced not standard + stomach → none trade)", _n_buys(fired_default) == 3 and _n_buys(fired_forced) == 0)


# ── THE CONTROL: a market where the sides DISAGREE is still refused ────────
# His second chart was a genuinely choppy/ranging market, and this change must not have opened those.
# No dated chart of it exists, so the control is structural: find an hour in this same real series
# where the highs and lows move in OPPOSITE directions, and assert it is still not a trend.
found = None
for j in range(len(bars) - 1, 1600, -1):
    ww = bars[max(0, j + 1 - 1500):j + 1]
    tt = structure_turns(ww, _H1_SWING_N)
    hh = [t for t in tt if t.is_high][-2:]
    ll = [t for t in tt if not t.is_high][-2:]
    if len(hh) < 2 or len(ll) < 2:
        continue
    aa = atr(ww, 14)
    if aa <= 0:
        continue
    x, y = hh[-1].price - hh[-2].price, ll[-1].price - ll[-2].price
    if x != 0 and y != 0 and (x > 0) != (y > 0):
        found = (j, vix1_regime.classify(tt, aa))
        break

s.check("a real hour exists in this series where the highs and lows disagree", found is not None, True)
if found:
    s.check("...and it is STILL refused — the change did not open everything",
            found[1].tradeable, False)

s.done()
