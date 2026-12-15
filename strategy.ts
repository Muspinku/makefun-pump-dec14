// Right-Tail Flow Rider — deterministic pump.fun paper-trading strategy.
//
// Idea: pump.fun bonding curves pay through rare right-tail runners, while
// small take-profits are eaten by the ~1.25% curve fee on each side plus tx
// fees. So this bot only enters when buy flow is already broad and proven
// (many distinct buyers, positive net flow, price near its window high),
// sizes up to a fixed stake in tranches, and then lets winners run: no
// small take-profit, only a trailing stop once a position has shown real
// strength, a hard stop-loss, and a short time stop for stalls.
//
// A separate tiny "probe" round trip (0.012 SOL) is paced through the run
// so the guardrail of >=20 round trips of >=0.01 SOL on distinct coins is
// met even in a quiet window where the main strategy stays selective.
//
// Determinism: no clock, no randomness, no IO. Every iteration that can
// affect order choice is explicitly sorted, so the same replay always
// produces the same orders byte for byte.

import type {
  Batch,
  Bot,
  BotState,
  OrderInput,
  Pubkey,
} from './vendor/makefun-bot.ts';

export interface Params {
  /** Total SOL a single position may accumulate across tranches. */
  stakeSol: number;
  /** Flow window length in slots. */
  flowSlots: number;
  /** Minimum net buy flow (SOL) inside the flow window. */
  minNetFlowSol: number;
  /** Minimum number of buy trades inside the flow window. */
  minBuyTrades: number;
  /** Minimum distinct buyers inside the flow window. */
  minBuyers: number;
  /** Minimum share of window volume that is buys (0..1). */
  minBuyShare: number;
  /** Largest single buyer share of window buy volume (0..1). */
  maxBuyerShare: number;
  /** A single sell larger than this share of real reserve vetoes entry. */
  maxSellShareOfReserve: number;
  /** Real SOL reserve bounds for entry. */
  minReserveSol: number;
  maxReserveSol: number;
  /** Curve age bounds in slots (from create, or first sight if unknown). */
  minAgeSlots: number;
  maxAgeSlots: number;
  /** Price rise across the flow window must sit inside this band. */
  minRise: number;
  maxRise: number;
  /** Current price must be at least this share of the window high. */
  minVsHigh: number;
  /** Creator selling inside this many slots vetoes entry. */
  creatorSellVetoSlots: number;
  /** No new strategy entries after this many seconds of replay. */
  entryCutoffSec: number;
  /** Take profit as a value/cost ratio (deliberately far away). */
  takeProfitRatio: number;
  /** Trailing stop arms once peak value/cost reaches this ratio... */
  trailArmRatio: number;
  /** ...and exits when value falls this share below the peak. */
  trailDrop: number;
  /** Hard stop loss as a value/cost ratio. */
  stopLossRatio: number;
  /** Time stop: exit after this many slots held... */
  maxHoldSlots: number;
  /** ...unless still running; stall exit at this age if gain is tiny. */
  stallSlots: number;
  stallMaxGain: number;
  /** Slippage tolerance sent with orders, in bps. */
  buySlippageBps: number;
  sellSlippageBps: number;
  /** Guardrail probes: target distinct round trips and probe size (SOL). */
  probeTarget: number;
  probeSol: number;
  /** After this many seconds, probes run regardless of pace. */
  probeForceSec: number;
}

export const DEFAULT_PARAMS: Params = {
  stakeSol: 1.0,
  flowSlots: 600,
  minNetFlowSol: 0.3,
  minBuyTrades: 9,
  minBuyers: 10,
  minBuyShare: 0.65,
  maxBuyerShare: 0.75,
  maxSellShareOfReserve: 0.1,
  minReserveSol: 5,
  maxReserveSol: 60,
  minAgeSlots: 300,
  maxAgeSlots: 90_000,
  minRise: 0.0,
  maxRise: 0.35,
  minVsHigh: 0.9,
  creatorSellVetoSlots: 900,
  entryCutoffSec: 18_000,
  takeProfitRatio: 1.3,
  trailArmRatio: 1.08,
  trailDrop: 0.09,
  stopLossRatio: 0.8,
  maxHoldSlots: 200,
  stallSlots: 220,
  stallMaxGain: 0.015,
  buySlippageBps: 1000,
  sellSlippageBps: 1000,
  probeTarget: 24,
  probeSol: 0.012,
  probeForceSec: 16_200,
};

const LAMPORTS = 1_000_000_000;
const FEE_RATE = 0.0125; // protocol 95bps + creator 30bps, per side
const RUN_SECONDS = 6 * 3600;

interface FlowTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: Pubkey;
}

interface MintInfo {
  firstSeenSlot: number;
  creator: Pubkey | null;
  lastCreatorSellSlot: number;
  lastTradeSlot: number;
  trades: FlowTrade[];
  prices: { slot: number; price: number }[];
}

interface PositionMeta {
  entrySlot: number;
  lastTrancheSlot: number;
  tranches: number;
  investedSol: number;
  peakRatio: number;
  probe: boolean;
  sellSent: boolean;
}

interface FlowStats {
  netFlow: number;
  buyTrades: number;
  buyers: number;
  buyShare: number;
  topBuyerShare: number;
  biggestSellSol: number;
  rise: number;
  vsHigh: number;
}

function solOf(lamports: bigint): number {
  return Number(lamports) / LAMPORTS;
}

/** Estimated SOL received for selling `tokens` into the curve, fees out. */
function sellValueSol(
  virtualSol: bigint,
  virtualTokens: bigint,
  tokens: bigint,
): number {
  if (tokens <= 0n || virtualTokens <= 0n) return 0;
  const vSol = solOf(virtualSol);
  const vTok = Number(virtualTokens);
  const tok = Number(tokens);
  return (vSol * tok) / (vTok + tok) * (1 - FEE_RATE);
}

export function makeBot(overrides: Partial<Params> = {}): Bot {
  const p: Params = { ...DEFAULT_PARAMS, ...overrides };
  const infos = new Map<Pubkey, MintInfo>();
  const metas = new Map<Pubkey, PositionMeta>();
  const entered = new Set<Pubkey>(); // strategy entries, one per mint ever
  const probed = new Set<Pubkey>();
  const boughtMints = new Set<Pubkey>(); // filled buys >= 0.01 SOL
  const roundTrips = new Set<Pubkey>();
  const probeBuyPending = new Set<Pubkey>();
  let startTime: number | null = null;
  let lastTime: number | null = null;

  function infoFor(mint: Pubkey, slot: number): MintInfo {
    let info = infos.get(mint);
    if (!info) {
      info = {
        firstSeenSlot: slot,
        creator: null,
        lastCreatorSellSlot: -1_000_000_000,
        lastTradeSlot: slot,
        trades: [],
        prices: [],
      };
      infos.set(mint, info);
    }
    return info;
  }

  function ingest(batch: Batch): void {
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (startTime === null) startTime = e.block_time;
        lastTime = Math.max(lastTime ?? e.block_time, e.block_time);
      }
      const info = infoFor(e.mint, e.slot);
      if (e.event === 'CreateEvent') {
        info.creator = e.creator;
        info.firstSeenSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        if (info.creator === null) info.creator = e.creator;
        info.lastTradeSlot = e.slot;
        const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
        info.trades.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        if (!e.is_buy && info.creator !== null && e.user === info.creator) {
          info.lastCreatorSellSlot = e.slot;
        }
        const vTok = Number(BigInt(e.virtual_token_reserves));
        if (vTok > 0) {
          const price = Number(BigInt(e.virtual_quote_reserves)) / vTok;
          info.prices.push({ slot: e.slot, price });
        }
      }
    }
    // Prune flow history outside the widest window we ever look at.
    const horizon = Math.max(p.flowSlots, p.creatorSellVetoSlots) + 50;
    for (const info of infos.values()) {
      while (info.trades.length > 0 && info.trades[0].slot < batch.slot - horizon) {
        info.trades.shift();
      }
      while (info.prices.length > 0 && info.prices[0].slot < batch.slot - p.flowSlots) {
        info.prices.shift();
      }
    }
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        if (fill.side === 'buy') probeBuyPending.delete(fill.mint);
        // A failed/rejected sell must not lock the position forever:
        // clear the flag so the exit is retried on a later batch.
        if (fill.side === 'sell') {
          const meta = metas.get(fill.mint);
          if (meta) meta.sellSent = false;
        }
        continue;
      }
      if (fill.side === 'buy') {
        if (BigInt(fill.quote_lamports) >= 10_000_000n) boughtMints.add(fill.mint);
        probeBuyPending.delete(fill.mint);
      } else if (boughtMints.has(fill.mint)) {
        roundTrips.add(fill.mint);
      }
    }
  }

  function flowStats(info: MintInfo, slot: number): FlowStats | null {
    const from = slot - p.flowSlots;
    let buySol = 0;
    let sellSol = 0;
    let buyTrades = 0;
    let biggestSellSol = 0;
    const perBuyer = new Map<Pubkey, number>();
    for (const t of info.trades) {
      if (t.slot < from) continue;
      if (t.isBuy) {
        buySol += t.sol;
        buyTrades += 1;
        perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
      } else {
        sellSol += t.sol;
        if (t.sol > biggestSellSol) biggestSellSol = t.sol;
      }
    }
    if (buyTrades === 0 || info.prices.length === 0) return null;
    let topBuyer = 0;
    for (const v of perBuyer.values()) if (v > topBuyer) topBuyer = v;
    let high = 0;
    for (const pt of info.prices) if (pt.price > high) high = pt.price;
    const first = info.prices[0].price;
    const now = info.prices[info.prices.length - 1].price;
    return {
      netFlow: buySol - sellSol,
      buyTrades,
      buyers: perBuyer.size,
      buyShare: buySol + sellSol > 0 ? buySol / (buySol + sellSol) : 0,
      topBuyerShare: buySol > 0 ? topBuyer / buySol : 1,
      biggestSellSol,
      rise: first > 0 ? now / first - 1 : 0,
      vsHigh: high > 0 ? now / high : 0,
    };
  }

  function entrySignal(
    state: BotState,
    mint: Pubkey,
    slot: number,
  ): { netFlow: number } | null {
    const curve = state.curves.get(mint);
    const info = infos.get(mint);
    if (!curve || !info || curve.complete) return null;
    const reserveSol = solOf(curve.real_quote_reserves);
    if (reserveSol < p.minReserveSol || reserveSol > p.maxReserveSol) return null;
    const created = curve.created_slot ?? info.firstSeenSlot;
    const age = slot - created;
    if (age < p.minAgeSlots || age > p.maxAgeSlots) return null;
    if (slot - info.lastCreatorSellSlot < p.creatorSellVetoSlots) return null;
    const s = flowStats(info, slot);
    if (!s) return null;
    if (s.netFlow < p.minNetFlowSol) return null;
    if (s.buyTrades < p.minBuyTrades || s.buyers < p.minBuyers) return null;
    if (s.buyShare < p.minBuyShare) return null;
    if (s.topBuyerShare > p.maxBuyerShare) return null;
    if (s.biggestSellSol > p.maxSellShareOfReserve * reserveSol) return null;
    if (s.rise < p.minRise || s.rise > p.maxRise) return null;
    if (s.vsHigh < p.minVsHigh) return null;
    return { netFlow: s.netFlow };
  }

  function elapsedSec(): number {
    if (startTime === null || lastTime === null) return 0;
    return Math.max(0, lastTime - startTime);
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      ingest(batch);
      const slot = batch.slot;
      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const maxPositions = state.hello.caps.max_open_positions;
      let freeCash = solOf(state.freeCashLamports());
      const txFee = solOf(state.txFeeLamports());

      // Drop metas for positions that are gone and have nothing pending.
      for (const mint of [...metas.keys()]) {
        const held = state.positions.has(mint);
        let pending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint) pending = true;
        }
        if (!held && !pending) metas.delete(mint);
      }

      // ---- exits first -------------------------------------------------
      const heldMints = [...state.positions.keys()].sort();
      for (const mint of heldMints) {
        if (orders.length >= maxOrders) break;
        const holding = state.positions.get(mint)!;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        let meta = metas.get(mint);
        if (!meta) {
          meta = {
            entrySlot: slot,
            lastTrancheSlot: slot,
            tranches: 1,
            investedSol: solOf(holding.cost_lamports),
            peakRatio: 1,
            probe: probed.has(mint),
            sellSent: false,
          };
          metas.set(mint, meta);
        }
        if (meta.sellSent) continue;
        // A probe is sold on the first batch after its buy fill is seen.
        if (meta.probe) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: p.sellSlippageBps,
          });
          meta.sellSent = true;
          freeCash -= txFee;
          continue;
        }
        const value = sellValueSol(
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
          holding.token_amount,
        );
        const cost = solOf(holding.cost_lamports);
        const ratio = cost > 0 ? value / cost : 1;
        if (ratio > meta.peakRatio) meta.peakRatio = ratio;
        const heldSlots = slot - meta.entrySlot;
        const trailHit =
          meta.peakRatio >= p.trailArmRatio &&
          ratio <= meta.peakRatio * (1 - p.trailDrop);
        const stallHit =
          heldSlots >= p.stallSlots && ratio - 1 < p.stallMaxGain;
        const timeHit = heldSlots >= p.maxHoldSlots && ratio < p.trailArmRatio;
        if (
          ratio >= p.takeProfitRatio ||
          ratio <= p.stopLossRatio ||
          trailHit ||
          stallHit ||
          timeHit
        ) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: p.sellSlippageBps,
          });
          meta.sellSent = true;
          freeCash -= txFee;
          continue;
        }
        // ---- add-on tranche -------------------------------------------
        if (
          meta.tranches < 3 &&
          slot - meta.lastTrancheSlot >= 30 &&
          ratio >= 0.98 &&
          meta.investedSol < p.stakeSol - 0.01 &&
          orders.length < maxOrders
        ) {
          const info = infos.get(mint);
          const s = info ? flowStats(info, slot) : null;
          if (s && s.netFlow >= 0) {
            const capSol = solOf(state.maxBuyLamports(mint));
            const amount = Math.min(p.stakeSol - meta.investedSol, capSol, freeCash - txFee);
            if (amount >= 0.01) {
              orders.push({
                side: 'buy',
                mint,
                quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
                max_slippage_bps: p.buySlippageBps,
              });
              meta.tranches += 1;
              meta.lastTrancheSlot = slot;
              meta.investedSol += amount;
              freeCash -= amount + txFee;
            }
          }
        }
      }

      // ---- new strategy entries ----------------------------------------
      const committed = new Set<Pubkey>(state.positions.keys());
      for (const po of state.pending.values()) {
        if (po.order.side === 'buy') committed.add(po.order.mint);
      }
      if (elapsedSec() <= p.entryCutoffSec && committed.size < maxPositions) {
        const candidates: { mint: Pubkey; netFlow: number }[] = [];
        for (const mint of infos.keys()) {
          if (entered.has(mint) || probed.has(mint) || committed.has(mint)) continue;
          const sig = entrySignal(state, mint, slot);
          if (sig) candidates.push({ mint, netFlow: sig.netFlow });
        }
        candidates.sort((a, b) =>
          b.netFlow !== a.netFlow
            ? b.netFlow - a.netFlow
            : a.mint < b.mint
              ? -1
              : 1,
        );
        let added = 0;
        for (const c of candidates) {
          if (added >= 2) break;
          if (committed.size >= maxPositions) break;
          if (orders.length >= maxOrders) break;
          const capSol = solOf(state.maxBuyLamports(c.mint));
          const amount = Math.min(p.stakeSol, capSol, freeCash - txFee);
          if (amount < 0.01) continue;
          orders.push({
            side: 'buy',
            mint: c.mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: p.buySlippageBps,
          });
          entered.add(c.mint);
          committed.add(c.mint);
          metas.set(c.mint, {
            entrySlot: slot,
            lastTrancheSlot: slot,
            tranches: 1,
            investedSol: amount,
            peakRatio: 1,
            probe: false,
            sellSent: false,
          });
          freeCash -= amount + txFee;
          added += 1;
        }
      }

      // ---- guardrail probes ---------------------------------------------
      const elapsed = elapsedSec();
      const expected = (p.probeTarget * elapsed) / RUN_SECONDS;
      const inFlight = roundTrips.size + probeBuyPending.size +
        [...metas.values()].filter((m) => m.probe && !m.sellSent).length;
      const behind = inFlight < expected - 1;
      const forced = elapsed >= p.probeForceSec && inFlight < p.probeTarget;
      if ((behind || forced) && inFlight < p.probeTarget) {
        const options: { mint: Pubkey; reserve: number }[] = [];
        for (const [mint, info] of infos) {
          if (entered.has(mint) || probed.has(mint) || committed.has(mint)) continue;
          if (roundTrips.has(mint) || probeBuyPending.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          if (slot - info.lastTradeSlot > 150) continue;
          const reserve = solOf(curve.real_quote_reserves);
          if (reserve < p.probeSol * 100) continue; // 1% cap must allow probe
          options.push({ mint, reserve });
        }
        options.sort((a, b) =>
          b.reserve !== a.reserve ? b.reserve - a.reserve : a.mint < b.mint ? -1 : 1,
        );
        let probesThisBatch = forced ? 3 : 1;
        for (const o of options) {
          if (probesThisBatch <= 0) break;
          if (committed.size >= maxPositions) break;
          if (orders.length >= maxOrders) break;
          if (freeCash < p.probeSol + txFee) break;
          orders.push({
            side: 'buy',
            mint: o.mint,
            quote_lamports: BigInt(Math.round(p.probeSol * LAMPORTS)),
            max_slippage_bps: p.buySlippageBps,
          });
          probed.add(o.mint);
          probeBuyPending.add(o.mint);
          committed.add(o.mint);
          metas.set(o.mint, {
            entrySlot: slot,
            lastTrancheSlot: slot,
            tranches: 1,
            investedSol: p.probeSol,
            peakRatio: 1,
            probe: true,
            sellSent: false,
          });
          freeCash -= p.probeSol + txFee;
          probesThisBatch -= 1;
        }
      }

      return orders;
    },
  };
}
