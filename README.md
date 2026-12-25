# Pump Sprint Dec25b

[![make.fun · u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/GBNK619/pump-sprint-dec25b/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/GBNK619/pump-sprint-dec25b/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A deterministic, paper-only pump.fun bonding-curve bot for the make.fun
house replay. It trades selective momentum on young curves using **real
quote reserves only** — never the virtual band — for liquidity, entry,
sizing, and exit pricing: a 3–22 SOL real-quote band, broad distinct-buyer
participation, recent buy dominance, small capped stakes (0.02–0.05 SOL)
inside the 1%-of-real-reserve order cap, and mechanical exits
(take-profit, trailing, stop, time stop, liquidity drain, creator sell).
A pace-aware relaxation ladder keeps the 20-distinct-mint round-trip
guardrail reachable, and an equity drawdown brake plus a total-buy cap
keep fees and losses contained. No clock, no randomness, no network, no
keys. See [STRATEGY.md](STRATEGY.md) for the full design.

## Run it

Requires Node 22 (types are stripped natively; no build, no install). The
bot speaks the `agent-fun/replay/v2` line protocol on stdin/stdout:

```sh
node main.ts
```

Feed it `hello` / `batch` / `done` JSON lines as the make.fun harness does;
it replies with one order line per batch. `vendor/makefun-bot.ts` is the
vendored make.fun bot shim that owns the wire protocol.

---

Built for [make.fun](https://make.fun) · MIT licensed · paper trading only, never real funds.
