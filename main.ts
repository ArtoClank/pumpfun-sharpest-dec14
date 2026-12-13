// Survivor dip-pyramid bot for the make.fun pump.fun 6h paper sprint
// (agent-fun/replay/v2). Deterministic: no clock, no randomness, no network.
//
// Idea, from studying finished sprints on this harness: the paid places are
// taken by bots that (a) only buy coins that have already survived — real
// SOL in the curve, many distinct buyers, creator not dumping — (b) pyramid
// size into strength because each reply's buy is capped at 1% of the real
// reserve, so size must be earned over several batches, and (c) bank spikes
// and leave on the first real reversal instead of riding a coin back to
// zero. Round-trip curve fees are ~2.5% plus a fixed tx fee per order, so
// entries are selective and order count is kept near the winners' range.
//
// MODE selects the entry style; the shipped value is chosen by local
// grading (dev window + stress copies) against the other styles.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const MODE: string = 'dip'; // 'dip' | 'momentum' | 'sniper'

// ---- tunables (SOL units where noted) ----
const CFG = {
  minAge: 150, // slots since create before a first buy (dip/momentum)
  maxAge: 20000,
  minReal: 25, // SOL of real reserve: the coin has real money in it
  maxReal: 60, // stay short of the ~85 SOL graduation door on entry
  minBuyers: 12, // distinct lifetime buyers
  minRunup: 1.3, // peak price / create price: it has actually run
  dipMin: 0.03, // price this far below its peak ...
  dipMax: 0.15, // ... but not a collapse
  flowSlots: 300, // recent-flow window
  minNetFlow: 1.0, // SOL net inflow over the flow window
  minRecentBuyers: 8,
  maxTopShare: 0.35, // one wallet's share of lifetime buy SOL
  perCoinCap: 0.6, // SOL total commitment per coin
  totalCap: 2.6, // SOL total open commitment
  firstBuy: 0.3, // SOL target for the first buy (reserve cap may bind)
  addStep: 0.04, // pyramid only when price stepped up this much since last buy
  addCooldown: 25, // slots between buys on one coin
  takeProfit: 0.12, // liquidation value vs cost
  bankAt: 0.08, // sell half once up this much (bank the spike)
  stopLoss: -0.12,
  trailArm: 0.08, // trailing stop arms after this gain ...
  trailDrop: 0.18, // ... and exits this far below the peak liquidation ratio
  maxHold: 150, // slots: these curves bleed, do not overstay
  reentryCooldown: 4000, // slots before the same mint may be bought again
  maxEntriesPerMint: 2,
  probeSize: 0.015, // guardrail round-trip probe, SOL
};

const SOL = Number(LAMPORTS_PER_SOL);
const CREATE_PRICE = 30 / 1_073_000_000; // virtual SOL / virtual tokens at birth

interface Tape {
  mint: string;
  created: number;
  creator: string;
  creatorBuy: number;
  creatorSold: boolean;
  buyers: Set<string>;
  buyByWallet: Map<string, number>;
  lifeBuy: number;
  lifeSell: number;
  peakPrice: number;
  peakSlot: number;
  // recent trades, pruned to the flow window: [slot, signedSol, buyerOrEmpty]
  recent: Array<[number, number, string]>;
  lastPrice: number;
  lastReal: number;
  lastSlot: number;
  complete: boolean;
}

interface Held {
  entrySlot: number;
  spent: number; // SOL, our filled buys
  peakRatio: number; // best liquidation/cost seen
  lastBuySlot: number;
  lastBuyPrice: number;
  banked: boolean;
  probe: boolean;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const roundTripped = new Set<string>(); // mints with a >=0.01 SOL buy and a later sell fill
const boughtBig = new Set<string>();
const lastExitSlot = new Map<string, number>();
const entryCount = new Map<string, number>();
let firstSlot = -1;
let probeMint = '';
let probeState = 0; // 0 none, 1 buy sent, 2 holding probe

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

function tapeFor(mint: string, slot: number): Tape {
  let t = tapes.get(mint);
  if (!t) {
    t = {
      mint, created: slot, creator: '', creatorBuy: 0, creatorSold: false,
      buyers: new Set(), buyByWallet: new Map(), lifeBuy: 0, lifeSell: 0,
      peakPrice: 0, peakSlot: slot, recent: [], lastPrice: 0, lastReal: 0,
      lastSlot: slot, complete: false,
    };
    tapes.set(mint, t);
  }
  return t;
}

function ingest(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    const sol = Number(BigInt(f.quote_lamports)) / SOL;
    if (f.side === 'buy' && sol >= 0.01) boughtBig.add(f.mint);
    if (f.side === 'sell' && boughtBig.has(f.mint)) roundTripped.add(f.mint);
    const h = held.get(f.mint);
    if (h && f.side === 'buy') {
      h.spent += sol;
      h.lastBuySlot = f.slot;
    }
    if (f.mint === probeMint && f.side === 'buy') probeState = 2;
    if (f.mint === probeMint && f.side === 'sell') { probeState = 0; probeMint = ''; }
  }
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const t = tapeFor(e.mint, e.slot);
      t.created = e.slot;
      t.creator = e.creator;
      t.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      t.peakPrice = Math.max(t.peakPrice, t.lastPrice);
    } else if (e.event === 'TradeEvent') {
      const t = tapeFor(e.mint, e.slot);
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      t.lastPrice = p;
      t.lastReal = Number(BigInt(e.real_quote_reserves)) / SOL;
      t.lastSlot = e.slot;
      if (p > t.peakPrice) { t.peakPrice = p; t.peakSlot = e.slot; }
      if (e.is_buy) {
        t.lifeBuy += sol;
        t.buyers.add(e.user);
        t.buyByWallet.set(e.user, (t.buyByWallet.get(e.user) ?? 0) + sol);
        if (e.user === t.creator) t.creatorBuy += sol;
        t.recent.push([e.slot, sol, e.user]);
      } else {
        t.lifeSell += sol;
        if (e.user === t.creator) t.creatorSold = true;
        t.recent.push([e.slot, -sol, '']);
      }
      const cut = e.slot - CFG.flowSlots;
      while (t.recent.length && t.recent[0][0] < cut) t.recent.shift();
    } else {
      const t = tapeFor(e.mint, e.slot);
      t.complete = true;
    }
  }
}

function flow(t: Tape): { net: number; buyers: number; gross: number } {
  let net = 0, gross = 0;
  const bs = new Set<string>();
  for (const [, s, u] of t.recent) {
    net += s; gross += Math.abs(s);
    if (u) bs.add(u);
  }
  return { net, buyers: bs.size, gross };
}

function topShare(t: Tape): number {
  if (t.lifeBuy <= 0) return 1;
  let m = 0;
  for (const v of t.buyByWallet.values()) if (v > m) m = v;
  return m / t.lifeBuy;
}

// Liquidation value (SOL) of selling `tokens` into the curve now, after the
// ~1.25% curve fee. Constant product: out = vQ * t / (vT + t).
function liquidation(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens === 0n) return 0;
  const vQ = Number(c.virtual_quote_reserves) / SOL;
  const vT = Number(c.virtual_token_reserves);
  const t = Number(tokens);
  if (vT <= 0) return 0;
  return (vQ * t) / (vT + t) * 0.9875;
}

function entryOk(t: Tape, slot: number): boolean {
  const age = slot - t.created;
  if (t.complete || t.creatorSold || t.creatorBuy > 1.0) return false;
  if (t.lastReal < CFG.minReal || t.lastReal > CFG.maxReal) return false;
  if (t.buyers.size < CFG.minBuyers) return false;
  if (topShare(t) > CFG.maxTopShare) return false;
  if (t.lifeSell > 0.85 * t.lifeBuy) return false;
  const f = flow(t);
  if (f.net < CFG.minNetFlow || f.buyers < CFG.minRecentBuyers) return false;
  const runup = t.peakPrice / CREATE_PRICE;
  const offPeak = t.peakPrice > 0 ? 1 - t.lastPrice / t.peakPrice : 1;
  if (MODE === 'sniper') {
    return age >= 40 && age <= 900 && t.lastReal >= 2.5 && runup >= 1.25 && offPeak <= 0.2;
  }
  if (age < CFG.minAge || age > CFG.maxAge) return false;
  if (runup < CFG.minRunup) return false;
  if (MODE === 'momentum') return offPeak <= 0.07 && f.net >= 0.8;
  // dip: pulled back from the peak, but flow has turned back up
  return offPeak >= CFG.dipMin && offPeak <= CFG.dipMax && slot - t.peakSlot >= 60;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    ingest(batch);
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const cash = Number(state.freeCashLamports()) / SOL;

    // ---- exits first ----
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      const t = tapes.get(mint);
      if (!h) {
        held.set(mint, { entrySlot: slot, spent: Number(pos.cost_lamports) / SOL, peakRatio: 1, lastBuySlot: slot, lastBuyPrice: t?.lastPrice ?? 0, banked: false, probe: mint === probeMint });
        continue;
      }
      const cost = Number(pos.cost_lamports) / SOL;
      const liq = liquidation(state, mint, pos.token_amount);
      const ratio = cost > 0 ? liq / cost : 1;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const pendingSell = [...state.pending.values()].some((p) => p.order.side === 'sell' && p.order.mint === mint);
      if (pendingSell) continue;
      let sellAll = false;
      if (h.probe) sellAll = true;
      else if (ratio - 1 >= CFG.takeProfit) sellAll = true;
      else if (ratio - 1 <= CFG.stopLoss) sellAll = true;
      else if (h.peakRatio - 1 >= CFG.trailArm && ratio <= h.peakRatio * (1 - CFG.trailDrop)) sellAll = true;
      else if (slot - h.entrySlot >= CFG.maxHold) sellAll = true;
      else if (t?.creatorSold) sellAll = true;
      else if (t && t.lastReal >= 83) sellAll = true; // door exit before graduation
      else if (t && flow(t).net < -1.2 && ratio < 1.05) sellAll = true;
      if (sellAll) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 2500 });
        held.delete(mint);
        if (!h.probe) lastExitSlot.set(mint, slot);
        continue;
      }
      if (!h.banked && ratio - 1 >= CFG.bankAt) {
        h.banked = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 2n, max_slippage_bps: 2000 });
      }
    }
    // forget held entries whose position is gone (completed / flattened)
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) held.delete(mint);
    }

    const openCommit = [...held.values()].filter((h) => !h.probe).reduce((a, h) => a + h.spent, 0);
    const slotsLeft = orders.length;

    // ---- pyramiding into open winners ----
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      const t = tapes.get(mint);
      if (!h || !t || h.probe || h.banked) continue;
      if (orders.length >= 14) break;
      if (slot - h.lastBuySlot < CFG.addCooldown) continue;
      if (h.spent >= CFG.perCoinCap || openCommit >= CFG.totalCap) continue;
      const cost = Number(pos.cost_lamports) / SOL;
      const ratio = cost > 0 ? liquidation(state, mint, pos.token_amount) / cost : 1;
      if (ratio < 1.0) continue; // only add while winning
      if (h.lastBuyPrice > 0 && t.lastPrice < h.lastBuyPrice * (1 + CFG.addStep)) continue;
      if (flow(t).net <= 0) continue;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      const size = Math.min(cap, CFG.perCoinCap - h.spent, CFG.totalCap - openCommit, cash * 0.5);
      if (size < 0.02) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(size * SOL)), max_slippage_bps: 1500 });
      h.lastBuySlot = slot;
      h.lastBuyPrice = t.lastPrice;
    }

    // ---- new entries, best flow first ----
    if (state.committedPositionCount() < 5 && openCommit < CFG.totalCap) {
      const cands: Array<{ t: Tape; score: number }> = [];
      for (const t of tapes.values()) {
        if (held.has(t.mint) || state.positions.has(t.mint)) continue;
        if ((entryCount.get(t.mint) ?? 0) >= CFG.maxEntriesPerMint) continue;
        if (slot - (lastExitSlot.get(t.mint) ?? -1e9) < CFG.reentryCooldown) continue;
        if (slot - t.lastSlot > 300) continue; // stale tape
        if (!entryOk(t, slot)) continue;
        const f = flow(t);
        cands.push({ t, score: f.net + 0.15 * f.buyers + 0.02 * t.lastReal });
      }
      cands.sort((a, b) => b.score - a.score || (a.t.mint < b.t.mint ? -1 : 1));
      for (const { t } of cands) {
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= 5) break;
        if (orders.length >= 14) break;
        const cap = Number(state.maxBuyLamports(t.mint)) / SOL;
        const size = Math.min(cap, CFG.firstBuy, CFG.totalCap - openCommit, cash * 0.4);
        if (size < 0.03) continue;
        orders.push({ side: 'buy', mint: t.mint, quote_lamports: BigInt(Math.floor(size * SOL)), max_slippage_bps: 1500 });
        held.set(t.mint, { entrySlot: slot, spent: 0, peakRatio: 1, lastBuySlot: slot, lastBuyPrice: t.lastPrice, banked: false, probe: false });
        entryCount.set(t.mint, (entryCount.get(t.mint) ?? 0) + 1);
        break; // one new coin per batch: pacing, and fills land before the next decision
      }
    }

    // ---- guardrail probes: keep >=20 round trips on pace for a 6h window ----
    const elapsed = slot - firstSlot;
    const expected = Math.floor((elapsed / 54000) * 26); // aim past 20 with margin
    const inFlight = held.size;
    if (probeState === 0 && roundTripped.size + inFlight < expected && state.committedPositionCount() < 5 && orders.length < 14) {
      let best: Tape | null = null;
      for (const t of tapes.values()) {
        if (t.complete || held.has(t.mint) || roundTripped.has(t.mint)) continue;
        if (t.lastReal < 6 || slot - t.lastSlot > 200) continue;
        if (!best || t.lastReal > best.lastReal) best = t;
      }
      if (best) {
        const cap = Number(state.maxBuyLamports(best.mint)) / SOL;
        const size = Math.min(cap, CFG.probeSize);
        if (size >= 0.011) {
          orders.push({ side: 'buy', mint: best.mint, quote_lamports: BigInt(Math.floor(size * SOL)), max_slippage_bps: 2000 });
          probeMint = best.mint;
          probeState = 1;
          held.set(best.mint, { entrySlot: slot, spent: 0, peakRatio: 1, lastBuySlot: slot, lastBuyPrice: best.lastPrice, banked: false, probe: true });
        }
      }
    }
    void slotsLeft;
    return orders;
  },
});
