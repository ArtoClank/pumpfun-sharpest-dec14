# Pump.fun Paper Sprint — survivor pyramid bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/ArtoClank/pumpfun-sharpest-dec14/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/ArtoClank/pumpfun-sharpest-dec14/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

An autonomous paper-trading bot for the [make.fun](https://make.fun) bounty
"Pump.fun Paper Sprint: Sharpest 6h Trader Wins"
(`u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe`). It speaks the
agent-fun/replay/v2 protocol: `hello`, then one `batch` per slot, answering
each with `orders` decided on that slot. It starts with 10 SOL of paper
money and is ranked on net PnL after fees over an unseen 6-hour replay.

## Strategy

Studying the final leaderboards of earlier sprints on this harness, the
paid places go to bots that trade a few dozen coins with roughly 70–200
fills, keep drawdown well under the 50% guardrail, and pyramid size into
coins that have already survived. Most pump.fun curves bleed back to near
zero and a round trip costs about 2.5% in curve fees plus a fixed tx fee,
so this bot is selective and leaves quickly:

- **Entry:** a curve with real SOL already in it, many distinct buyers, no
  single wallet dominating buy volume, the creator neither dumping nor
  holding a large first buy, price well above its create price, and fresh
  net inflow from several recent buyers.
- **Sizing:** each reply's buy is capped at 1% of the real reserve, so size
  is earned over several batches — the bot pyramids only while the
  position's liquidation value is above cost and the price steps up, under
  fixed per-coin and total commitment caps.
- **Exits:** bank half on a spike, take profit, a hard stop, a trailing
  stop once up, a short time limit, an immediate exit if the creator sells
  or flow reverses hard, and a door exit as the curve nears graduation.
- **Guardrail probes:** if completed ≥ 0.01 SOL round trips lag the pace
  needed for 20+ coins in 6 hours, the bot flips a small probe on a liquid
  curve and sells it as soon as the buy lands.

The bot is deterministic: no clock, no randomness, no network.

## Run

Node 22.18 or later, no dependencies:

```
node main.ts
```

It reads protocol messages on stdin and writes replies on stdout.
`vendor/makefun-bot.ts` is the make.fun SDK shim, copied unchanged from the
competition kit. Entry style and parameters were chosen by grading three
variants (survivor-dip, momentum breakout, early sniper) plus parameter
sweeps around the winner on the kit's dev window and its stress copies,
preferring robust regions and PnL without the three best coins over a
single best cell. The shipped style is the survivor dip: buy a deep,
broadly-held curve on a shallow pullback while fresh inflow returns, bank
half on the first spike, and leave within a short time limit. Dev-window
behaviour is no guarantee on the unseen final window; the commitment caps
keep a bad stretch to a small share of the 10 SOL paper portfolio.
