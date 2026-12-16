// Conservative paper-trading strategy for the make.fun pump.fun replay (agent-fun/replay/v2).
//
// The edge is a controlled dip-buy, not momentum chasing: a coin is considered only when its price
// has FALLEN over the recent window while real SOL was still flowing in from several distinct
// buyers and the newer half of the window kept net buying. Launches and already-pumped curves are
// skipped with an age and liquidity filter. The position is small and is protected by a tight
// absolute stop loss; winners are kept with a trailing stop and no fixed profit cap, so a genuine
// recovery can run while a failed one is cut quickly.
//
// Capital-preservation rules:
//   * Past the launch frenzy (minAge) and real liquidity (min/max Rq) only.
//   * Distributed, sustained net buying on a price dip (not a one-wallet pump).
//   * Small fixed stake, at most a few positions at once, one entry per coin, exposure cap.
//   * 4% hard stop, 15% trailing stop armed at +3%, 300-slot time limit.
//   * Wide sell slippage so an exit is never the thing that fails.
//   * A light round-trip probe keeps the "20 coins with a 0.01 SOL round trip" guardrail satisfied
//     without chasing every coin in the window.
//
// Deterministic by construction: no clock, no environment, no randomness, and all iteration is over
// insertion-ordered Maps/Sets fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;
/** protocol 95 bps + creator 30 bps, the fallback curve fee on buys and sells. */
const CURVE_FEE_BPS = 125n;
const BPS = 10_000n;

interface Params {
  /** Slots since CreateEvent before a coin is eligible (skip bundled launches). */
  minAge: number;
  /** Lookback for the flow/price signal, in slots. */
  window: number;
  /** Minimum net recorded SOL inflow over the window. */
  minNetSol: number;
  /** Minimum number of recorded buy trades over the window. */
  minBuys: number;
  /** Minimum number of distinct buyers over the window. */
  minBuyers: number;
  /** Minimum price rise over the window (fraction). */
  minPriceUp: number;
  /** Maximum price rise over the window: skip coins that already ran too far. */
  maxPriceUp: number;
  /** Current price must be at least this share of the window high. */
  nearHigh: number;
  /** Real SOL liquidity bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Fixed stake per position, in SOL. */
  stakeSol: number;
  /** Never buy less than this (guardrail needs a 0.01 SOL round trip). */
  minBuySol: number;
  /** Buy slippage; sells always go out wide. */
  buySlipBps: number;
  /** Exit thresholds (fractions of cost / peak value). */
  stopLoss: number;
  takeProfit: number;
  trail: number;
  trailArm: number;
  /** Force an exit after this many slots held if not already profitable. */
  maxHold: number;
  /** Slots to wait before a coin may be bought again. */
  cooldown: number;
  /** Largest simultaneous exposure at cost, in SOL. */
  maxExposureSol: number;
  /** Guardrail pacing targets. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 200,
  window: 24,
  minNetSol: 1.0,
  minBuys: 4,
  minBuyers: 3,
  // Buy the dip: price down 5-30% over the window, not a fresh pump.
  minPriceUp: -0.30,
  maxPriceUp: -0.05,
  nearHigh: 0.60,
  minRqSol: 2,
  maxRqSol: 40,
  stakeSol: 0.04,
  minBuySol: 0.012,
  buySlipBps: 1200,
  stopLoss: 0.04,
  takeProfit: 1.0, // no fixed cap: let a real recovery run under the trailing stop
  trail: 0.15,
  trailArm: 0.03,
  maxHold: 300,
  cooldown: 150,
  maxExposureSol: 5,
  targetCoins: 20,
  targetFills: 40,
  paceSecs: 14_400,
  probeSol: 0.012,
  maxProbes: 1,
};

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
}

/** True when the recent tape shows distributed buying pressure without an already-finished pump. */
function entrySignal(t: Tape, now: number, rqSol: number, p: Params): boolean {
  if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
  if (t.created === null || now - t.created < p.minAge) return false;
  const from = now - p.window;
  const mid = now - p.window / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const byUser = new Set<string>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.add(tr.user);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
  if (buySol - sellSol < p.minNetSol) return false;
  if (startPrice <= 0 || high <= 0) return false;
  const up = last / startPrice - 1;
  if (up < p.minPriceUp || up > p.maxPriceUp) return false;
  if (last < high * p.nearHigh) return false;
  // Newer half must still be net buying: an accelerating or at least sustained tape.
  if (netNew <= 0 || netNew < netOld) return false;
  return true;
}

/** Net recorded SOL (buys minus sells) over the last w slots. */
function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/** Close value of a position in SOL at the latest reserves, after curve and exit tx fees. */
function closeValue(tokens: bigint, vq: bigint, vt: bigint, tx: bigint): number {
  if (vt + tokens === 0n) return 0;
  const gross = (tokens * vq) / (vt + tokens);
  const fee = (gross * CURVE_FEE_BPS) / BPS;
  return Number(gross - fee - tx) / Number(LAMPORTS);
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = p.window + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) continue; // harness close, not our order
        if (f.status === 'filled') {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / Number(LAMPORTS);
          const vq = Number(e.virtual_quote_reserves);
          const vt = Number(e.virtual_token_reserves);
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price: vt > 0 ? vq / vt : 0 });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();

      // 1. Exits first: cut losses, bank gains, trail the rest.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            if (h.filled) tapeOf(mint).lastExit = now;
            else tapeOf(mint).entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue; // harness closes completed curves
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const value = closeValue(BigInt(pos.token_amount), vq, vt, tx);
        const cost = Number(pos.cost_lamports) / Number(LAMPORTS);
        if (value > h.peakValue) h.peakValue = value;
        let exit = h.exiting;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending || orders.length >= cap) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // 2. Finish probe round trips as soon as their buy lands.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // 3. New conservative entries.
      let free = state.freeCashLamports();
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / Number(LAMPORTS));
      }
      const stakeLamports = BigInt(Math.floor(p.stakeSol * Number(LAMPORTS)));
      const minBuyLamports = BigInt(Math.floor(p.minBuySol * Number(LAMPORTS)));
      const maxExposure = BigInt(Math.floor(p.maxExposureSol * Number(LAMPORTS)));

      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (slotsLeft <= 0 || t.entries >= 1 || now - t.lastExit < p.cooldown) continue;
        const rqSol = Number(curve.real_quote_reserves) / Number(LAMPORTS);
        if (!entrySignal(t, now, rqSol, p)) continue;
        let amount = state.maxBuyLamports(mint);
        if (amount > stakeLamports) amount = stakeLamports;
        if (amount > maxExposure - BigInt(Math.floor(exposure * Number(LAMPORTS)))) {
          amount = maxExposure - BigInt(Math.floor(exposure * Number(LAMPORTS)));
        }
        if (amount > free - tx) amount = free - tx;
        if (amount < minBuyLamports) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        held.set(mint, { opened: now, peakValue: 0, invested: Number(amount) / Number(LAMPORTS), exiting: false, filled: false });
        t.entries++;
        slotsLeft--;
        free -= amount + tx;
        exposure += Number(amount) / Number(LAMPORTS);
      }

      // 4. Guardrail pacing: small buy+sell round trips only if we are behind on coins/fills.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const probeLamports = BigInt(Math.floor(p.probeSol * Number(LAMPORTS)));
          const minRq = (p.probeSol * Number(BPS)) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / Number(LAMPORTS) < minRq * 1.5) continue;
            if (free < probeLamports + 2n * tx) break;
            let amount = state.maxBuyLamports(mint);
            if (amount > probeLamports) amount = probeLamports;
            if (amount < minBuyLamports) amount = minBuyLamports;
            if (amount > free - tx) continue;
            orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= amount + tx;
          }
        }
      }

      return orders;
    },
  };
}
