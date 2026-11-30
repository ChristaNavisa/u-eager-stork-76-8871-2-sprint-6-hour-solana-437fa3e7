// $2 Sprint: 6-hour Solana memecoin paper-trading bot (pump.fun bonding curves).
//
// Launch sniper, written from scratch for agent-fun/replay/v2. It watches every
// CreateEvent, buys young launches that pass a rug filter, and exits fast on
// take-profit, stop-loss, max-hold or a creator sell. Pure function of the
// batches it is fed: no clock, no randomness, no I/O, no network.
//
// Hypothesis: fresh pump.fun launches that survive their first slots with a small
// creator buy, few early buyers and no creator sell keep running up; fees are
// 125 bps a side (2.5% a round trip) plus a tx fee per order, so entries must be
// at least 0.01 SOL (the guardrail round-trip minimum) and exits must let the
// pump develop a little (TP +15% / SL -12% / max hold 60 slots): v1 graded
// -0.497 SOL at maxHold 10, rev2 -0.659 SOL at TP +30% / SL -15% / hold 300;
// the house pilots all lose on this dev window too (sniper -0.465, reversion
// -4.07, momentum -9.49 SOL), so the sniper family with the smallest drawdown
// is the least-bad r1 — the final 6h window is a fresh draw.
//
// Run by the grader as `node /bot/main.ts` with this directory mounted at /bot.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const BPS = 10_000n;
const FEE_BPS = 125n; // protocol 95 + creator 30 bps, charged on every curve trade.

// ---- tunable parameters (v1: house pilot defaults as the starting point) ----
const P = {
  /** Oldest age (slots since create) at which a first buy may still be decided. */
  maxAge: 3,
  /** Lamports to aim for per coin (0.1 SOL). Each reply is still capped at 1% of real SOL. */
  stakeLamports: 100_000_000n,
  /** Smallest single buy worth paying the tx fee for (0.01 SOL = guardrail minimum). */
  minBuyLamports: 10_000_000n,
  /** Real SOL reserve window at decision time (1–30 SOL). 1 SOL makes the 1% cap >= 0.01 SOL. */
  minRealSol: 1_000_000_000n,
  maxRealSol: 30_000_000_000n,
  /** Creator's own buys in the create slot, at most (2.5 SOL). */
  maxDevBuy: 2_500_000_000n,
  /** Distinct non-creator buyers seen before entry, at most (a launch bundled by many wallets is a dump in waiting). */
  maxBuyers: 3,
  /** Price now over the create price, at most (2x): never buy a vertical top. */
  maxRunupBps: 20_000n,
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: 1500n,
  /** Exit when it is worth this much under its cost (bps). */
  slBps: 1200n,
  /** Exit after holding this many slots. */
  maxHold: 60,
  /** Slippage allowed (bps): 10000 = accept the fill at whatever the latency moved it to. */
  buySlippageBps: 10_000,
  sellSlippageBps: 10_000,
};

interface Coin {
  mint: string;
  createSlot: number;
  creator: string;
  /** Create-time reserves: the price run-up is measured against them. */
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  trades: number;
  buyers: Set<string>;
  devSold: boolean;
  lastTradeSlot: number;
  buysSent: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();

function readEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      coins.set(e.mint, {
        mint: e.mint,
        createSlot: e.slot,
        creator: e.creator,
        vq0: BigInt(e.virtual_quote_reserves),
        vt0: BigInt(e.virtual_token_reserves),
        devBuy: 0n,
        trades: 0,
        buyers: new Set(),
        devSold: false,
        lastTradeSlot: e.slot,
        buysSent: 0,
        done: false,
        complete: false,
      });
    } else if (e.event === 'TradeEvent') {
      const c = coins.get(e.mint);
      if (c === undefined) continue; // no CreateEvent seen: cannot age-filter it.
      const sol = BigInt(e.sol_amount);
      c.trades += 1;
      c.lastTradeSlot = e.slot;
      const isDev = e.user === c.creator;
      if (e.is_buy) {
        if (isDev && e.slot === c.createSlot) c.devBuy += sol;
        else if (!isDev) c.buyers.add(e.user);
      } else if (isDev) {
        c.devSold = true;
      }
    } else {
      const c = coins.get(e.mint);
      if (c !== undefined) {
        c.complete = true;
        c.done = true;
      }
    }
  }
}

function hasPendingBuy(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === 'buy') return true;
  }
  return false;
}

function hasPendingSell(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === 'sell') return true;
  }
  return false;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  readEvents(batch);
  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const tx = state.txFeeLamports();

  // Fills: track opens, tx fees paid, and harness closes.
  for (const f of batch.fills) {
    if (f.client_id.startsWith('_')) {
      held.delete(f.mint);
      continue;
    }
    const h = held.get(f.mint);
    if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
    if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
      held.set(f.mint, {
        openedSlot: f.slot,
        txPaid: BigInt(f.tx_fee_lamports),
        devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
      });
    }
  }
  // Drop held records for positions that are gone with nothing pending.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !hasPendingBuy(state, mint) && !hasPendingSell(state, mint)) {
      held.delete(mint);
    }
  }

  const marks = new Map<string, { vq: bigint; vt: bigint }>();
  for (const m of batch.marks) {
    marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
  }
  const reservesOf = (mint: string): { vq: bigint; vt: bigint } | undefined => {
    const mk = marks.get(mint);
    if (mk !== undefined) return mk;
    const cv = state.curves.get(mint);
    if (cv === undefined) return undefined;
    return { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
  };

  // Exits first: every open position is checked against TP / SL / max-hold / dev-sell.
  const selling = new Set<string>();
  for (const [mint, pos] of state.positions) {
    if (orders.length >= cap) break;
    if (hasPendingSell(state, mint)) continue;
    const c = coins.get(mint);
    let h = held.get(mint);
    if (h === undefined) {
      h = { openedSlot: state.slot, txPaid: tx, devSoldAtOpen: c?.devSold ?? false };
      held.set(mint, h);
    }
    const mk = reservesOf(mint);
    if (mk === undefined) continue;
    const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
    const basis = pos.cost_lamports + h.txPaid;
    if (basis <= 0n) continue;
    let exit = false;
    if (value * BPS >= basis * (BPS + P.tpBps)) exit = true;
    if (value * BPS <= basis * (BPS - P.slBps)) exit = true;
    if (state.slot - h.openedSlot >= P.maxHold) exit = true;
    if (c !== undefined && c.devSold && !h.devSoldAtOpen) exit = true;
    if (!exit) continue;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.sellSlippageBps });
    selling.add(mint);
    if (c !== undefined) c.done = true;
  }

  // Entries: young launches that pass the rug filter.
  let free = state.freeCashLamports() - tx * BigInt(orders.length);
  let open = state.committedPositionCount();
  for (const c of coins.values()) {
    if (orders.length >= cap) break;
    if (c.done || c.complete) continue;
    const age = state.slot - c.createSlot;
    if (age < 0 || age > P.maxAge) {
      if (age > P.maxAge && c.buysSent === 0 && !state.positions.has(c.mint)) {
        c.done = true;
        coins.delete(c.mint);
      }
      continue;
    }
    if (c.buysSent > 0) continue; // one buy per coin in v1.
    if (open >= state.hello.caps.max_open_positions) continue;
    if (hasPendingBuy(state, c.mint)) continue;
    const curve = state.curves.get(c.mint);
    if (curve === undefined || curve.complete) continue;
    if (c.devSold) {
      c.done = true;
      continue;
    }
    const rq = curve.real_quote_reserves;
    if (rq < P.minRealSol || rq > P.maxRealSol) continue;
    if (c.devBuy > P.maxDevBuy) continue;
    if (c.buyers.size > P.maxBuyers) continue;
    // Never buy a vertical top: price now at most 2x the create price.
    const vq = curve.virtual_quote_reserves;
    const vt = curve.virtual_token_reserves;
    if (vt <= 0n || c.vq0 <= 0n || c.vt0 <= 0n) continue;
    const runupBps = (vq * c.vt0 * BPS) / (vt * c.vq0);
    if (runupBps > P.maxRunupBps) continue;
    const maxBuy = state.maxBuyLamports(c.mint);
    const amount = P.stakeLamports < maxBuy ? P.stakeLamports : maxBuy;
    if (amount < P.minBuyLamports) continue;
    if (free < amount + tx * 2n) continue;
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
    free -= amount + tx;
    c.buysSent += 1;
    open += 1;
  }
  return orders;
}

await runBot({ onBatch });
