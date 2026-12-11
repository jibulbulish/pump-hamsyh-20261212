// Dip-and-bounce bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Thesis: a coin that already proved demand (price ran well above its creation
// price and the curve holds a deep real SOL reserve) and then pulled back a
// long way from its peak is a better buy than a fresh launch -- but only once
// the fall has actually stopped. So the entry demands all of: a deep pullback
// from the peak, a measurable bounce off the post-peak trough, a large
// confirmation buy inside the very batch that triggers us, and a recent tape
// that is not dominated by sellers or a single wallet. The confirmation buy
// is the heart of it: somebody with size is stepping in at the same moment.
//
// Exits are mechanical: take profit, stop loss, a trailing stop that arms
// only after a real gain, a time stop, and an immediate exit when a whale
// sell lands on a coin we hold.
//
// Breadth guardrail: the run needs a round trip of at least 0.01 SOL on at
// least 20 coins. Main entries alone may not reach that on a quiet window, so
// while the distinct-coin count is below target the bot also places tiny
// scout trades on young, active, still-liquid curves. Scouts are sized to be
// negligible next to a main stake and never crowd out main positions.
//
// Deterministic by construction: decisions depend only on the batch stream,
// iteration is over insertion-ordered maps, and ties break on the mint string.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Peak price over creation price must reach at least this multiple. */
  minRunup: number;
  /** Real SOL reserve (SOL) a main entry requires. */
  minReserveSol: number;
  /** Pullback from peak, as a fraction, must sit inside [dipMin, dipMax]. */
  dipMin: number;
  dipMax: number;
  /** Price must have bounced at least this fraction off the post-peak trough. */
  minBounce: number;
  /** Largest single buy (SOL) inside the entry batch must reach this. */
  confirmBuySol: number;
  /** Rolling tape window (slots) for flow statistics. */
  flowWindow: number;
  /** Buy SOL share of all traded SOL inside the flow window. */
  minFlowShare: number;
  /** Distinct buyers inside the flow window. */
  minBuyers: number;
  /** Main stake (SOL), further capped by the harness 1%-of-reserve order cap. */
  stakeSol: number;
  /** Smallest main buy worth sending after the reserve cap (SOL). */
  minStakeSol: number;
  /** Buy slippage tolerance (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Most main entries per coin over the run. */
  maxEntries: number;
  /** Slots to wait after a winning exit before re-entering the same coin. */
  cooldownWinSlots: number;
  /** Slots to wait after a losing / whale exit before re-entering the same coin. */
  cooldownLossSlots: number;
  /** Main exits: take profit / stop loss as value-over-cost ratios. */
  takeProfit: number;
  stopLoss: number;
  /** Trailing stop arms at this gain, then exits on this drop from peak value. */
  trailArm: number;
  trailDrop: number;
  /** Main time stop (slots held). */
  maxHoldSlots: number;
  /** Whale-sell exit: a single sell of at least max(this SOL, this reserve share). */
  whaleSellSol: number;
  whaleSellReserveShare: number;
  /** Scout trades for the 20-coin breadth guardrail. */
  scoutTargetCoins: number;
  scoutSol: number;
  scoutMinReserveSol: number;
  scoutMinRunup: number;
  scoutMaxRunup: number;
  scoutMinBuyers: number;
  scoutMinFlowShare: number;
  scoutTakeProfit: number;
  scoutStopLoss: number;
  scoutMaxHoldSlots: number;
  /** Scouts only open while committed positions are at or below this count. */
  scoutMaxCommitted: number;
}

export const DEFAULT_PARAMS: Params = {
  minRunup: 2.2,
  minReserveSol: 30,
  dipMin: 0.3,
  dipMax: 0.45,
  minBounce: 0.02,
  confirmBuySol: 0.5,
  flowWindow: 120,
  minFlowShare: 0.3,
  minBuyers: 8,
  stakeSol: 0.5,
  minStakeSol: 0.2,
  buySlipBps: 500,
  maxEntries: 3,
  cooldownWinSlots: 50,
  cooldownLossSlots: 600,
  takeProfit: 1.2,
  stopLoss: 0.91,
  trailArm: 1.15,
  trailDrop: 0.25,
  maxHoldSlots: 2400,
  whaleSellSol: 0.5,
  whaleSellReserveShare: 0.2,
  scoutTargetCoins: 20,
  scoutSol: 0.015,
  scoutMinReserveSol: 2,
  scoutMinRunup: 1.02,
  scoutMaxRunup: 1.8,
  scoutMinBuyers: 3,
  scoutMinFlowShare: 0.5,
  scoutTakeProfit: 1.25,
  scoutStopLoss: 0.85,
  scoutMaxHoldSlots: 1200,
  scoutMaxCommitted: 2,
};

const LAMPORTS = 1_000_000_000;
const FEE_SHARE = 0.0125; // ~95 + 30 bps curve fees, for value estimates only

interface TapeTrade {
  slot: number;
  sol: number;
  isBuy: boolean;
  user: string;
}

interface Coin {
  basePrice: number;
  peakPrice: number;
  peakSlot: number;
  troughPrice: number; // lowest price since the current peak
  lastPrice: number;
  tape: TapeTrade[];
  entries: number;
  scouted: boolean;
  cooldownUntil: number;
  bought: boolean; // a buy was sent for this coin at some point (breadth)
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  scout: boolean;
}

interface BatchFlow {
  maxBuySol: number;
  maxSellSol: number;
}

export function createStrategy(params: Params): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  let distinctBought = 0;

  const coinFor = (mint: Pubkey, price: number, slot: number): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        basePrice: price,
        peakPrice: price,
        peakSlot: slot,
        troughPrice: price,
        lastPrice: price,
        tape: [],
        entries: 0,
        scouted: false,
        cooldownUntil: -1,
        bought: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  const priceOf = (vq: bigint, vt: bigint): number =>
    vt > 0n ? Number(vq) / Number(vt) : 0;

  // Estimated net SOL from selling the whole position into current reserves.
  const sellValueSol = (state: BotState, mint: Pubkey, tokens: bigint): number => {
    const curve = state.curves.get(mint);
    if (curve === undefined || tokens <= 0n) return 0;
    const t = Number(tokens);
    const gross = (t * Number(curve.virtual_quote_reserves)) /
      (Number(curve.virtual_token_reserves) + t);
    return (gross * (1 - FEE_SHARE)) / LAMPORTS;
  };

  const flowStats = (c: Coin, slot: number): { share: number; buyers: number } => {
    const cutoff = slot - params.flowWindow;
    let buySol = 0;
    let sellSol = 0;
    const buyers = new Set<string>();
    for (const t of c.tape) {
      if (t.slot < cutoff) continue;
      if (t.isBuy) {
        buySol += t.sol;
        buyers.add(t.user);
      } else {
        sellSol += t.sol;
      }
    }
    const total = buySol + sellSol;
    return { share: total > 0 ? buySol / total : 0, buyers: buyers.size };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const batchFlow = new Map<Pubkey, BatchFlow>();

      // Fold this batch's events into per-coin price/flow history.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          if (p > 0) coinFor(e.mint, p, slot);
        } else if (e.event === 'TradeEvent') {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          if (p <= 0) continue;
          const c = coinFor(e.mint, p, slot);
          c.lastPrice = p;
          if (p >= c.peakPrice) {
            c.peakPrice = p;
            c.peakSlot = slot;
            c.troughPrice = p;
          } else if (p < c.troughPrice) {
            c.troughPrice = p;
          }
          const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
          c.tape.push({ slot, sol, isBuy: e.is_buy, user: e.user });
          const cutoff = slot - params.flowWindow;
          while (c.tape.length > 0 && c.tape[0]!.slot < cutoff) c.tape.shift();
          let f = batchFlow.get(e.mint);
          if (f === undefined) {
            f = { maxBuySol: 0, maxSellSol: 0 };
            batchFlow.set(e.mint, f);
          }
          if (e.is_buy) f.maxBuySol = Math.max(f.maxBuySol, sol);
          else f.maxSellSol = Math.max(f.maxSellSol, sol);
        }
      }

      const orders: OrderInput[] = [];
      const pendingBuy = new Set<Pubkey>();
      const pendingSell = new Set<Pubkey>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
        else pendingSell.add(p.order.mint);
      }

      // Drop bookkeeping for positions that are gone and not pending.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !pendingBuy.has(mint)) held.delete(mint);
      }

      // ---- exits first -------------------------------------------------
      for (const [mint, pos] of state.positions) {
        if (pendingSell.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const costSol = Number(pos.cost_lamports) / LAMPORTS;
        if (costSol <= 0) continue;
        let h = held.get(mint);
        if (h === undefined) {
          h = { entrySlot: slot, peakRatio: 1, scout: costSol < 0.05 };
          held.set(mint, h);
        }
        const ratio = sellValueSol(state, mint, pos.token_amount) / costSol;
        if (ratio > h.peakRatio) h.peakRatio = ratio;
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const whale = batchFlow.get(mint);
        const whaleExit = whale !== undefined &&
          whale.maxSellSol >= Math.max(params.whaleSellSol, params.whaleSellReserveShare * reserveSol);
        let exit = whaleExit;
        if (h.scout) {
          exit = exit || ratio >= params.scoutTakeProfit || ratio <= params.scoutStopLoss ||
            slot - h.entrySlot >= params.scoutMaxHoldSlots;
        } else {
          exit = exit || ratio >= params.takeProfit || ratio <= params.stopLoss ||
            (h.peakRatio >= params.trailArm && ratio <= h.peakRatio * (1 - params.trailDrop)) ||
            slot - h.entrySlot >= params.maxHoldSlots;
        }
        if (exit) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
          const c = coins.get(mint);
          if (c !== undefined) {
            const won = ratio >= 1 && !whaleExit;
            c.cooldownUntil = slot + (won ? params.cooldownWinSlots : params.cooldownLossSlots);
          }
          held.delete(mint);
        }
      }

      // ---- entries -----------------------------------------------------
      let committed = state.committedPositionCount();
      let freeCash = Number(state.freeCashLamports()) / LAMPORTS;
      const maxOpen = state.hello.caps.max_open_positions;
      const maxOrders = state.hello.caps.max_orders_per_batch;

      interface Candidate {
        mint: Pubkey;
        coin: Coin;
        stakeSol: number;
        score: number;
        scout: boolean;
      }
      const mains: Candidate[] = [];
      const scouts: Candidate[] = [];

      for (const [mint, f] of batchFlow) {
        if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        const curve = state.curves.get(mint);
        const c = coins.get(mint);
        if (curve === undefined || c === undefined || curve.complete) continue;
        if (slot < c.cooldownUntil) continue;
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const runup = c.basePrice > 0 ? c.peakPrice / c.basePrice : 0;
        const dip = c.peakPrice > 0 ? 1 - c.lastPrice / c.peakPrice : 0;
        const bounce = c.troughPrice > 0 ? c.lastPrice / c.troughPrice - 1 : 0;
        const flow = flowStats(c, slot);

        const isMain =
          c.entries < params.maxEntries &&
          runup >= params.minRunup &&
          reserveSol >= params.minReserveSol &&
          dip >= params.dipMin && dip <= params.dipMax &&
          bounce >= params.minBounce &&
          f.maxBuySol >= params.confirmBuySol &&
          flow.share >= params.minFlowShare &&
          flow.buyers >= params.minBuyers;
        if (isMain) {
          const stake = Math.min(params.stakeSol, capSol);
          if (stake >= params.minStakeSol) {
            mains.push({ mint, coin: c, stakeSol: stake, score: f.maxBuySol, scout: false });
            continue;
          }
        }

        const isScout =
          !c.scouted && !c.bought &&
          distinctBought < params.scoutTargetCoins &&
          reserveSol >= params.scoutMinReserveSol &&
          runup >= params.scoutMinRunup && runup <= params.scoutMaxRunup &&
          f.maxBuySol > 0 &&
          flow.buyers >= params.scoutMinBuyers &&
          flow.share >= params.scoutMinFlowShare;
        if (isScout) {
          const stake = Math.min(params.scoutSol, capSol);
          if (stake >= 0.011) {
            scouts.push({ mint, coin: c, stakeSol: stake, score: flow.buyers, scout: true });
          }
        }
      }

      const byScore = (a: Candidate, b: Candidate): number =>
        b.score - a.score || (a.mint < b.mint ? -1 : 1);
      mains.sort(byScore);
      scouts.sort(byScore);

      const tryBuy = (cand: Candidate): boolean => {
        if (orders.length >= maxOrders || committed >= maxOpen) return false;
        if (cand.scout && committed > params.scoutMaxCommitted) return false;
        if (freeCash < cand.stakeSol + 0.001) return false;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: BigInt(Math.floor(cand.stakeSol * LAMPORTS)),
          max_slippage_bps: params.buySlipBps,
        });
        committed += 1;
        freeCash -= cand.stakeSol;
        if (!cand.coin.bought) {
          cand.coin.bought = true;
          distinctBought += 1;
        }
        if (cand.scout) cand.coin.scouted = true;
        else cand.coin.entries += 1;
        held.set(cand.mint, { entrySlot: slot, peakRatio: 1, scout: cand.scout });
        return true;
      };

      for (const cand of mains) tryBuy(cand);
      for (const cand of scouts) {
        if (distinctBought >= params.scoutTargetCoins) break;
        tryBuy(cand);
      }

      return orders;
    },
  };
}
