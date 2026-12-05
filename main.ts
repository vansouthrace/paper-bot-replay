// Paper trading bot for "Two Dollars, One Replay: Paper Bots, Thirty Minutes".
// Protocol: agent-fun/replay/v2. The harness speaks first with a hello message
// (capital, caps, fees, seed), then one batch of chain events per slot, then done.
// Each batch we answer with buy/sell orders. Everything here is deterministic:
// no clock, no randomness, no network — the same replay always yields the same
// orders, so two executions produce byte-identical action logs.
//
// Strategy in one paragraph: follow accelerating buy pressure on mature curves.
// We keep a per-curve tape from the batch events (net SOL inflow, distinct
// buyers, price vs its recent high, age in slots since its CreateEvent) and buy
// only curves that are old enough to have survived the bundled-launch dump,
// with several distinct buyers pushing price up near its window high and newer
// inflow at least matching older inflow. First buy is small; we pyramid into
// strength only, and we exit the whole position on a stop-loss, a trailing stop,
// fading inflow, or a max-hold slot limit, then cool down before re-entering.

import { runBot, LAMPORTS_PER_SOL, type BotState, type Batch, type OrderInput, type TradeEventRecord } from './vendor/makefun-bot.ts';

// ---- tunables (all in lamports / slots / basis points) -----------------------

const FIRST_BUY_LAMPORTS = 200_000_000n; // 0.20 SOL first stake
const ADD_BUY_LAMPORTS = 150_000_000n; // 0.15 SOL pyramid add
const MAX_STAKE_PER_MINT = 600_000_000n; // 0.60 SOL total per position
const MAX_BUYS_PER_MINT = 3;
const PROBE_BUY_LAMPORTS = 100_000_000n; // 0.10 SOL relaxed probe stake
const MIN_AGE_SLOTS = 200; // curve must be at least this old in slots
const MAX_HOLD_SLOTS = 2000; // forced exit after this many slots held
const COOLDOWN_SLOTS = 600; // no re-entry this soon after an exit
const STOP_LOSS_BPS = 8500; // sell when value < 85% of cost
const TRAIL_BPS = 9000; // sell when value < 90% of best value seen
const PROBE_EXIT_BPS = 10500; // probe sells at +5% over cost
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 10000;
const WINDOW_TRADES = 20; // trades kept for window stats
const SHORT_WINDOW = 12; // trades in the short inflow window
const MIN_DISTINCT_BUYERS = 4; // distinct buyers in the window to enter
const MIN_PROBE_BUYERS = 3;
const TARGET_MINTS = 20; // guardrail: round trips on at least this many mints

// ---- per-curve tape ---------------------------------------------------------

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: string;
  price: bigint; // lamports of SOL per token, scaled by 1e9 (virtual quote / virtual token)
}

interface Tape {
  mint: string;
  createdSlot: number | null;
  trades: TapeTrade[];
  complete: boolean;
}

interface Held {
  mint: string;
  firstBuySlot: number;
  lastBuySlot: number;
  lastBuyPrice: bigint;
  buys: number;
  totalCost: bigint;
  bestValue: bigint;
  probe: boolean;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const cooldownUntil = new Map<string, number>();
const mintsTraded = new Set<string>();

function tapeFor(mint: string): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { mint, createdSlot: null, trades: [], complete: false };
    tapes.set(mint, t);
  }
  return t;
}

function priceOf(trade: TradeEventRecord): bigint {
  const vq = BigInt(trade.virtual_quote_reserves);
  const vt = BigInt(trade.virtual_token_reserves);
  if (vt === 0n) return 0n;
  return (vq * 1_000_000_000n) / vt;
}

function recordTrade(trade: TradeEventRecord): void {
  const t = tapeFor(trade.mint);
  t.trades.push({
    slot: trade.slot,
    isBuy: trade.is_buy,
    sol: BigInt(trade.sol_amount),
    user: trade.user,
    price: priceOf(trade),
  });
  if (t.trades.length > WINDOW_TRADES * 2) t.trades.splice(0, t.trades.length - WINDOW_TRADES * 2);
}

// Net SOL inflow over the last n trades of a tape (buys minus sells).
function netInflow(t: Tape, n: number): bigint {
  const w = t.trades.slice(-n);
  let net = 0n;
  for (const tr of w) net += tr.isBuy ? tr.sol : -tr.sol;
  return net;
}

function distinctBuyers(t: Tape, n: number): number {
  const w = t.trades.slice(-n);
  const buyers = new Set<string>();
  for (const tr of w) if (tr.isBuy) buyers.add(tr.user);
  return buyers.size;
}

function windowHigh(t: Tape, n: number): bigint {
  const w = t.trades.slice(-n);
  let hi = 0n;
  for (const tr of w) if (tr.price > hi) hi = tr.price;
  return hi;
}

function lastPrice(t: Tape): bigint {
  const last = t.trades[t.trades.length - 1];
  return last === undefined ? 0n : last.price;
}

// Value of a holding in lamports at the curve's latest reserves.
function holdingValue(state: BotState, mint: string, tokens: bigint): bigint {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return 0n;
  return (tokens * c.virtual_quote_reserves) / c.virtual_token_reserves;
}

function buyPressureOk(t: Tape, strict: boolean): boolean {
  if (t.trades.length < SHORT_WINDOW) return false;
  const short = netInflow(t, SHORT_WINDOW);
  if (short <= 0n) return false;
  const older = netInflow(t, WINDOW_TRADES) - short;
  // Newer-half inflow must at least match the older half: pressure is
  // accelerating, not a dying pump.
  if (short < older) return false;
  const buyers = distinctBuyers(t, WINDOW_TRADES);
  if (buyers < (strict ? MIN_DISTINCT_BUYERS : MIN_PROBE_BUYERS)) return false;
  // Price rising and near its window high.
  const hi = windowHigh(t, WINDOW_TRADES);
  const px = lastPrice(t);
  if (hi === 0n || px === 0n) return false;
  if (px * 100n < hi * 95n) return false;
  return true;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const slot = batch.slot;

    // Fold this batch's events into the tapes.
    for (const e of batch.events) {
      if (e.event === 'TradeEvent') {
        recordTrade(e);
      } else if (e.event === 'CreateEvent') {
        const t = tapeFor(e.mint);
        t.createdSlot = e.slot;
      } else if (e.event === 'CompleteEvent') {
        const t = tapeFor(e.mint);
        t.complete = true;
        held.delete(e.mint);
      }
    }

    const maxOrders = state.hello.caps.max_orders_per_batch;
    const push = (o: OrderInput): boolean => {
      if (orders.length >= maxOrders) return false;
      orders.push(o);
      return true;
    };

    // ---- exits first: whole-position sells ---------------------------------
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      const curve = state.curves.get(mint);
      if (curve !== undefined && curve.complete) {
        held.delete(mint);
        continue;
      }
      const value = holdingValue(state, mint, pos.token_amount);
      if (value === 0n) continue;
      if (h !== undefined && value > h.bestValue) h.bestValue = value;
      const cost = pos.cost_lamports;
      const t = tapes.get(mint);
      const faded = t !== undefined && t.trades.length >= SHORT_WINDOW && netInflow(t, SHORT_WINDOW) < 0n;
      const stopLoss = value * 10000n < cost * BigInt(STOP_LOSS_BPS);
      const trailing = h !== undefined && h.bestValue > 0n && value * 10000n < h.bestValue * BigInt(TRAIL_BPS);
      const maxHold = h !== undefined && slot - h.firstBuySlot > MAX_HOLD_SLOTS;
      const probeDone =
        h !== undefined && h.probe && value * 10000n >= cost * BigInt(PROBE_EXIT_BPS);
      if (stopLoss || trailing || faded || maxHold || probeDone) {
        if (push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS })) {
          held.delete(mint);
          cooldownUntil.set(mint, slot + COOLDOWN_SLOTS);
        }
      }
    }

    // ---- entries: mature curves with accelerating buy pressure --------------
    const needProbes = mintsTraded.size < TARGET_MINTS;
    const committed = state.committedPositionCount();
    if (committed < state.hello.caps.max_open_positions) {
      for (const [mint, t] of tapes) {
        if (orders.length >= maxOrders) break;
        if (t.complete) continue;
        if (state.positions.has(mint)) continue;
        // A buy already sent for this mint is still in flight (its fill lands
        // latency_slots later); held is set the moment we send the order, so
        // it is the correct pending-buy guard. (state.pending is keyed by
        // client_id, not by mint, so it cannot be used for this check.)
        if (held.has(mint)) continue;
        // Skip a tape whose last trade is stale: no fresh flow, no signal.
        const lastTrade = t.trades[t.trades.length - 1];
        if (lastTrade === undefined || slot - lastTrade.slot > 120) continue;
        const created = t.createdSlot ?? state.curves.get(mint)?.created_slot ?? null;
        if (created === null) continue;
        if (slot - created < MIN_AGE_SLOTS) continue;
        const cool = cooldownUntil.get(mint) ?? 0;
        if (slot < cool) continue;
        const strict = buyPressureOk(t, true);
        const probe = !strict && needProbes && buyPressureOk(t, false);
        if (!strict && !probe) continue;
        const stake = probe ? PROBE_BUY_LAMPORTS : FIRST_BUY_LAMPORTS;
        const cap = state.maxBuyLamports(mint);
        const free = state.freeCashLamports();
        let size = stake;
        if (size > cap) size = cap;
        if (size > free - state.txFeeLamports()) size = free - state.txFeeLamports();
        if (size <= 0n) continue;
        // Keep a cash reserve so later batches can still trade.
        if (free - size < 500_000_000n && state.positions.size > 0) continue;
        if (
          push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS })
        ) {
          mintsTraded.add(mint);
          held.set(mint, {
            mint,
            firstBuySlot: slot,
            lastBuySlot: slot,
            lastBuyPrice: lastPrice(t),
            buys: 1,
            totalCost: size,
            bestValue: 0n,
            probe,
          });
        }
      }
    }

    // ---- pyramid: add into strength only ------------------------------------
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const h = held.get(mint);
      if (h === undefined || h.buys >= MAX_BUYS_PER_MINT || h.probe) continue;
      const t = tapes.get(mint);
      if (t === undefined) continue;
      if (!buyPressureOk(t, true)) continue;
      const px = lastPrice(t);
      if (px === 0n || h.lastBuyPrice === 0n) continue;
      if (px < h.lastBuyPrice) continue; // only add while price >= last buy
      if (h.totalCost + ADD_BUY_LAMPORTS > MAX_STAKE_PER_MINT) continue;
      const cap = state.maxBuyLamports(mint);
      const free = state.freeCashLamports();
      let size = ADD_BUY_LAMPORTS;
      if (size > cap) size = cap;
      if (size > free - state.txFeeLamports()) size = free - state.txFeeLamports();
      if (size <= 0n) continue;
      if (
        push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS })
      ) {
        h.buys += 1;
        h.lastBuySlot = slot;
        h.lastBuyPrice = px;
        h.totalCost += size;
      }
    }

    return orders;
  },
});
