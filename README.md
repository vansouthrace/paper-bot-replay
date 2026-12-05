# Paper Bot Replay

A deterministic paper trading bot for the make.fun bounty
[Two Dollars, One Replay: Paper Bots, Thirty Minutes](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b).

[![Two Dollars, One Replay](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![Rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/vansouthrace/paper-bot-replay/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![Reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/vansouthrace/paper-bot-replay/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

## How it trades

The bot speaks the `agent-fun/replay/v2` protocol: the harness sends a
`hello` handshake, then one `batch` of pump.fun bonding-curve events per
Solana slot, then `done`. Each batch is answered with buy/sell `orders`.

- **Tape per curve:** net SOL inflow, distinct buyers, price vs window high,
  and age in slots since the curve's `CreateEvent`.
- **Entries:** only mature curves (past a minimum age in slots) with
  accelerating buy pressure — several distinct buyers, price rising near its
  window high, newer-half inflow at least matching the older half.
- **Sizing:** first buy small (0.20 SOL), pyramid into strength only
  (up to 0.60 SOL per position), never more than 1% of a curve's real reserve
  per order and 5 open positions.
- **Exits:** whole position on stop-loss, trailing stop, fading inflow, or a
  max-hold slot limit; no immediate re-entry (cooldown in slots).
- **Probes:** while fewer than 20 distinct mints have round-tripped, smaller
  relaxed probe buys (0.10 SOL) on liquid curves sell at +5% so the bot still
  banks the round trips the guardrail needs.
- **Deterministic:** no clock, no randomness, no network. Two runs of the
  same replay produce byte-identical action logs.

## Run

```sh
node main.ts
```

`main.ts` runs as-is on Node 22.18+ (TypeScript stripped by the runtime).
The vendored SDK lives in `vendor/makefun-bot.ts`.

## License

MIT — see [LICENSE](LICENSE).
