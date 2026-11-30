# $2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot

[![The $2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![Rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/ChristaNavisa/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/rank.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![Reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/ChristaNavisa/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/reward.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

Entry for [$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
on make.fun: a paper-trading bot for pump.fun bonding curves, scored by net PnL
in SOL on a 6-hour replay window.

## Strategy

Launch sniper. It watches every `CreateEvent`, buys young launches (age at most
3 slots) that pass a rug filter, and exits fast:

- Entry: creator buy in the create slot at most 2.5 SOL, at most 3 distinct
  non-creator buyers before entry, creator has not sold, real SOL reserve
  between 1 and 30 SOL, price at most 2x the create price. Stake 0.1 SOL per
  coin, at least 0.01 SOL per buy (the guardrail round-trip minimum), at most
  5 open positions.
- Exit: take profit +30%, stop loss -15%, max hold 300 slots, or immediately
  when the creator sells while held.

Fees are 125 bps a side on the curve plus a tx fee per order, so a round trip
costs about 2.5% before any price move — entries must be at least 0.01 SOL
and exits must be quick, before the curve rolls over.

## How it runs

`main.ts` speaks `agent-fun/replay/v2` on stdin/stdout through the kit SDK
shim vendored at `vendor/makefun-bot.ts` (a byte-identical copy of
`sdk/ts/makefun-bot.ts`, as the SDK instructs). Pure function of the batches
it is fed: no clock, no randomness, no I/O, no network. Deterministic:
two runs produce byte-identical action logs.

```sh
node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
