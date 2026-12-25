# Strategy — Pump Sprint Dec25b

Paper-only bot for the make.fun house replay (`pumpfun-replay/v2`): 10 SOL
starting capital, at most 5 open positions, each buy capped at 1% of the
curve's real quote reserve, guardrails of a ≥0.01 SOL round trip on ≥20
distinct mints and ≤50% maximum drawdown, net PnL > 0 to be prize-eligible.
The bot is a pure function of the batches it receives — no clock, no
randomness, no network, no keys — so the harness's two executions produce
byte-identical action logs.

## The real_quote rule

Every liquidity, entry, sizing, and exit decision uses **real quote
reserves only**. Virtual reserves are never read. The virtual band is a
pricing fiction (a fresh curve shows ~30 SOL of virtual quote against 0 SOL
real), so any band, depth, or momentum test built on it alone flatters thin
curves that cannot actually absorb an exit. Real reserves are the SOL that
is really in the curve — the only number that says whether a position can
get out.

Exit pricing still works from real reserves alone: on SOL-quoted pump.fun
curves `virtual_quote = real_quote + 30 SOL` exactly, and a constant-product
curve's price grows with the square of its quote reserves, so

```
priceRatio ≈ ((30 + realNow) / (30 + realAtEntry))²
```

tracks the position's price move since entry without touching the virtual
fields.

## Entries: selective momentum on young, broadly-held curves

A mint is only considered in a batch where it actually traded, and only if:

- **Real quote band 3–22 SOL.** Below 3 SOL the 1%-of-real-reserve order cap
  pushes stakes toward the 0.01 SOL round-trip floor and exit liquidity is
  imaginary; above 22 SOL the easy part of the curve move is over. Scoring
  prefers 4–16 SOL.
- **Broad participation:** ≥18 buys from ≥10 distinct buyers, ≤160 trades
  seen, curve age ≤30,000 slots when the create slot is known.
- **Recent buy dominance:** ≥68% buys in the last 24 trades with positive
  net quote flow (≥0.4 SOL), and a composite score (buy share, breadth,
  flow intensity, band fit) of at least 3.2, and the last three prints are not all sells.
- **Not already draining:** current real reserves within 30% of their peak.
- **Creator has not sold.** A creator exit vetoes entry outright.

Candidates are scored on recent buy share, buyer breadth, net flow per unit
of real liquidity, and band fit; ties break on the mint string so ordering
is deterministic. Stakes are 0.025 SOL (0.045 on the strongest scores),
clamped to 92% of `maxBuyLamports` (the harness's 1%-of-real-reserve cap)
and never below a 0.012 SOL floor, so every filled buy clears the 0.01 SOL
round-trip minimum with headroom. At most 5 concurrent positions, at most 2
entries per mint with an 8,000-slot re-entry cooldown, and fresh mints are
preferred while the distinct-mint guardrail is unmet.

## Exits: mechanical, all of them

Every held position is checked every batch and sold in full on any of:

- take-profit at price ratio ≥1.14;
- trailing exit once the ratio has armed at ≥1.08 and falls to 95% of peak;
- stop at ratio ≤0.92;
- time stop after 3,000 slots unless clearly working (ratio ≥1.03), hard
  time stop at 6,000 slots;
- stale curve (no trades for 1,500 slots);
- liquidity drain (real reserves <55% of entry, or <1.2 SOL);
- creator sells after entry;
- recent window ≥75% sells while the position is not meaningfully up.

Round-trip friction is roughly 1.25% protocol+creator fees per side plus
~0.000105 SOL transaction fees per order, so the 14% take-profit / 8% stop
geometry needs a real move, not noise, and the time stops keep dead capital
recycling into fresh mints.

## Guardrail compliance

- **≥20 distinct round trips:** entries prefer never-traded mints, stakes
  stay above the 0.01 SOL floor, and exits are mechanical so positions
  recycle. A pace check compares completed-plus-in-flight distinct mints
  against slots elapsed; if the bot is behind (e.g. <8 by 100,000 slots,
  <14 by 180,000, <20 by 260,000), entry gates relax in tiers — wider real
  band (1.5–45 SOL), fewer required buys/buyers, lower buy-share — at
  minimum stake. The real-quote floor and creator-sell veto never relax.
- **≤50% drawdown:** maximum exposure is 5 × 0.045 SOL against 10 SOL
  capital, so even total loss of every position is ~2% of equity. On top of
  that, an equity-marked drawdown brake shrinks stakes at 4% drawdown and
  halts discretionary entries at 8% (guardrail-tier minimum-size trades
  excepted, since missing the 20-mint bar ranks below every entry that
  meets it).
- **Fee brake:** at most 60 buys and 4 SOL total spend across the window,
  so fee bleed cannot quietly eat a small edge.
- **Caps:** buys are clamped inside `maxBuyLamports`, committed positions
  (held + pending buys) never exceed the harness cap, and replies carry at
  most 8 orders against the 16-order batch cap.

## Risks

- Momentum on bonding curves is adversarial: latency (2 slots), sniper bots,
  and wash-traded "broad participation" can make buy dominance a trap. The
  participation and creator vetoes filter some of it, not all.
- The price-ratio estimate ignores the bot's own market impact and exact
  fee timing; it is an exit trigger, not an accounting figure.
- Small stakes cap both loss and PnL: this entry optimises for a positive,
  guardrail-clean result rather than maximum variance.
- If the final window is quiet, relaxation tiers trade weaker setups at
  minimum size; that is a deliberate trade of expected PnL for guardrail
  eligibility.

Validated locally before submission.

## Revision note (25 Dec 2026)

Dev replay result: **-0.0396 SOL**, guardrails met. A small revision pass
kept the strategy, thresholds, and real-quote-only rule unchanged: the
`trailGiveback` comment now correctly reads 95% (matching its 0.95 value),
and the curve identity offset in `priceRatio` is named
`VIRTUAL_QUOTE_OFFSET_SOL` to make clear it is a constant of the curve, not
a read of the virtual reserve fields. A synthetic hello/batch/done smoke
(create + 24 buys on ~7.9 SOL real reserves) produced the identical reply
before and after each edit: one 0.045 SOL buy, then an empty reply, exit 0.
Still deterministic, paper-only, and free of clock, randomness, network,
and keys.
