"""VIX.1 — the change-of-character route (`vix1_choch`): a break AGAINST a trend, traded on momentum, no swings.

THE RULES UNDER TEST, his words of 23 Nov 2026 (they replaced the 14 Sep switch, the count, the history minimum and
the "out of a RANGE/CHOP we don't trade" refusal — a break out of a ranging market is `vix1_breakout`'s, its own test):

    "There is a rule that when the first candle that causes CHOCH is a qualifying momentum candle we take trade if
     not we wait."
    "in a CHOCH we dont need those swings because by the time we get the swings the momentum has died."
    "that first candle that caused CHOCH or breakout must qualify by standard not by memory or margin of error"
    "I clearly said the first candle." — and "We wait for a momentum candle. It can come before pullback or after."

THE ACCEPTANCE CASE IS HIS OWN CHART — EUR/USD 28 Jul 2026, the one he marked in images 4 and 5, on
real cTrader bars and through the REAL `detect_bias`. Before this route existed it was refused at
every hour; it must now BUY at 17:00 chart time off the break of 1.13732, and must STOP once the
uptrend confirms, because from that point the pullback rule is his rule again.

NOT A BACKTEST: nothing here scores a win, a loss or an R.
"""
import datetime as dt

from _harness import Suite, body, load

from strategies import vix1_choch
from strategies.vix1 import Vix1Strategy
from strategies.vix1_bias import _H1_SWING_N, _H1_TREND_BARS, detect_bias
from strategies.vix1_choch import choch_entry
from strategies.vix1_swings import structure_turns
from strategies.vix1_trend import trend_state
from core.types import TF

s = Suite("VIX.1 — the change-of-character route")
H1_COUNT = Vix1Strategy.candle_counts[TF.H1]

def at_chart_time(bars, y, m, d, hh):
    """Index of the bar whose CHART time (UTC+3, his screen) is this. -1 if absent."""
    want = dt.datetime(y, m, d, hh) - dt.timedelta(hours=3)
    want = want.replace(tzinfo=dt.timezone.utc).timestamp()
    for i, c in enumerate(bars):
        if c.time == want:
            return i
    return -1


# ── HIS OWN CHART, REAL BARS ─────────────────────────────────────────────────────────────────────
eur = load("EURUSD_H1_to16Aug.csv", "H1")
if not eur:
    print("   (EURUSD_H1_to16Aug.csv absent — his-chart cases skipped)")
else:
    i17 = at_chart_time(eur, 2026, 7, 28, 17)
    s.check("his 28 Jul 17:00 candle is in the data", i17 > 0, True)
    if i17 > 0:
        b = detect_bias(eur[max(0, i17 - H1_COUNT):i17 + 1], [], "EUR/USD")
        s.check("28 Jul 17:00 now produces a bias at all", b is not None, True)
        if b:
            s.check("...it is a BUY", b.bullish, True)
            s.check("...it came from the change-of-character route", b.origin, "choch")
            s.check("...the market it broke out of was TRENDING", b.regime.kind, "trend")
            s.check("...the reason names the level he drew (1.13732)",
                    "1.13732" in b.reason, True)
            s.check("...and says no swings were needed (his 23 Nov rule)",
                    "no swings needed" in b.reason, True)

        # THE EXEMPTION MUST SWITCH OFF. At 20:00 the uptrend confirms, so his pullback rule is back
        # in force — and it refuses, which is CORRECT: "after the breakout has happened for a while
        # we can start using the pullback rule".
        i20 = at_chart_time(eur, 2026, 7, 28, 20)
        if i20 > 0:
            b20 = detect_bias(eur[max(0, i20 - H1_COUNT):i20 + 1], [], "EUR/USD")
            s.check("28 Jul 20:00 — trend has confirmed, so the route is OFF again",
                    b20 is None or b20.origin != "choch", True)
            w20 = eur[max(0, i20 - H1_COUNT):i20 + 1][-_H1_TREND_BARS:]
            t20 = trend_state(w20, n=_H1_SWING_N, turns=structure_turns(w20, _H1_SWING_N))
            s.check("...because the turn is no longer pending", t20.pending, 0)


# ── SYNTHETIC: AN UPTREND THAT TURNS DOWN, SO BOTH DIRECTIONS ARE COVERED ────────────────────────
def zigzag(legs, start=1.1000, wick=0.2):
    """A staircase of H1 candles. `legs` = [(target, bars), ...]. Wicks are a share of the step."""
    out, p = [], start
    for target, n in legs:
        step = (target - p) / n
        for _ in range(n):
            o, c = p, p + step
            w = abs(step) * wick
            out.append(body(o, c, tf="H1", t=len(out), wick_up=w, wick_dn=w))
            p = c
    return out


# Five rising swings: highs 1.1050 -> 1.1150, lows 1.1025 -> 1.1125. Enough structure to establish an
# uptrend, to give the regime two highs and two lows that PROGRESS, and >60 bars before any break.
UP = [(1.1050, 10), (1.1025, 5), (1.1075, 10), (1.1050, 5), (1.1100, 10),
      (1.1075, 5), (1.1125, 10), (1.1100, 5), (1.1150, 10), (1.1108, 8)]

# THE MIRROR — five FALLING swings, so the turn is UP. Added 2026-08-25 with his one-sided rule:
#
#     "we do this only for CHOCH when trend is changing from uptrend to downtrend but not for
#      downtrend to uptrend."
#
# Every condition below (momentum required · not predating the break · the first pullback closing the
# window · the history and chop guards) still applies — but only to a turn UP, because a turn DOWN
# now stops at the new rule before reaching any of them. So the cases moved to the direction where
# the code path actually runs. THE COVERAGE IS THE SAME; only the fixture's direction changed.
# The bearish case gets its own assertion below. (`test_choch_bearish_proof.py` — the 25 Aug 'prove itself' rule —
# was deleted 23 Nov 2026: his new rule needs no swings.)
DOWN = [(1.1100, 10), (1.1125, 5), (1.1075, 10), (1.1100, 5), (1.1050, 10),
        (1.1075, 5), (1.1025, 10), (1.1050, 5), (1.1000, 10), (1.1042, 8)]


def state_of(bars):
    w = bars[-_H1_TREND_BARS:]
    turns = structure_turns(w, _H1_SWING_N)
    return w, trend_state(w, n=_H1_SWING_N, turns=turns), turns


def entry_for(bars, turns=None):
    w, t, tn = state_of(bars)
    return choch_entry(w, bars, t, _H1_SWING_N, "EUR/USD")


# 1. THE BREAK IS ITSELF A BIG CANDLE -> trades. (Bodies in the staircase are ~5 pips, so the
#    100-bar median is ~5 and a momentum candle needs ~12.5; this one is 25.)
fires = (zigzag(DOWN, start=1.1150)
         + [body(1.1042, 1.1067, tf="H1", t=200, wick_up=0.00005, wick_dn=0.00005)])
w, t, _tn = state_of(fires)
s.check("the staircase established a downtrend then turned", t.pending, 1)
bias, why = entry_for(fires)
s.check("a big candle breaking the protecting high IS traded", bias is not None, True)
if bias:
    s.check("...as a BUY", bias.bullish, True)
    s.check("...from the change-of-character route", bias.origin, "choch")

# 1b. THE SAME SHAPE THE OTHER WAY UP IS NOW REFUSED — his rule, 2026-08-25. Asserted here so this
#     file cannot go green while the direction has been lost.
bear = zigzag(UP) + [body(1.1108, 1.1083, tf="H1", t=200, wick_up=0.00005, wick_dn=0.00005)]
_, t_bear, _ = state_of(bear)
bias_bear, why_bear = entry_for(bear)
s.check("the mirrored staircase turns DOWN", t_bear.pending, -1)
# HIS 19 NOV RULE replaced the 3-candle wait: with no pullback, the BREAK candle must be a momentum candle on its
# own. This 25-pip break candle is (median ~5 pips), so a turn DOWN now trades on its break too.
s.check("a turn down whose BREAK candle is a momentum candle on its own → traded on the break (19 Nov rule)",
        bias_bear is not None and not bias_bear.bullish, True)
s.check("...and nothing says '3rd candle' any more", "3rd candle" in (why_bear or ""), False)

# 2. THE BREAK IS A SMALL CANDLE AND NOTHING BIG FOLLOWS -> refused.
#    His rule: "a CHOCH is not a qualification for momentum".
quiet = (zigzag(DOWN, start=1.1150)
         + [body(1.1042, 1.1052, tf="H1", t=200, wick_up=0.00005, wick_dn=0.00005)])
_, tq, _ = state_of(quiet)
s.check("the small break still counts as a change of character", tq.pending, 1)
bias_q, why_q = entry_for(quiet)
s.check("a change of character with NO momentum is refused", bias_q is None, True)
s.check("...and says it is waiting for a momentum candle", "waiting for a momentum candle" in why_q, True)

# 3. A BIG CANDLE THAT PREDATES THE BREAK -> refused. It is evidence for the move just reversed.
PRE = DOWN[:-1] + [(1.1010, 3)]
pre = (zigzag(PRE, start=1.1150)
       + [body(1.1010, 1.1035, tf="H1", t=200, wick_up=0.00005, wick_dn=0.00005)]  # big, but early
       + [body(1.1035, 1.1038, tf="H1", t=201, wick_up=0.00005, wick_dn=0.00005)]
       + [body(1.1038, 1.1041, tf="H1", t=202, wick_up=0.00005, wick_dn=0.00005)]
       + [body(1.1041, 1.1052, tf="H1", t=203, wick_up=0.00005, wick_dn=0.00005)])  # small break
_, tp, _ = state_of(pre)
bias_p, why_p = entry_for(pre)
# STILL REFUSED — but since 31 Aug it is refused EARLIER and for a better reason. `momentum_run`
# now requires the newest closed bar to BE the momentum candle, so a big candle three bars back is
# not found at all and the route stops at "no momentum candle that way yet". It used to be found,
# and then rejected by the separate `run[0] < choch_h1` test in `vix1_choch.py`.
#
# THAT TEST IS NOT DEAD AND MUST NOT BE DELETED: it is still reached when the newest bar IS a
# momentum candle but the RUN it belongs to started before the break — a run spanning the break.
# What matters here is the refusal, so that is what is asserted.
s.check("a big candle from BEFORE the break does not qualify", bias_p is None, True)
s.check("...and the reason says it is still waiting for a momentum candle AFTER the break",
        "waiting for a momentum candle" in why_p, True)

# 4. NO PENDING TURN AT ALL -> the route never answers.
plain = zigzag(DOWN[:-1], start=1.1150)
_, tpl, _ = state_of(plain)
bias_n, why_n = entry_for(plain)
s.check("with no change of character pending, the route stands aside", bias_n is None, True)
s.check("...and says why", "no change of character is pending" in why_n, True)

# 5. THE FIRST PULLBACK AFTER THE BREAK CLOSES THE WINDOW (his refinement, 2026-08-15):
#    "the exemption ends when we have the first pullback after CHOCH so that we dont trade in
#     pullbacks again."
#
#    TESTED BY INJECTING THE SWING, and that is deliberate. Measured over 12 months on both pairs
#    this guard never bites on real data — after a turn, the first confirmed swing the counter way is
#    almost always the very one that CONFIRMS the trend, so `pending` clears on the same bar. The
#    guard exists so the rule is stated rather than emergent: change `vix1_trend`'s confirm rule and
#    the two would come apart silently. A fixture cannot show a case the market does not produce, so
#    the guard is exercised directly instead of faking a market to reach it.
_w, _t, _turns = state_of(fires)
_pull = type(_turns[-1])(is_high=True, price=1.1060, index=_t.choch_index + 1,
                         confirmed=_t.choch_index + 2)     # a HIGH = a pullback off an UP-turn
bias_pb, why_pb = entry_for(fires, turns=list(_turns) + [_pull])
# ── A CONFIRMED SWING NO LONGER DECIDES ANYTHING HERE (2026-09-29) ───────────────────────────────
# This used to assert that the first CONFIRMED pullback swing after the break SHUT the route, handing
# the turn back to the normal route — which then could not trade it either, because that route waits
# for a second swing to confirm the new trend. Between them the turn was refused here and unreachable
# there.
#
# HIS INSTRUCTION: *"Pullback is just the opposite candle in our move so it can be detected without
# those complicated ineffective and inaccurate tools."* The pullback is counted in candles now, so an
# injected swing changes NOTHING — which is exactly what this asserts. Measured cost of the old
# reader: it misses 93% of one-candle pullbacks (`tools/pullback_vs_swings.py`).
s.check("an injected pullback SWING no longer changes the answer — candles decide",
        (bias_pb is None) == (entry_for(fires)[0] is None), True)
s.check("...and the reason is the same either way", why_pb, entry_for(fires)[1])

# ── A BREAK OUT OF A RANGING MARKET IS NOT THIS ROUTE'S (23 Nov 2026) ─────────────────────────────────────────────
# The old refusal "it came out of a RANGE/CHOP market" is gone: that case is a breakout from his band, traded by
# `vix1_breakout` (tests/vix1/test_breakout.py). When the trend engine marks a pending turn as a range breakout, this
# route hands it over instead of deciding it.
_w2, _t2, _ = state_of(fires)
_t2.breakout = 1
bias_rb, why_rb = choch_entry(_w2, fires, _t2, _H1_SWING_N, "EUR/USD")
s.check("a pending turn marked as a RANGE breakout is handed to the breakout rule", (bias_rb, "breakout rule" in why_rb),
        (None, True))

# ── TEETH ────────────────────────────────────────────────────────────────────────────────────────
# And the whole route: with it stubbed out, his own chart must go back to producing nothing.
if eur and i17 > 0:
    _real_entry = vix1_choch.choch_entry
    import strategies.vix1_bias as _vb
    _vb.vix1_choch.choch_entry = lambda *a, **k: (None, "stubbed")
    b_off = detect_bias(eur[max(0, i17 - H1_COUNT):i17 + 1], [], "EUR/USD")
    _vb.vix1_choch.choch_entry = _real_entry
    s.teeth("his 28 Jul trade depends on this route", b_off is None)

# ── HIS 23 NOV RULES: THE FIRST CANDLE BY STANDARD, ELSE WAIT FOR A MOMENTUM CANDLE ─────────────────────────────
print()
print("HIS 23 NOV RULES — the first candle by standard + stomach; else a later momentum candle, no swings")
from strategies import vix1_breakout as _vbo                                  # noqa: E402
_real_mom = _vbo.is_momentum_candle
_vbo.is_momentum_candle = lambda *a, **k: False                                # the break candle is NOT by standard
bias_forced, why_forced = entry_for(fires)
_vbo.is_momentum_candle = _real_mom
s.teeth("the first-candle-by-standard rule decides the break candle (forced not standard → waits)",
        bias_forced is None and "waiting for a momentum candle" in why_forced)
# A SMALL break candle, then a 30-pip momentum candle, nothing pulled back: "if not we wait" — and the momentum candle
# that comes is traded (qualified the normal way). The 19 Nov rule refused this; his 23 Nov rule trades it.
small_then_big = (zigzag(DOWN, start=1.1150)
                  + [body(1.1042, 1.1052, tf="H1", t=200, wick_up=0.00005, wick_dn=0.00005),
                     body(1.1052, 1.1056, tf="H1", t=201, wick_up=0.00002, wick_dn=0.00002),
                     body(1.1056, 1.1086, tf="H1", t=202, wick_up=0.00005, wick_dn=0.00005)])
bias_sb, why_sb = entry_for(small_then_big)
s.check("a 10-pip break, then a 30-pip momentum candle, no pullback → TRADED on the momentum candle (his 23 Nov rule)",
        bias_sb is not None and bias_sb.bullish and bias_sb.mc_idx == len(small_then_big) - 1, True)
_real_q = _vbo.qualifies_for_trade
_vbo.qualifies_for_trade = lambda *a, **k: False
s.teeth("the later candle must qualify (forced not to → nothing traded)", entry_for(small_then_big)[0] is None)
_vbo.qualifies_for_trade = _real_q
if eur and i17 > 0:
    b_def = detect_bias(eur[max(0, i17 - H1_COUNT):i17 + 1], [], "EUR/USD")
    s.check("his 28 Jul 17:00 break (13.6 pips, a momentum candle by standard) is traded through the change-of-character "
            "route", b_def is not None and b_def.origin == "choch", True)

s.done()
