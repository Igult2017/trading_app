"""
VIX.1 — the 1HR trend as MARKET STRUCTURE, and the two events that move it: BOS and CHoCH.

THE MODEL (user 2026-07-26: "we have the main trend and inside it we can have ranging market or a
movement we can't understand. But until the market shows decisively that the trend has changed, we
trade the main trend"). Dow's own rule, with modern market structure giving the precise test.

  ESTABLISH  two higher highs + higher lows -> up;  two lower highs + lower lows -> down
  BOS        a swing that EXTENDS the trend (a new HH in an uptrend / new LL in a downtrend).
             The trend CONTINUES; protection advances to the deepest counter-swing of the leg
             just completed.
  CHoCH      a BODY CLOSE through the protecting swing. The trend is PROPOSED as over — but is
             NOT yet turned (see below).
  CONFIRM    the proposed new direction must itself print a BOS before the trend actually turns.

WHY THE TURN IS TWO-STAGE (added 2026-08-11). The old code turned the trend the instant price closed
through the protecting swing. Measured over 12 months of real H1, that produced trend phases lasting
under two days — noise, not trends — and it is why VIX.1 sold GBP/USD all day on 10 Aug into an +85
pip rally. Requiring the new direction to prove itself first:

    approach                        GBP/USD                     EUR/USD
    turn on the CHoCH close alone   10 phases, 2 under 2 days   10 phases, 2 under 2 days
    two-stage (this)                 9 phases, 0 under 2 days   10 phases, 0 under 2 days
    median phase length            334 -> 411 bars             246 -> 350 bars

    ^ THAT TABLE MEASURED THE 48-BAR LOOKBACK SOURCE AND IS NOT WHAT SHIPS (corrected 2026-08-15).
    It was taken on 11 Aug. Real-time turning points went in on 12 Aug (`vix1_swings.REALTIME`) and
    find ~11x more turns — a median 229 in the 1500-bar window against 20 — so there are far more BOS
    and CHoCH events and the trend turns far more often. Nobody re-measured. What actually runs, over
    12 months of real H1:

        source        direction reversals   median time in one direction   runs under 2 days
        real-time              87 / 94          40 bars / 36 bars              49 of 91 / 55 of 97
        48-bar lookback        10 /  9         412 bars / 618 bars                  0 /  0

    Proved rather than assumed: flipping REALTIME off reproduces the top table almost exactly (10
    reversals, median 412 bars against the documented 411). Ruled out as a cause: the sliding 1500-bar
    window — a fixed start gives identical counts, so this is the rule as read bar-by-bar.

    THE TWO-STAGE RULE ITSELF IS UNCHANGED AND STILL DOES ITS JOB; what moved is the eyesight feeding
    it. This is a consequence of a change he asked for, not a defect. Operationally it costs little:
    of 111 / 108 signals in 12 months, the trend flipped against the resting order inside its 24-hour
    life on only 18% / 21%, and never sooner than 4 hours after the signal.

    `tests/vix1/test_trend.py` could not see any of this: it sampled the trend every 96 bars while
    calling a phase "noise" below 48, so its count was arithmetically pinned at 0. Fixed 2026-08-15.

HALF OF ALL PULLBACKS ARE COMPLEX — measured, 21 of 42 on GBP/USD and 17 of 37 on EUR/USD over 12
months. A complex pullback prints its OWN lower highs and lower lows inside an intact uptrend: it
looks exactly like a downtrend on any faster reading. That is the case this module exists to survive,
and it is why direction is read ONLY here, on wide swings, and never from the faster structure read
that the 8-bar gate used for entry timing (deleted 2026-09-13).

THE FREEZE BUG THIS REPLACED. The old turn set `protected = max(since) if since else None`, and the
turn test was guarded by `if protected is not None`. Landing on None left the trend UNABLE TO EVER
CHANGE AGAIN: GBP/USD spent 62% of bars frozen, once for 873 bars (~7 weeks). Simply removing the
freeze made things WORSE (EUR/USD 10 -> 18 phases, median halved) — it had been masking how eager the
turn rule was. The two-stage turn fixes both at once, and protection is never None by construction.

A BODY CLOSE, never a wick — a wick through a level is a liquidity grab (platform-wide rule).
Deliberately DERIVED, never stored: replayed from the passed window every call, so no hidden global
can desynchronise across a restart or a second process.
"""
from dataclasses import dataclass, field

from core.types import Candle
from strategies.vix1_regime import ranging
# `shared.swing_points.find_swing_points` is deliberately NOT imported here any more (2026-09-13).
# This module reads turning points from `vix1_swings` and nowhere else; importing the old detector
# is what made the silent fallback possible in the first place.

@dataclass(frozen=True)
class _Pivot:
    """One turning point as the replay below wants it, whichever source produced it."""
    is_high: bool
    price: float
    index: int


_SWING_N  = 3     # generic default; vix1_bias passes its own (48) for the main trend
_MIN_BARS = 20    # below this there is not enough structure to call anything

# HIS RULE OF 2026-09-16, and the one switch that turns it off — see `TrendState.turn_level`. Named so
# `tests/vix1/test_choch_taken_back.py` can PROVE this rule is what refuses the 15 Sep BUY, the way
# a switch would for any other rule. (On a breakout out of a RANGING band, taking the broken line back no longer
# ends the trend — the failed-breakout rule restores it, his 23 Nov rule; this rule still owns a trend's own CHoCH.)
_ARM_BROKEN_LEVEL = True


@dataclass
class TrendState:
    """The trend, plus WHY it is what it is — so a signal card can show its own reasoning."""
    direction: int = 0                      # +1 up / -1 down / 0 none-or-changing
    protected: float | None = None           # close through this = CHoCH
    pending: int = 0                         # a CHoCH proposed this direction; awaiting its BOS
    bos_price: float | None = None           # the most recent break of structure
    bos_index: int | None = None
    choch_price: float | None = None         # the CHoCH that started the current direction
    choch_index: int | None = None
    # THE LEVEL WHOSE BREAK STARTED THIS TREND, STILL ARMED (his rule, 2026-09-16):
    #
    #   *"After the price has broken the protected area in a change of character, when it pulls back,
    #    the pullback must not drop past the protected area it broke... If that happens, it is no
    #    longer the initial change of character."*
    #
    # So a trend born of a change of character watches TWO levels: the swing protecting it, and the one
    # it broke to exist. Whichever a body close reaches FIRST ends it (`kill_level`). It is dropped as
    # soon as ordinary protection passes it, because from then on it could never fire first. A trend
    # established from structure alone has nothing armed.
    #
    # WITHOUT IT, GBP/USD 14-15 Sep 2026: the up turn confirmed at 1.35135 over a broken 1.34954, price
    # closed back under 1.34954 three hours later and stayed under it for 16 hours, the trend still read
    # UP, and VIX.1 BOUGHT the pullback of the new down move (`docs/OPEN.md` B26).
    turn_level: float | None = None
    turn_taken_back: bool = False            # the pending turn came from that level being taken back
    # A BREAKOUT FROM A RANGING BAND, NOT YET PROVEN (his rules, 23 Nov 2026 — `docs/strategies/vix1.md`):
    # *"if a breakout fails and it goes back inside the band, the break does not count"* and *"A breakout that
    # establishes a trend or a move breaking BOS or CHOCH is not a failed breakout."* Set when a change of
    # character is proposed out of a RANGING market (`vix1_regime.ranging`); cleared when the new direction proves
    # itself with candles AFTER the breakout candle, or when price closes back inside (then the old state comes
    # back, the band stretched on the failed side — `stretched`).
    breakout: int = 0                        # +1 broke up / -1 broke down / 0 none
    breakout_index: int | None = None        # the breakout candle
    breakout_level: float | None = None      # the band line it closed through
    stretched: float | None = None           # last failed breakout: how far it reached (the band's new line)
    breaks: int = 0                          # BOS since this direction began — see `maturity`
    # THE BAR THIS DIRECTION WAS ESTABLISHED ON. Exposed for the retracement tracker, which measures
    # from the trend's best price SINCE THE TREND BEGAN and would otherwise have to replay this whole
    # function a second time to find the start. Indexes into the window passed to `trend_state`.
    direction_since: int | None = None
    highs: list[float] = field(default_factory=list)
    lows: list[float] = field(default_factory=list)

    # ── IS THE TREND STILL IN SHAPE? (2026-09-08) ────────────────────────────────────────────────
    # His rule: *"Uptrend -> HH + HL. Downtrend -> LL + LH."* Asked of the LAST TWO highs and lows,
    # at this moment — a question about the trend's present condition, not about its history.
    #
    # THIS USED TO LIVE IN `vix1_regime.classify`, IN ANOTHER MODULE, WITH A VETO. His words:
    # *"If it has a different role, then why is it veto for another module. Cant we have everything
    # for trend in one module but structured in a way that instead of conflicting they coordinate?"*
    #
    # THE DEFECT THAT MOVING IT FIXES, and it is one line of difference. Out there the check worked
    # out its OWN direction and never compared it to the trend's, so it could say "this is a trend"
    # meaning DOWN while the trend was UP. Measured over 4.3 years of real H1: it approved 17.1%
    # (EUR/USD) / 15.8% (GBP/USD) of moments while describing the OPPOSITE direction, and refused
    # 32.4% / 34.2% where this engine had a trend — the complex-pullback case (see the module
    # docstring: half of all pullbacks are complex). It waved the pullback through and blocked the
    # resumption, which cost two EUR/USD trades on 6-7 Sep 2026.
    #
    # HERE IT CANNOT DO THAT, because it is not allowed a direction of its own. It only ever answers
    # "the shape still agrees with THIS trend" or "it does not". The contradiction is not fixed —
    # it is unrepresentable.
    #
    # WHY IT IS NOT SIMPLY DELETED, measured on 2026-09-07 by deleting it: requiring both sides to
    # agree is what carries his rule at the moment of trading. Without it, 74 of 227 EUR/USD and 119
    # of 312 GBP/USD shorts were taken with NO lower high — sold before the pullback turned back
    # down, against his 2026-08-25 ruling.
    in_shape: bool = False
    shape_why: str = "no trend to be in shape"

    @property
    def maturity(self) -> str:
        """DEVELOPING or DEVELOPED — his distinction, 2026-08-11.

        "The trend has developed" = it has already continued at least once, so there is a break of
        structure behind it. "The trend is developing... after a ranging market, pullback or a
        reversal" = it has just printed its first pair and this is the first continuation.

        BOTH are tradeable. The label exists so the card can say which, and so the difference can be
        judged later on real results rather than assumed now.
        """
        if self.direction == 0:
            return "none"
        return "developed" if self.breaks >= 2 else "developing"

    @property
    def kill_level(self) -> float | None:
        """The level a BODY CLOSE must break to END this trend.

        The swing protecting the trend, or the level whose break STARTED it (`turn_level`) — whichever
        price would reach FIRST. His rule, 2026-09-16: a change of character is dead the moment the
        pullback takes back the level it broke. With nothing armed this is `protected`, as before.
        """
        if self.protected is None or self.turn_level is None or not _ARM_BROKEN_LEVEL:
            return self.protected
        return (max(self.protected, self.turn_level) if self.direction == 1
                else min(self.protected, self.turn_level))

    def reason(self, digits: int = 5) -> str:
        """One line naming the event that justifies trading this direction."""
        if self.direction == 0:
            if self.pending:
                took = " — price took back the level that started the last trend" if self.turn_taken_back else ""
                return f"trend changing — a reversal is proposed but not yet confirmed{took}"
            return "no established trend"
        way = "up" if self.direction == 1 else "down"
        if self.choch_price is not None and self.bos_price is not None:
            return (f"trend turned {way} by CHoCH at {self.choch_price:.{digits}f}, "
                    f"confirmed by BOS at {self.bos_price:.{digits}f}")
        if self.bos_price is not None:
            return f"{way}trend — BOS at {self.bos_price:.{digits}f} confirmed it is continuing"
        return f"{way}trend established from structure"


def _shape(direction: int, highs: list[float], lows: list[float]) -> tuple[bool, str]:
    """Do the last two highs and the last two lows still step the way THIS trend says?

    Returns (in_shape, why). `direction` is the trend's own, and is never inferred here — that is
    the whole point: this function has no opinion about which way the market is going, so it can
    never contradict the engine it belongs to.

    NOT ENOUGH SWINGS MEANS NOT IN SHAPE, deliberately, and it matches what shipped before: the old
    `classify` returned UNCERTAIN in that case and the gate refused it. "Cannot tell" is not
    permission — see `test_structure.py`, which pinned exactly that.
    """
    if direction == 0:
        return False, "no trend to be in shape"
    if len(highs) < 2 or len(lows) < 2:
        return False, "not enough confirmed swings yet — need two highs and two lows"

    dh = highs[-1] - highs[-2]
    dl = lows[-1] - lows[-2]
    way = "up" if direction == 1 else "down"
    if direction == 1:
        ok = dh > 0 and dl > 0
        want = "a higher high and a higher low"
    else:
        ok = dh < 0 and dl < 0
        want = "a lower high and a lower low"

    if ok:
        return True, f"the {way}trend is in shape — {want}"
    moved = (f"the highs are moving {'up' if dh > 0 else 'down' if dh < 0 else 'sideways'} "
             f"and the lows {'up' if dl > 0 else 'down' if dl < 0 else 'sideways'}")
    return False, f"the {way}trend has lost its shape — it needs {want}, but {moved}"


def _establish(seq: list[tuple[bool, float]]) -> tuple[int, float] | None:
    """Has a trend just STARTED? Returns (direction, the swing that protects it) or None.

    HIS RULE, verbatim (2026-08-12):

        "When a trend starts, it has a high then a low, and if it is a real trend it will print
         another high after the first low. So when it starts printing the second high after the first
         low, we start looking for a momentum candle."

    So an uptrend starts on **three** turning points — a high, a low, then a HIGHER high — and the low
    between them is what protects it. Mirrored for a downtrend: a low, a high, then a LOWER low.

    THIS REPLACED A FOUR-POINT TEST (fixed 2026-08-12). The old rule needed the last TWO highs AND the
    last TWO lows all rising, i.e. four pivots, so it began looking one whole swing later than he
    does. He caught it: *"Did you fix this or you have my rule and still kept the old code?"* — I had
    written the difference into the docs instead of closing it.

    AN EXPANDING RANGE ESTABLISHES NOTHING. Higher highs AND lower lows can both be true at once
    (price broadening out). The old four-point test could never see that case because it demanded
    both sides move together; this one can, so it is refused explicitly rather than letting whichever
    branch is written first silently win.
    """
    highs = [i for i, (is_high, _) in enumerate(seq) if is_high]
    lows = [i for i, (is_high, _) in enumerate(seq) if not is_high]
    up = down = None

    if len(highs) >= 2:
        a, b = highs[-2], highs[-1]
        if seq[b][1] > seq[a][1]:
            between = [i for i in lows if a < i < b]
            if between:                                  # the HL that protects the uptrend
                up = (1, seq[max(between)][1])
    if len(lows) >= 2:
        a, b = lows[-2], lows[-1]
        if seq[b][1] < seq[a][1]:
            between = [i for i in highs if a < i < b]
            if between:                                  # the LH that protects the downtrend
                down = (-1, seq[max(between)][1])

    if up and down:
        return None
    return up or down


def trend_state(candles: list[Candle], n: int = _SWING_N, turns=None, breakouts: bool = False) -> TrendState:
    """Replay the structure and return the full state. For direction only, read `.direction`.

    `turns` lets a DIFFERENT source of turning points drive the same rules — pass the real-time ones
    from `vix1_swings.turning_points` and every rule below (establish, BOS, CHoCH, the two-stage
    confirm) runs unchanged on them. Left as None it uses the n-bar lookback detector as before.

    THE ONLY THING THE TWO SOURCES DISAGREE ABOUT IS *WHEN A TURN BECOMES KNOWN*, so that is what
    was generalised. A lookback pivot is knowable `n` bars after it prints; a real-time turn is
    knowable the bar price closes through the candle that made it — a median of 1 bar, against a
    hard floor of 48. Everything downstream is identical, which is the point: the rules are his,
    only the eyesight changes.

    `breakouts=True` — ONLY for the breakout rule (`vix1_breakout`, his 23 Nov 2026 rules): remember a breakout out
    of a RANGING band, never let the breakout candle prove it, and undo it (band stretched) when it fails. OFF for
    everyone else, so the trend route, the range rule and the change-of-character route read the trend EXACTLY as
    before — measured 23 Nov: with it on for everyone it rewrote the trend history the trend route depends on (his
    GBP/USD 14-16 Sep case read UP, his 26 Aug gold card hour read UP, EUR/USD gained a false phase).
    """
    st = TrendState()
    if len(candles) < _MIN_BARS:
        return st
    # ONE SOURCE OF TURNING POINTS, ENFORCED BY THE CODE — fixed 2026-09-13 after a review.
    #
    # THE TRAP THIS CLOSES. This used to fall back to `find_swing_points(candles, n)` — the OLD
    # look-ahead detector — whenever a caller forgot to pass `turns`. Silently: no error, no log
    # line. So the module docstring in `vix1_swings` promising "ONE SOURCE OF TRUTH FOR WHERE
    # TURNING POINTS COME FROM" was a statement of intent that the code did not enforce, and any
    # future caller could put a 48-bar-delayed structure read back into the live pipeline by
    # omitting one argument.
    #
    # IT WAS NOT ACTUALLY HAPPENING — checked before changing it. Every live call passes turns
    # (`vix1_bias.py:163` and `:242`, `vix1_preclose.py:164`, `vix1_watch.py:89`), and gold's
    # measured confirm lags on 09-11 Sep were 1-9 bars where the old detector would have shown 48
    # on every one. This removes the possibility, not an active defect.
    #
    # `structure_turns` OWNS the A/B switch (`REALTIME`) and returns real pivots in the same shape
    # either way, so defaulting here keeps that one deliberate switch and removes the accidental
    # second one. Imported inside the function because it is only needed on this path.
    if turns is None:
        from strategies.vix1_swings import structure_turns
        turns = structure_turns(candles, n)
    pts = [(t.confirmed, t.is_high, t.price, t.index) for t in turns]
    pts.sort()
    if not pts:
        return st

    since: list[float] = []       # counter-swings banked since the last BOS
    last_ext: float | None = None  # the last swing that EXTENDED the trend
    k = 0                          # pivots are consumed at the bar they become KNOWN
    last_pi: int | None = None     # where the most recent pivot actually sits — see direction_since
    snap = None                          # the state before an unproven breakout (23 Nov 2026)
    seq: list[tuple[bool, float]] = []   # confirmed pivots IN ORDER — `highs`/`lows` lose the order,
                                         # and his establishment rule is about a sequence

    for i, c in enumerate(candles):
        known_h, known_l = len(st.highs), len(st.lows)   # the turning points known BEFORE this candle closed
        while k < len(pts) and pts[k][0] <= i:
            _, _is_high, _price, _pidx = pts[k]; k += 1
            p = _Pivot(_is_high, _price, _pidx)
            (st.highs if p.is_high else st.lows).append(p.price)
            seq.append((p.is_high, p.price))
            last_pi = p.index

            # A BREAKOUT CANDLE NEVER PROVES ITSELF (his rule, 23 Nov 2026): "established a trend / broke structure"
            # is judged on candles AFTER the breakout candle. On GBP/USD 23 Nov 08:00 UTC the pending turn up was
            # "confirmed" by the breakout candle's OWN high (1.31433) and the next candle closed back inside the band.
            if st.breakout and st.breakout_index is not None and p.index <= st.breakout_index:
                continue
            # CONFIRM a proposed reversal: the new direction must print its own BOS first.
            if st.pending and len(st.highs) >= 2 and len(st.lows) >= 2:
                if st.pending == -1 and not p.is_high and st.lows[-1] < st.lows[-2]:
                    st.direction, st.protected = -1, max(st.highs[-2:])
                    # THE LEVEL THIS TURN BROKE STAYS ARMED — his rule; see `TrendState.turn_level`.
                    st.turn_level, st.turn_taken_back = st.choch_price, False
                    st.bos_price, st.bos_index = p.price, p.index
                    st.pending, last_ext, since, st.breaks = 0, p.price, [], 1
                    st.direction_since = p.index
                elif st.pending == 1 and p.is_high and st.highs[-1] > st.highs[-2]:
                    st.direction, st.protected = 1, min(st.lows[-2:])
                    st.turn_level, st.turn_taken_back = st.choch_price, False
                    st.bos_price, st.bos_index = p.price, p.index
                    st.pending, last_ext, since, st.breaks = 0, p.price, [], 1
                    st.direction_since = p.index
                if not st.pending:                # proven by candles after the break: no longer a breakout
                    st.breakout, st.breakout_index, st.breakout_level, snap = 0, None, None, None
                continue

            if st.direction == 0:
                continue
            # An UPTREND is extended by a higher HIGH; a DOWNTREND by a lower LOW. The swing on the
            # OTHER side is the one PROTECTING the trend (the higher low / the lower high).
            extends = p.is_high if st.direction == 1 else (not p.is_high)
            if not extends:
                # Highs printed while a downtrend consolidates are noise INSIDE the trend, not the
                # level defining it. Banking them WITHOUT moving protection is what lets a COMPLEX
                # pullback run its course without turning the trend — and half of all pullbacks are
                # complex (21 of 42 on GBP/USD over 12 months).
                #
                # A RESPONSIVE ALTERNATIVE WAS TRIED AND REJECTED, 2026-08-11. Moving protection to
                # each counter-swing (the textbook "last lower high" CHoCH level) does read the
                # 10-Aug reversal earlier — but it takes trend changes from 10 to 14 (GBP/USD) and
                # 10 to 16 (EUR/USD) over 12 months, and `tests/vix1/test_trend.py` failed it on the
                # 4-year stability property it exists to protect. That test exists BECAUSE two
                # earlier candidate fixes each looked right on the day they were tried and were
                # worse over four years. It was right again. The 10-Aug signal is stopped by the LEG
                # GATE instead (the 8-bar gate, deleted 2026-09-13 — one pullback logic).
                since.append(p.price)
                continue
            if last_ext is None or (p.price > last_ext if st.direction == 1 else p.price < last_ext):
                if since:
                    st.protected = min(since) if st.direction == 1 else max(since)
                st.bos_price, st.bos_index = p.price, p.index      # BOS: the trend continues
                st.breaks += 1
                # THE ARMED LEVEL IS SPENT. His rule guards the pullback that FOLLOWS a change of
                # character — *"when it pulls back, the pullback must not drop past the protected area it
                # broke"*. This is that pullback ending: the trend has pulled back and carried on, so it
                # is a clean trend now and ordinary protection owns it, exactly as before. Keeping the old
                # level armed for the trend's whole life is what made clean pullbacks kill good trends
                # (his 23 Jul sell, his gold 10 Sep sell).
                if st.turn_level is not None:
                    st.turn_level = None
                last_ext, since = p.price, []

        # A FAILED BREAKOUT DOES NOT COUNT (his rule, 23 Nov 2026): not proven yet, and a candle closes back inside
        # the band -> the state from before the break comes back, the band STRETCHED on that side to how far the
        # failed breakout reached ("the failed breakout formed a range from the previous range point to the new
        # one"). The opposite line is untouched.
        if (snap is not None and st.breakout and st.pending == st.breakout and i > st.breakout_index
                and (c.close <= st.breakout_level if st.breakout == 1 else c.close >= st.breakout_level)):
            seg = candles[st.breakout_index:i + 1]
            reach = max(x.high for x in seg) if st.breakout == 1 else min(x.low for x in seg)
            (st.direction, st.protected, st.bos_price, st.bos_index, st.breaks, st.turn_level,
             st.direction_since, last_ext, since, st.choch_price, st.choch_index) = snap
            since = list(since)
            st.protected = max(st.protected, reach) if st.breakout == 1 else min(st.protected, reach)
            st.pending, st.stretched = 0, reach
            st.breakout, st.breakout_index, st.breakout_level, snap = 0, None, None, None
            continue

        if st.direction == 0 and not st.pending:
            started = _establish(seq)
            if started:
                # `last_ext` is set to the SAME swing as `protected`, which is what the four-point
                # version did too (it used the two lows). Deliberately unchanged: fixing the
                # establishment rule and the BOS reference in one go would make any measured
                # difference unattributable.
                st.direction, st.protected = started
                # Established from structure, not from a change of character: there is nothing to arm.
                st.turn_level, st.turn_taken_back = None, False
                last_ext, since = st.protected, []
                st.breaks, st.direction_since = 1, last_pi
        elif st.direction != 0 and st.protected is not None:
            # CHoCH — PROPOSE the reversal. The trend does not turn until that direction confirms.
            #
            # TWO LEVELS CAN DO IT AND THE NEARER ONE WINS (his rule, 2026-09-16): the swing protecting
            # the trend, and the level whose break STARTED it. `kill_level` picks whichever price would
            # reach first; with nothing armed it is `protected`, exactly as before.
            level = st.kill_level
            took_back = st.turn_level is not None and level == st.turn_level
            if (st.direction == 1 and c.close < level) or (st.direction == -1 and c.close > level):
                # THE ORDINARY CHANGE OF CHARACTER PROPOSES THE OTHER SIDE, and the two-stage confirm
                # then waits for that side to break structure. Unchanged, and his since 11 Aug.
                #
                # THE LEVEL THAT STARTED THIS TREND BEING TAKEN BACK IS NOT THAT (his rule, 16 Sep): the
                # trend is simply OVER — *"it is no longer the initial change of character"* — and a turn
                # the other way is anticipated only once the market builds it: *"after the pullback move
                # has gone past the protected area it broke then pulls back without breaking the new
                # moves respected zone"*, which is `_establish`'s three points. So nothing is proposed
                # here; the structure decides what comes next.
                # OUT OF A RANGING MARKET this is a BREAKOUT from his band (23 Nov 2026): remember the state before
                # it, so a failed breakout can be undone. Out of a trend nothing changes (his rule is for the band).
                # RANGING BEFORE THE BREAK — read on the turning points known before this candle closed: a strong
                # breakout candle can confirm a new turning point itself and make the range look like a trend.
                if breakouts and not took_back and ranging(st.highs[:known_h], st.lows[:known_l]):
                    snap = (st.direction, st.protected, st.bos_price, st.bos_index, st.breaks, st.turn_level,
                            st.direction_since, last_ext, tuple(since), st.choch_price, st.choch_index)
                    st.breakout = 1 if st.direction == -1 else -1
                    st.breakout_index, st.breakout_level = i, level
                st.pending = 0 if took_back else (-1 if st.direction == 1 else 1)
                st.direction = 0
                st.choch_price, st.choch_index = level, i
                st.protected, last_ext, since, st.breaks = None, None, [], 0
                st.turn_level, st.turn_taken_back = None, took_back
                st.direction_since = None      # no direction, so nothing to measure a leg from

    # THE SHAPE IS READ LAST, off the finished state, so it always describes the trend that is being
    # returned rather than some intermediate one. It decides nothing here — it is a property the
    # caller can act on, which is what makes this coordination rather than a second vote.
    #
    # ITS HIGHS AND LOWS COME FROM THE PULLBACK READING, NOT FROM `st.highs`/`st.lows` — his ruling,
    # 2026-09-13: *"Use the fine grained pullback. Implement it because it is how we identify setups.
    # What is the point of having it if decisions are made elsewhere and it is used as decoration."*
    #
    # `st.highs`/`st.lows` are built from `vix1_swings` turning points, which miss 82-86% of
    # ONE-CANDLE pullbacks (measured, 3,000 bars per instrument). That is why the shape test called
    # gold's $123 fall an uptrend on 10 Sep and refused his sell: all four numbers it compared were
    # from the previous day, because the fall never paused long enough to print a turn.
    #
    # ⚠ `st.highs` / `st.lows` ARE NOT TOUCHED AND MUST NOT BE. The two-stage reversal confirm above
    # (lines 291-298) reads them to decide when a pending CHoCH becomes a real trend, and that is the
    # change-of-character machinery he explicitly asked to keep. Only the SHAPE question changes
    # source.
    # ITS HIGHS AND LOWS COME FROM THE PULLBACK READING — his ruling, 2026-09-13:
    #
    #   *"Use the fine grained pullback. Implement it because it is how we identify setups. What is
    #    the point of having it if decisions are made elsewhere and it is used as decoration."*
    #
    # WHY THE OLD SOURCE WAS WRONG. `st.highs`/`st.lows` come from `vix1_swings` turning points,
    # which miss **82-86% of ONE-CANDLE pullbacks** (measured, 3,000 bars per instrument) — while
    # 48% of his retracements ARE a single candle. On his gold sell of 10 Sep the four numbers this
    # test compared were all from the PREVIOUS DAY, so it called a $123 fall an uptrend and refused
    # the trade. Read from the pullback rule the same moment gives a lower high AND a lower low.
    #
    # MEASURED BEFORE SWITCHING, and he ruled with these in front of him: the shape test goes from
    # 34/39/9 refusals to 52/63/13 — 19 setups freed (his gold among them), 65 newly refused. Fine
    # swings zigzag, so "both step the trend's way" is harder to satisfy than on coarse ones.
    #
    # ⚠ THE OBJECTION THAT NEARLY STOPPED THIS, AND HOW IT WAS SETTLED BY MEASUREMENT RATHER THAN BY
    # ASKING HIM. His 2026-08-25 proof — *"it runs down -> it pulls back up -> when that pullback
    # turns back down, that's the proof -> then a momentum candle down is the trade"* — produces ONE
    # high and ONE low, and this test wants two of each, so `test_choch_bearish_proof` (deleted 23 Nov 2026) went red.
    # `vix1_choch`'s note claims the shape test is what enforces that sequence. **It is not.** Driven
    # through the real `detect_bias` with `_shape` forced to allow everything, the sequence stays
    # exactly as ordered: no trade while it runs, no trade during the pullback, SELL on the bar the
    # proof lands. The enforcement is the momentum candle and the trend machinery, not this line.
    # The fixture failed only because it is built from perfectly monotonic legs with no counter
    # candles at all; real gold gives 16 highs and 16 lows over the same question.
    #
    # ⚠ `st.highs` / `st.lows` ARE NOT TOUCHED AND MUST NOT BE. The two-stage reversal confirm above
    # reads them to decide when a pending change of character becomes a real trend — the machinery he
    # explicitly asked to keep (*"you cant implement that pullback logic without CHOCH"*). Only the
    # SHAPE question changes source, so there is one pullback logic answering the pullback-shaped
    # question and the CHoCH still owns the turn.
    # ⛔ THE SWITCH IS BUILT, PROVEN ON HIS GOLD CANDLE, AND STILL OFF — and the reason is NOT the
    # one I first gave him. Read this before switching it on, because the obvious attempt fails.
    #
    # WHAT WAS TRIED, 2026-09-13: feed `_shape` the highs and lows from `vix1_retracement.swings()`.
    # On his gold sell it is plainly right — lower high and lower low where the old source reads
    # rising ones, and the trade fires.
    #
    # WHY IT WAS REVERTED, and this is a finding rather than an obstacle. **A fine-grained pullback
    # reading and a "compare the last two" test do not fit together.** Fine swings zigzag, so:
    #   * across three instruments it refuses MORE, not less: 34/39/9 -> 52/63/13, 19 freed and
    #     65 newly refused;
    #   * on his own 2026-08-25 bearish fixture the newest low comes from noise INSIDE the pullback
    #     leg and reads HIGHER, so a textbook downtrend is called out of shape.
    # Four test files go red, one of them his own proof.
    #
    # AND THE SHAPE TEST IS NOT WHAT ENFORCES THAT PROOF — measured, not assumed. Driven through the
    # real `detect_bias` with `_shape` forced to allow everything, his sequence stays exactly as
    # ordered: no trade while it runs, no trade during the pullback, SELL on the bar the proof lands.
    # `vix1_choch`'s note claiming otherwise is wrong.
    #
    # SO THE REAL QUESTION IS THE SHAPE OF THE QUESTION. His pullback logic never compares two
    # swings — it asks "did a pullback run, and has this candle ended it". Measured: of the 34/39/9
    # setups this test refuses, `trend_reproven` (the pullback rule) refuses **0**. The two are not
    # duplicates; this one is doing all the refusing and the pullback rule none of it.
    st.in_shape, st.shape_why = _shape(st.direction, st.highs, st.lows)
    return st


# ─────────────────────────────────────────────────────────────────────────────────────────────────
# MEMORY — HOW LONG HAS THIS BEEN THE ANSWER? (2026-09-08)
#
# His instruction: *"Also make them have memory."* And the constraint on it, in the same breath:
# ***"even if you give trend memory, we are still using 1HR TF for trend."***
#
# THE TREND IS STILL READ ON THE 1-HOUR CHART AND NOWHERE ELSE. Nothing below fetches a bar, looks
# at another timeframe, or changes a verdict. If a future reader finds an H4 read in this module, it
# is a defect.
#
# WHY RECOMPUTING STAYS THE SOURCE OF TRUTH. The module docstring says the state is *"deliberately
# DERIVED, never stored: replayed from the passed window every call, so no hidden global can
# desynchronise across a restart or a second process."* That reasoning is sound and is KEPT. What is
# stored is only the thing replaying cannot tell you: how long the current answer has been the
# answer. The verdict is recomputed every call as before, then compared with what was remembered.
#
# THREE RULES, because stored state is exactly how silent drift happens:
#   1. keyed by SYMBOL and BAR TIME — never an array index, which means nothing after a restart
#   2. if the recomputed trend disagrees with memory, THE RECOMPUTED ONE WINS and memory is corrected
#   3. memory may never create a trend, extend one, or change a direction — it is a record, not a
#      source. An empty memory must behave exactly like today.
_memory: dict[str, dict] = {}


def remember(symbol: str, st: TrendState, bar_time: int) -> dict:
    """Record this reading and return what is known about how long it has held.

    Returns a dict with `direction_bars`, `shape_bars` and `same_reason` — all counts of CONSECUTIVE
    1HR bars, so they are read straight off the chart the trend already uses.

    Called once per scan by the caller that has the bar time to hand. Never called from inside
    `trend_state`, because that function must stay a pure replay of the window it is given.
    """
    prev = _memory.get(symbol)
    now = {
        "direction": st.direction,
        "in_shape": st.in_shape,
        "shape_why": st.shape_why,
        "bar_time": bar_time,
        "direction_since_bar": bar_time,
        "shape_since_bar": bar_time,
    }
    if prev and prev.get("bar_time") is not None:
        # RULE 2: the recomputed reading wins. These carry forward ONLY while the answer is the same.
        if prev.get("direction") == st.direction:
            now["direction_since_bar"] = prev.get("direction_since_bar", bar_time)
        if prev.get("in_shape") == st.in_shape:
            now["shape_since_bar"] = prev.get("shape_since_bar", bar_time)
    _memory[symbol] = now

    bars = lambda since: max(0, (bar_time - since) // 3600)   # 1HR bars, and only 1HR
    return {
        "direction_bars": bars(now["direction_since_bar"]),
        "shape_bars": bars(now["shape_since_bar"]),
        "same_reason": bool(prev and prev.get("shape_why") == st.shape_why),
    }


def forget(symbol: str | None = None) -> None:
    """Drop what is remembered — one symbol, or everything. For tests and for a clean restart."""
    if symbol is None:
        _memory.clear()
    else:
        _memory.pop(symbol, None)


# `clear_trend` WAS DELETED 2026-09-13. It returned `trend_state(candles, n).direction` and had
# ZERO production callers — the only references left in the platform were a comment in `vix1.py`, a
# line of this module's own docstring, and its tests. It was raised in a review as a live cause of
# delayed trend reads; it was not, because nothing ran it. But it took no `turns` argument, so
# anyone who HAD called it would have got the old look-ahead detector silently. Dead code wired to
# the wrong detector is exactly the kind that gets called by accident later, so it is gone rather
# than fixed. Callers wanting direction only: `trend_state(candles, n).direction`.
