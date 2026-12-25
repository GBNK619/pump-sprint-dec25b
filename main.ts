// Pump Sprint Dec25b — a deterministic, paper-only pump.fun bonding-curve bot
// for the make.fun house replay harness (agent-fun/replay/v2).
//
// Core rule of this entry: REAL quote reserves are the only liquidity signal.
// Virtual reserves are never read for entry, sizing, or exit decisions. On
// SOL-quoted pump.fun curves virtual_quote = real_quote + 30 SOL exactly, so
// the curve price ratio since entry is recoverable from real reserves alone:
//
//     priceRatio ~= ((30 + realNow) / (30 + realAtEntry))^2
//
// (constant-product curve: price grows with the square of quote reserves).
// That estimate drives take-profit, trailing, and stop exits without ever
// trusting the virtual band, which flatters thin curves by construction.
//
// No clock, no randomness, no network, no keys: decisions are a pure function
// of the batches the harness delivers, so two executions agree byte for byte.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ config

const SOL = Number(LAMPORTS_PER_SOL); // 1e9, for float conversions only

const CFG = {
  // Entry band on REAL quote reserves (SOL). Below ~2 SOL the 1%-of-real-
  // reserve order cap starves stakes under the 0.01 SOL round-trip floor and
  // exit liquidity is fictional; above ~30 SOL the easy curve move is done
  // and the bot would be buying other people's exit.
  realMinSol: 3,
  realMaxSol: 22,
  realSweetLowSol: 4, // scoring sweet spot, not a hard gate
  realSweetHighSol: 16,

  // Participation gates: broad, recent, buy-led flow only.
  minBuys: 18,
  minDistinctBuyers: 10,
  maxTradesSeen: 160, // older curves are someone else's trade
  maxAgeSlots: 30_000, // young curves only (when the create slot is known)
  recentWindow: 24, // trades in the rolling flow window
  minRecentBuyShare: 0.68,
  minRecentNetFlowSol: 0.4, // buys minus sells inside the window
  maxDrawdownFromPeakReal: 0.3, // skip curves already draining from their peak

  // Sizing: small, capped, and always inside the harness order cap.
  stakeBaseSol: 0.025,
  stakeStrongSol: 0.045,
  stakeRelaxedSol: 0.02, // guardrail-relaxation tiers trade minimum size
  stakeBrakeSol: 0.015, // drawdown-brake size
  stakeFloorSol: 0.012, // safely above the 0.01 SOL round-trip minimum
  maxBuyCapUse: 0.92, // fraction of state.maxBuyLamports we may spend
  maxEntriesPerMint: 2,
  reentryCooldownSlots: 8_000,
  maxTotalBuys: 60, // fee brake: every round trip pays ~1.25% x2 + tx fees
  maxTotalSpendSol: 4,
  cashFloorSol: 1, // never plan to spend the account below this

  // Exits, on the real-reserve price ratio defined above.
  takeProfitRatio: 1.14,
  trailArmRatio: 1.08,
  trailGiveback: 0.95, // exit if ratio falls to 95% of its peak once armed
  stopRatio: 0.92,
  timeStopSlots: 3_000, // exit a position that has not worked by then...
  timeStopMaxRatio: 1.03, // ...unless it is clearly working
  hardTimeStopSlots: 6_000,
  staleSlots: 1_500, // no trades on the curve: liquidity is gone, leave
  drainFraction: 0.55, // real reserves below 55% of entry: leave now
  drainFloorSol: 1.2,
  sellDominanceShare: 0.75, // recent window mostly sells and we are not up
  sellDominanceMaxRatio: 1.02,

  // Drawdown brake on estimated equity (cash + marked positions).
  brakeSoftDrawdown: 0.04, // shrink stakes
  brakeHardDrawdown: 0.08, // stop new entries (guardrail tiers excepted)

  buySlippageBps: 600,
  sellSlippageBps: 800,
  maxOrdersPerReply: 8, // harness allows 16; we never need more
} as const;

// ------------------------------------------------------------- per-mint book

interface RecentTrade {
  slot: number;
  isBuy: boolean;
  quoteSol: number;
}

interface MintBook {
  mint: string;
  creator: string | null;
  createdSlot: number | null;
  firstSeenSlot: number;
  lastTradeSlot: number;
  buys: number;
  sells: number;
  buyers: Set<string>;
  recent: RecentTrade[];
  peakRealSol: number;
  lastRealSol: number;
  creatorSoldSlot: number | null;
  entries: number;
  lastExitSlot: number | null;
}

interface PositionMeta {
  entrySlot: number;
  entryRealSol: number;
  stakeSol: number;
  peakRatio: number;
  exitSent: boolean;
}

// ------------------------------------------------------------------- state

const books = new Map<string, MintBook>();
const meta = new Map<string, PositionMeta>();
const pendingBuyMints = new Set<string>();
const boughtAtLeastMin = new Set<string>(); // filled buys >= 0.01 SOL
const completedRoundTrips = new Set<string>(); // ...that later sold
let firstSlot: number | null = null;
let totalBuys = 0;
let totalSpendSol = 0;
let peakEquitySol = 0;
let orderSeq = 0;

function bookFor(mint: string, slot: number): MintBook {
  let b = books.get(mint);
  if (b === undefined) {
    b = {
      mint,
      creator: null,
      createdSlot: null,
      firstSeenSlot: slot,
      lastTradeSlot: slot,
      buys: 0,
      sells: 0,
      buyers: new Set<string>(),
      recent: [],
      peakRealSol: 0,
      lastRealSol: 0,
      creatorSoldSlot: null,
      entries: 0,
      lastExitSlot: null,
    };
    books.set(mint, b);
  }
  return b;
}

/** Price ratio since entry from REAL quote reserves only (see header).
 *  VIRTUAL_QUOTE_OFFSET_SOL is the curve identity virtual = real + 30 SOL;
 *  it is a constant of the curve, never a read of the virtual reserve fields. */
const VIRTUAL_QUOTE_OFFSET_SOL = 30;

function priceRatio(realNowSol: number, realAtEntrySol: number): number {
  const now = VIRTUAL_QUOTE_OFFSET_SOL + realNowSol;
  const entry = VIRTUAL_QUOTE_OFFSET_SOL + realAtEntrySol;
  return (now / entry) * (now / entry);
}

function recentStats(b: MintBook): { buyShare: number; netFlowSol: number; count: number } {
  let buys = 0;
  let net = 0;
  for (const t of b.recent) {
    if (t.isBuy) {
      buys += 1;
      net += t.quoteSol;
    } else {
      net -= t.quoteSol;
    }
  }
  const count = b.recent.length;
  return { buyShare: count === 0 ? 0 : buys / count, netFlowSol: net, count };
}

/** Estimated equity: cash plus positions marked at the real-reserve ratio,
 *  haircut for the exit fee. Used only for the drawdown brake. */
function estimatedEquitySol(state: BotState): number {
  let equity = Number(state.cash) / SOL;
  for (const [mint, holding] of state.positions) {
    const m = meta.get(mint);
    const curve = state.curves.get(mint);
    const costSol = Number(holding.cost_lamports) / SOL;
    if (m === undefined || curve === undefined) {
      equity += costSol;
    } else {
      const realNow = Number(curve.real_quote_reserves) / SOL;
      equity += costSol * priceRatio(realNow, m.entryRealSol) * 0.975;
    }
  }
  return equity;
}

// ------------------------------------------------------------ batch intake

function ingest(state: BotState, batch: Batch): Set<string> {
  const touched = new Set<string>();
  if (firstSlot === null) firstSlot = batch.slot;

  for (const fill of batch.fills) {
    if (fill.side === 'buy') {
      pendingBuyMints.delete(fill.mint);
      if (fill.status === 'filled') {
        const spentSol = Number(BigInt(fill.quote_lamports)) / SOL;
        if (spentSol >= 0.01) boughtAtLeastMin.add(fill.mint);
        if (!meta.has(fill.mint)) {
          const curve = state.curves.get(fill.mint);
          meta.set(fill.mint, {
            entrySlot: fill.decided_slot,
            entryRealSol: curve === undefined ? 0 : Number(curve.real_quote_reserves) / SOL,
            stakeSol: spentSol,
            peakRatio: 1,
            exitSent: false,
          });
        }
      } else {
        // Rejected/failed buy: forget the optimistic meta if we hold nothing.
        if (!state.positions.has(fill.mint)) meta.delete(fill.mint);
      }
    } else if (fill.status === 'filled') {
      if (boughtAtLeastMin.has(fill.mint)) completedRoundTrips.add(fill.mint);
      const b = books.get(fill.mint);
      if (b !== undefined) b.lastExitSlot = fill.slot;
      if (!state.positions.has(fill.mint)) meta.delete(fill.mint);
    } else {
      const m = meta.get(fill.mint);
      if (m !== undefined) m.exitSent = false; // sell did not happen; retry logic
    }
  }

  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const b = bookFor(e.mint, e.slot);
      b.creator = e.creator;
      b.createdSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const b = bookFor(e.mint, e.slot);
      if (b.creator === null) b.creator = e.creator;
      b.lastTradeSlot = e.slot;
      const realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
      b.lastRealSol = realSol;
      if (realSol > b.peakRealSol) b.peakRealSol = realSol;
      const quoteSol = Number(BigInt(e.quote_amount)) / SOL;
      if (e.is_buy) {
        b.buys += 1;
        if (b.buyers.size < 256) b.buyers.add(e.user);
      } else {
        b.sells += 1;
        if (b.creator !== null && e.user === b.creator && b.creatorSoldSlot === null) {
          b.creatorSoldSlot = e.slot;
        }
      }
      b.recent.push({ slot: e.slot, isBuy: e.is_buy, quoteSol });
      if (b.recent.length > CFG.recentWindow) b.recent.shift();
      touched.add(e.mint);
    }
  }
  return touched;
}

// ------------------------------------------------------------------- exits

function exitOrders(state: BotState, slot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  // Deterministic order: oldest position first, mint as tie-break.
  const held = [...state.positions.keys()].sort((a, b) => {
    const ea = meta.get(a)?.entrySlot ?? 0;
    const eb = meta.get(b)?.entrySlot ?? 0;
    return ea - eb || (a < b ? -1 : 1);
  });

  for (const mint of held) {
    if (orders.length >= CFG.maxOrdersPerReply) break;
    const holding = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (holding === undefined || curve === undefined || curve.complete) continue;
    let m = meta.get(mint);
    if (m === undefined) {
      m = {
        entrySlot: slot,
        entryRealSol: Number(curve.real_quote_reserves) / SOL,
        stakeSol: Number(holding.cost_lamports) / SOL,
        peakRatio: 1,
        exitSent: false,
      };
      meta.set(mint, m);
    }
    if (m.exitSent) continue;

    const realNow = Number(curve.real_quote_reserves) / SOL;
    const ratio = priceRatio(realNow, m.entryRealSol);
    if (ratio > m.peakRatio) m.peakRatio = ratio;
    const heldSlots = slot - m.entrySlot;
    const b = books.get(mint);
    const stats = b === undefined ? null : recentStats(b);

    const reasons: boolean[] = [
      ratio >= CFG.takeProfitRatio,
      m.peakRatio >= CFG.trailArmRatio && ratio <= m.peakRatio * CFG.trailGiveback,
      ratio <= CFG.stopRatio,
      heldSlots >= CFG.hardTimeStopSlots,
      heldSlots >= CFG.timeStopSlots && ratio < CFG.timeStopMaxRatio,
      b !== undefined && slot - b.lastTradeSlot >= CFG.staleSlots,
      realNow < CFG.drainFloorSol || realNow < m.entryRealSol * CFG.drainFraction,
      b !== undefined && b.creatorSoldSlot !== null && b.creatorSoldSlot >= m.entrySlot,
      stats !== null &&
        stats.count >= 12 &&
        stats.buyShare <= 1 - CFG.sellDominanceShare &&
        ratio < CFG.sellDominanceMaxRatio,
    ];
    if (!reasons.some(Boolean)) continue;

    m.exitSent = true;
    orderSeq += 1;
    orders.push({
      side: 'sell',
      client_id: `x${orderSeq}`,
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps: CFG.sellSlippageBps,
    });
  }
  return orders;
}

// ------------------------------------------------------------------ entries

/** Guardrail pace: distinct round trips still needed vs slots elapsed.
 *  Tier 0 = full selectivity; higher tiers relax gates (never the real-quote
 *  floor or the creator-sell veto) so the 20-mint minimum stays reachable. */
function relaxationTier(slot: number): number {
  const elapsed = firstSlot === null ? 0 : slot - firstSlot;
  const inFlight = [...boughtAtLeastMin].filter((m) => !completedRoundTrips.has(m)).length;
  const have = completedRoundTrips.size + inFlight;
  if (have >= 22) return 0;
  if (elapsed > 260_000 && have < 20) return 3;
  if (elapsed > 180_000 && have < 14) return 2;
  if (elapsed > 100_000 && have < 8) return 1;
  return 0;
}

interface Candidate {
  mint: string;
  score: number;
  realSol: number;
}

function scoreCandidate(b: MintBook, slot: number, tier: number): Candidate | null {
  const realSol = b.lastRealSol;
  const realMin = tier >= 2 ? 1.5 : CFG.realMinSol;
  const realMax = tier >= 2 ? 45 : CFG.realMaxSol;
  if (realSol < realMin || realSol > realMax) return null;
  if (b.creatorSoldSlot !== null) return null; // creator already heading out
  if (b.entries >= CFG.maxEntriesPerMint) return null;
  if (b.lastExitSlot !== null && slot - b.lastExitSlot < CFG.reentryCooldownSlots) return null;
  // Prefer fresh mints while the distinct-mint guardrail is unmet.
  if (completedRoundTrips.has(b.mint) && completedRoundTrips.size < 25) return null;

  const minBuys = tier >= 3 ? 5 : tier >= 1 ? 8 : CFG.minBuys;
  const minBuyers = tier >= 3 ? 3 : tier >= 1 ? 5 : CFG.minDistinctBuyers;
  if (b.buys < minBuys || b.buyers.size < minBuyers) return null;
  if (tier === 0 && b.buys + b.sells > CFG.maxTradesSeen) return null;
  if (tier <= 1 && b.createdSlot !== null && slot - b.createdSlot > CFG.maxAgeSlots) return null;
  if (b.peakRealSol > 0 && realSol < b.peakRealSol * (1 - CFG.maxDrawdownFromPeakReal)) return null;

  const stats = recentStats(b);
  const minShare = tier >= 3 ? 0.5 : tier >= 1 ? 0.55 : CFG.minRecentBuyShare;
  if (stats.count < 8 || stats.buyShare < minShare) return null;
  if (tier <= 1 && stats.netFlowSol < CFG.minRecentNetFlowSol) return null;
  // The very latest prints must not be a dump in progress.
  const last3 = b.recent.slice(-3);
  if (last3.length === 3 && last3.every((t) => !t.isBuy)) return null;

  // Score: recent buy dominance, breadth, net flow per unit of real
  // liquidity, and a mild preference for the middle of the real-quote band.
  const breadth = Math.min(b.buyers.size, 40) / 40;
  const flowIntensity = Math.min(Math.max(stats.netFlowSol, 0) / Math.max(realSol, 1), 0.5) * 2;
  const bandFit =
    realSol >= CFG.realSweetLowSol && realSol <= CFG.realSweetHighSol
      ? 1
      : realSol < CFG.realSweetLowSol
        ? realSol / CFG.realSweetLowSol
        : Math.max(0, 1 - (realSol - CFG.realSweetHighSol) / CFG.realSweetHighSol);
  const score = stats.buyShare * 2 + breadth + flowIntensity + bandFit;
  if (tier === 0 && score < 3.2) return null;
  return { mint: b.mint, score, realSol };
}

function entryOrders(
  state: BotState,
  slot: number,
  touched: Set<string>,
  slotsLeft: number,
): OrderInput[] {
  const orders: OrderInput[] = [];
  if (slotsLeft <= 0) return orders;
  if (totalBuys >= CFG.maxTotalBuys || totalSpendSol >= CFG.maxTotalSpendSol) return orders;

  const equity = estimatedEquitySol(state);
  if (equity > peakEquitySol) peakEquitySol = equity;
  const drawdown = peakEquitySol > 0 ? 1 - equity / peakEquitySol : 0;
  const tier = relaxationTier(slot);
  // Hard brake stops discretionary entries; guardrail tiers may still trade
  // minimum size, because missing the 20-mint bar ranks below every entry
  // that meets it — a worse outcome than a few minimum-size trades.
  if (drawdown >= CFG.brakeHardDrawdown && tier === 0) return orders;

  const maxOpen = state.hello.caps.max_open_positions;
  let committed = state.committedPositionCount();
  if (committed >= maxOpen) return orders;

  const candidates: Candidate[] = [];
  for (const mint of touched) {
    if (state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const b = books.get(mint);
    if (b === undefined) continue;
    const c = scoreCandidate(b, slot, tier);
    if (c !== null) candidates.push(c);
  }
  // Highest score first; mint string breaks ties so runs are identical.
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  let freeCashSol = Number(state.freeCashLamports()) / SOL;
  for (const c of candidates) {
    if (orders.length >= slotsLeft || committed >= maxOpen) break;
    if (totalBuys >= CFG.maxTotalBuys || totalSpendSol >= CFG.maxTotalSpendSol) break;

    let stakeSol =
      tier > 0
        ? CFG.stakeRelaxedSol
        : drawdown >= CFG.brakeSoftDrawdown
          ? CFG.stakeBrakeSol
          : c.score >= 3.6
            ? CFG.stakeStrongSol
            : CFG.stakeBaseSol;
    // Respect the harness cap: buys on one mint in one reply may spend at
    // most 1% of its REAL quote reserve. Never plan past 92% of that.
    const capSol = (Number(state.maxBuyLamports(c.mint)) / SOL) * CFG.maxBuyCapUse;
    stakeSol = Math.min(stakeSol, capSol, freeCashSol - CFG.cashFloorSol);
    if (stakeSol < CFG.stakeFloorSol) continue;

    const lamports = BigInt(Math.floor(stakeSol * SOL));
    if (lamports < 12_000_000n) continue;
    orderSeq += 1;
    orders.push({
      side: 'buy',
      client_id: `b${orderSeq}`,
      mint: c.mint,
      quote_lamports: lamports,
      max_slippage_bps: CFG.buySlippageBps,
    });
    pendingBuyMints.add(c.mint);
    const b = books.get(c.mint);
    if (b !== undefined) b.entries += 1;
    meta.set(c.mint, {
      entrySlot: slot,
      entryRealSol: c.realSol,
      stakeSol: Number(lamports) / SOL,
      peakRatio: 1,
      exitSent: false,
    });
    totalBuys += 1;
    totalSpendSol += Number(lamports) / SOL;
    freeCashSol -= Number(lamports) / SOL;
    committed += 1;
  }
  return orders;
}

// --------------------------------------------------------------------- main

await runBot({
  onBatch(state, batch) {
    const touched = ingest(state, batch);
    const exits = exitOrders(state, batch.slot);
    const entries = entryOrders(
      state,
      batch.slot,
      touched,
      CFG.maxOrdersPerReply - exits.length,
    );
    return [...exits, ...entries];
  },
});
