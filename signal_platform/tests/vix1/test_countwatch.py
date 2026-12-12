"""VIX.1 — A CANDLE THAT IS TRADEABLE EXCEPT FOR THE COUNT IS REPORTED TO HIM.

HIS INSTRUCTION, 2026-10-04: *"for all the setups that require 2 to 3 momentum candles to run for
confirmation, i need notification for 1st and second candles if they are momentum candles and then
signal starts at 3rd candle going forward"* — to the **DM**, and only for *"a candle that qualifies
based on all qualifications including margin and memory and only fails candle count."*

WHAT THIS SUITE PROTECTS, in order of what would hurt most if it broke:

  1. THE ENTRY IS UNCHANGED. `ignore_count` defaults to False and no trading path passes True. A
     switch that relaxes a trading rule is exactly the kind that leaks into the live path later, so it
     is asserted here rather than trusted.
  2. The note fires ONLY when the count is the single thing refusing — never when something else is
     also in the way. Proven against the real 30 Sep GBP/USD bars, where the count was NOT the only
     refusal and the honest answer is silence.
  3. It is a DM, never the channel, and never claims the watch row the real signal needs.

⚠ WHAT THIS SUITE DOES **NOT** COVER, measured by sabotage on 2026-10-04 rather than assumed.
VIX.1 counts candles on TWO routes and the switch is wired into both. The positive case below is a
change-of-character setup, so breaking `vix1_choch.py`'s switch turns 7 checks red — that route is
covered. Breaking the TREND route's switch (`vix1_bias.py`, the `None if ignore_count else` in the
veto list) leaves this file **entirely green**, because nothing here reaches that route with the
count as its only refusal. So a break there would be silent: the notification would simply stop
firing for trend-route setups and nothing would say so. Closing it needs a real window where the
trend route is refused by the count alone, and finding one means searching history, which is his call
(`docs/OPEN.md` B33).
"""
import datetime as dt
import inspect

from _harness import Suite, load

from core.types import TF
from strategies import vix1_bias, vix1_choch, vix1_countwatch
from strategies.vix1 import Vix1Strategy
from strategies.vix1_bias import detect_bias
from strategies import vix1_preclose
from notifications import dispatcher
from config.settings import settings

s = Suite("VIX.1 — the count-wait notification")

# ── 1. THE ENTRY CANNOT BE CHANGED BY THIS ────────────────────────────────────────────────────────
print()
print("   the switch is off by default and no trading path turns it on:")
s.check("detect_bias defaults ignore_count to False",
        inspect.signature(vix1_bias.detect_bias).parameters["ignore_count"].default, False)
s.check("choch_entry has NO count to ignore any more (his 23 Nov rule: no count on a change of character)",
        "ignore_count" in inspect.signature(vix1_choch.choch_entry).parameters, False)

# THE ONLY PRODUCTION CALLER THAT MAY PASS True IS THE NOTIFICATION. Read off the source of every
# strategy module, because this is about who CALLS it, which no runtime check can see.
import os                                                             # noqa: E402
_STRAT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "strategies")
_callers = []
for fn in sorted(os.listdir(_STRAT)):
    if not fn.endswith(".py"):
        continue
    src = open(os.path.join(_STRAT, fn), encoding="utf-8").read()
    # Strip comments so the prose explaining the rule is not read as a call.
    code = "\n".join(l for l in src.splitlines() if not l.lstrip().startswith("#"))
    if "ignore_count=True" in code:
        _callers.append(fn)
s.check("exactly one strategy module passes ignore_count=True", _callers, ["vix1_countwatch.py"])
s.teeth("a second caller would be caught", _callers == ["vix1_countwatch.py"])

# ── 2. THE REAL 30 SEP CASE — the count was NOT the only refusal, so it must stay silent ──────────
print()
print("   the 30 Sep GBP/USD move, on real broker bars:")
from core.types import Candle                                         # noqa: E402

# The hours either side of the break, real Pepperstone H1 (prices are pipettes / 100000).
_RAW = [(1790712000,132286,132340,132247,132307),(1790715600,132233,132280,132227,132239),
        (1790719200,132277,132322,132260,132262),(1790722800,132262,132304,132252,132294),
        (1790726400,132294,132310,132244,132290),(1790730000,132286,132323,132245,132278),
        (1790733600,132278,132348,132255,132336),(1790737200,132336,132346,132254,132258),
        (1790740800,132259,132281,132226,132266),(1790744400,132267,132478,132264,132457),
        (1790748000,132456,132613,132440,132546),(1790751600,132545,132784,132527,132642)]
_BARS = [Candle(time=t, open=o/1e5, high=h/1e5, low=l/1e5, close=c/1e5, volume=1, timeframe="H1")
         for t, o, h, l, c in _RAW]

# THE 19-PIP BREAK CANDLE. It passes every momentum qualification — but its break came out of a CHOP
# market, which is his own rule refusing it (*"if the break is ... arising from a choppy or a ranging
# market we don't trade"*). So the count is NOT the only thing in the way and there is nothing to say.
# ⚠ THIS CASE IS WHY THE SUITE EXISTS. The plan asserted this candle MUST notify; it must not, and a
# build that notified here would be reporting a candle his own rules refuse for a second reason.
_i = [k for k, c in enumerate(_BARS) if c.time == 1790744400][0]
s.check("the 19-pip break candle is NOT reported — chop refuses it too, not just the count",
        vix1_countwatch.check(_BARS[:_i + 1], [], "GBP/USD"), None)
for _t, _lbl in ((1790748000, "the 9.0p candle after it"), (1790751600, "the 9.7p candle after that")):
    _j = [k for k, c in enumerate(_BARS) if c.time == _t][0]
    s.check(f"{_lbl} is not reported — not a momentum candle",
            vix1_countwatch.check(_BARS[:_j + 1], [], "GBP/USD"), None)

# ── 2b. IT ACTUALLY FIRES — HIS OWN 28 JUL EUR/USD CHART, REAL BARS, PRODUCTION DEFAULTS ─────────
# ⚠ THIS IS THE MOST IMPORTANT SECTION IN THE FILE, and it was missing from the first build. Every
# other check here asserts SILENCE, and a suite that only proves silence would stay green if the
# notification were broken shut — he would hear nothing and have no way to know why.
#
# THE CASES. Until 19 Nov 2026 this was his 28 Jul EUR/USD break (17:00 / 18:00 UTC+3), held as candle 1 and 2 of
# the 3-candle no-pullback wait. HIS 19 NOV RULE replaced that wait — the break candle must be a momentum candle on its
# own, and his 17:00 candle is — so 28 Jul now TRADES and is a SILENCE case here. The firing case is now a candle held
# by the PULLBACK count, the only count left: a real EUR/USD hour, 18 Jun 2026 08:00 (UTC+3).
print()
print("   his 28 Jul EUR/USD break now trades; the note fires on a real pullback-count wait:")
_eur = load("EURUSD_H1_to16Aug.csv", "H1")
if not _eur:
    print("   (EURUSD_H1_to16Aug.csv absent — the positive cases cannot run)")
    s.check("the file the positive cases need is present", False, True)
else:
    _H1N = Vix1Strategy.candle_counts[TF.H1]

    def _at(hour):
        """Index of the 28 Jul 2026 bar at this CHART hour (UTC+3, his screen)."""
        want = (dt.datetime(2026, 7, 28, hour) - dt.timedelta(hours=3)) \
            .replace(tzinfo=dt.timezone.utc).timestamp()
        return next((i for i, c in enumerate(_eur) if c.time == want), -1)

    def _win(hour):
        i = _at(hour)
        return _eur[max(0, i - _H1N):i + 1] if i > 0 else []

    s.check("his 28 Jul 17:00 candle is in the data", _at(17) > 0, True)

    # HIS 19 NOV RULE REPLACED THE 3-CANDLE WAIT: with no pullback, the BREAK candle must be a momentum candle on
    # its own. His 28 Jul 17:00 break candle (13.6 pips, grade A) is, so the entry now TRADES it — and a candle that
    # trades is not "held only by the count", so the note is correctly silent.
    _w17 = _win(17)
    s.check("his 28 Jul 17:00 break candle now TRADES (19 Nov rule) — no count to wait on",
            detect_bias(_w17, [], "EUR/USD") is not None, True)
    s.check("...so there is no count-wait note for it (it is a trade, not a wait)",
            vix1_countwatch.check(_w17, [], "EUR/USD"), None)
    s.check("16:00 is silent — 6.4 pips does not qualify as a momentum candle",
            vix1_countwatch.check(_win(16), [], "EUR/USD"), None)

    # THE NOTE STILL FIRES — on the TREND route's pullback count, the only count left (his 23 Nov rule took the count
    # off the change of character). A real EUR/USD hour found by searching the same file for "the entry says no, and
    # the same entry with only the count muted says yes": 29 Aug 2025 17:00 (UTC+3), a trend BUY. This is the
    # assertion that catches a note broken SHUT — every other check here proves silence.
    def _ix(y, m, d, h):
        t = (dt.datetime(y, m, d, h) - dt.timedelta(hours=3)).replace(tzinfo=dt.timezone.utc).timestamp()
        return next((i for i, c in enumerate(_eur) if c.time == t), -1)
    _ij = _ix(2025, 8, 29, 17)
    s.check("29 Aug 2025 17:00 (UTC+3) is in the data", _ij > 0, True)
    if _ij > 0:
        _wj = _eur[max(0, _ij - _H1N):_ij + 1]
        s.check("the real entry refuses 29 Aug 17:00", detect_bias(_wj, [], "EUR/USD"), None)
        _sh = detect_bias(_wj, [], "EUR/USD", ignore_count=True)
        s.check("...and with ONLY the count muted it would trade — a TREND BUY (held by the pullback count alone)",
                (_sh is not None, _sh and _sh.origin, _sh and _sh.bullish), (True, "trend", True))
        _nj = vix1_countwatch.check(_wj, [], "EUR/USD")
        s.check("THE NOTE FIRES on a candle held only by the pullback count", _nj is not None, True)
        s.teeth("the note fires on a real count-held candle (and not on the 28 Jul candle that now trades)",
                _nj is not None and vix1_countwatch.check(_w17, [], "EUR/USD") is None)
    # 18 Jun 2026 08:00 (UTC+3) — the candle this used to be pinned on — was a CHANGE-OF-CHARACTER trade held by the
    # count. Since 23 Nov that route has no count, and the liquidity void rule applies there too (his words: "The
    # liquidity void rule applies everywhere"): price was 25% back into an 82-pip void, so it is refused for that.
    _ik = _ix(2026, 6, 18, 8)
    if _ik > 0:
        _wk = _eur[max(0, _ik - _H1N):_ik + 1]
        s.check("18 Jun 08:00 is refused even with the count muted — by the void rule, now asked on that route",
                detect_bias(_wk, [], "EUR/USD", ignore_count=True), None)

# ── 3. THE CHEAP GUARD RUNS FIRST ─────────────────────────────────────────────────────────────────
# A candle that is not a momentum candle must cost nothing: `check` returns before the shadow call.
print()
print("   it stays silent, and cheap, when there is nothing to report:")
s.check("a window too short to judge says nothing", vix1_countwatch.check(_BARS[:1], [], "GBP/USD"), None)
s.check("an empty window says nothing", vix1_countwatch.check([], [], "GBP/USD"), None)

_calls = {"n": 0}
_real = vix1_bias.detect_bias
vix1_bias.detect_bias = lambda *a, **k: (_calls.__setitem__("n", _calls["n"] + 1), _real(*a, **k))[1]
vix1_countwatch.check(_BARS[:_i], [], "GBP/USD")      # the 0.7-pip candle — not momentum
vix1_bias.detect_bias = _real
s.check("a non-momentum candle never reaches the shadow call (the scanner is on 2 CPUs)",
        _calls["n"], 0)

# ── 4. THE CARD IS A DM AND IS NOT A SIGNAL ──────────────────────────────────────────────────────
print()
print("   the card routes to the DM and cannot be mistaken for a trade:")
_note = vix1_countwatch.note("GBP/USD", True, _BARS[_i], vix1_countwatch._WAITING, 0.0001, "VIX.1")
s.check("the `_watch` suffix routes it to the DM, not the channel",
        _note.strategy_id.endswith("_watch"), True)
# ...AND THE NAME UNDER THAT SUFFIX MUST BE ONE THE SETTINGS KNOW. The dispatcher strips `_watch` and
# looks the rest up in `dm_only_exempt`, `channel_all` and `min_confidence_overrides`, all of which
# name `vix1`. This card first shipped as `vix1_count_watch`, which is looked up as `vix1_count` — a
# name none of them knows — so it would have silently stopped following VIX.1 at the next settings
# change. Asserted against the REAL settings, not a copy of them.
_base = _note.strategy_id[:-len("_watch")]
s.check("the name the settings actually see is `vix1`", _base, "vix1")
s.check("...and it is the same id the other VIX.1 DM cards use",
        _note.strategy_id, vix1_preclose.preclose_signal(
            "GBP/USD", True, _BARS[_i], 60, 0.0001, "VIX.1").strategy_id)
s.check("...which `dm_only_exempt` recognises", _base in {
    x.strip() for x in settings.dm_only_exempt.split(",") if x.strip()}, True)
s.check("...and `channel_all` does NOT, so it can never reach the public channel",
        dispatcher._channel_all(_note.strategy_id), False)
s.check("...and it does not ask to go to the channel either", bool(_note.to_channel), False)
s.check("it is an alert, not a signal", _note.alert_only, True)
s.check("it never claims the watch row the real signal needs", _note.persist_watch, False)
s.check("no entry price is attached", getattr(_note, "entry_price", None) in (None, 0, 0.0), True)
s.check("it says the signal still comes at the 3rd candle",
        any("3rd candle" in r for r in _note.technical_reasons), True)
s.check("...and that it is not a trade",
        any("has not taken this trade" in r for r in _note.technical_reasons), True)

# ONE NOTE PER CANDLE, PER DIRECTION.
print()
print("   one note per candle:")
_k1 = vix1_countwatch.dedup_key("GBP/USD", True, _BARS[_i])
s.check("the same candle gives the same key", _k1, vix1_countwatch.dedup_key("GBP/USD", True, _BARS[_i]))
s.check("the other direction is a different note",
        _k1 != vix1_countwatch.dedup_key("GBP/USD", False, _BARS[_i]), True)
s.check("the next candle is a different note",
        _k1 != vix1_countwatch.dedup_key("GBP/USD", True, _BARS[_i + 1]), True)
s.check("another symbol is a different note",
        _k1 != vix1_countwatch.dedup_key("EUR/USD", True, _BARS[_i]), True)

s.done()
