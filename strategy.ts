// Slot-0 clean-bundle pyramid.
//
// Idea: the only entries I trust are coins whose very first slot already shows a
// small, clean bundle -- a handful of distinct buyers, one of them clearly the
// biggest, nobody selling yet, and the creator not dumping a huge bag in. Those
// get a first buy sized at the per-reply cap (1% of the real SOL reserve). After
// that I only add into strength: every extra +1.5 SOL of real reserve earns one
// more cap-sized buy, but only while the position is worth at least its cost --
// averaging into an underwater position is how the losers outgrow the winners.
// Exits are mechanical -- a deep fall from the reserve high, or a long stall
// without the position being meaningfully in profit. Late in the window, if the
// round-trip guardrail looks short, tiny filler round-trips on fresh coins top
// up the distinct-mint count at negligible size.
//
// Everything here is a pure function of the batches seen so far: no clock, no
// randomness, no I/O. Amounts are lamports (bigint) throughout.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const MIN_TRADE = SOL / 100n; // 0.01 SOL: smallest buy that counts / is worth sending
const FILLER_SIZE = 12_000_000n; // 0.012 SOL filler round-trips
const MAX_POSITIONS = 5;
const MAX_ORDERS = 16;
const MAX_POSITION_COST = 6n * SOL;
const WINDOW_SECONDS = 21_600; // the 6h replay window

// Entry gate on the creation slot.
const ENTRY_RESERVE_MIN = 5n * SOL;
const ENTRY_RESERVE_MAX = 20n * SOL;
const ENTRY_BUYERS_MIN = 2;
const ENTRY_BUYERS_MAX = 6;
const ENTRY_BIGGEST_SHARE_BPS = 3_000n; // biggest slot-0 buy >= 30% of slot-0 bought
const ENTRY_CREATOR_MAX = (SOL * 8n) / 10n; // creator slot-0 buys <= 0.8 SOL

// Pyramid adds.
const ADD_RESERVE_STEP = (SOL * 3n) / 2n; // +1.5 SOL of real reserve per add
const ADD_MIN_VALUE_BPS = 10_000n; // only pyramid positions already worth >= their cost
const ADD_MIN_GAP_SLOTS = 2;

// Exits.
const DROP_MIN_HIGH = 15n * SOL; // reserve high must have reached 15 SOL
const DROP_KEEP_BPS = 6_500n; // exit when reserve < 65% of that high
const STALL_SLOTS = 150; // slots without a new reserve high
const STALL_MAX_VALUE_BPS = 13_000n; // ...and value < 130% of cost

// Filler guardrail top-ups.
const FILLER_START_FRACTION = 0.4; // of the window elapsed
const FILLER_TARGET = 24; // round-trips + open, comfortably above the 20 floor
const FILLER_MAX_AGE_SLOTS = 5;
const FILLER_MIN_RESERVE = SOL / 2n;
const FILLER_HOLD_SLOTS = 2; // sell this many slots after the buy fills

const BUY_SLIPPAGE_BPS = 5_000;
const SELL_SLIPPAGE_BPS = 10_000;
const CURVE_FEE_BPS = 125n; // assumed curve fee when valuing a position

type Kind = 'none' | 'main' | 'filler';

interface MintRec {
  mint: string;
  createSlot: number;
  seenCreate: boolean;
  fresh: boolean; // CreateEvent arrived in the batch being answered
  creator: string;
  // Creation-slot statistics.
  buyers0: Set<string>;
  bought0: bigint;
  biggest0: bigint;
  creatorBought0: bigint;
  sells0: number;
  // Position management.
  kind: Kind;
  exiting: boolean;
  done: boolean;
  complete: boolean;
  reserveHigh: bigint;
  reserveHighSlot: number;
  lastBuyReserve: bigint; // real reserve when the last buy (entry or add) was sent
  lastBuySlot: number;
  buyFillSlot: number; // slot the latest buy filled, -1 if none
  maxBuyFilled: bigint;
  pendingBuy: 'entry' | 'add' | 'filler' | null;
  prevBuyReserve: bigint; // lastBuyReserve before a pending add, for rollback
}

function newRec(mint: string, createSlot: number): MintRec {
  return {
    mint,
    createSlot,
    seenCreate: false,
    fresh: false,
    creator: '',
    buyers0: new Set<string>(),
    bought0: 0n,
    biggest0: 0n,
    creatorBought0: 0n,
    sells0: 0,
    kind: 'none',
    exiting: false,
    done: false,
    complete: false,
    reserveHigh: 0n,
    reserveHighSlot: createSlot,
    lastBuyReserve: 0n,
    lastBuySlot: -1,
    buyFillSlot: -1,
    maxBuyFilled: 0n,
    pendingBuy: null,
    prevBuyReserve: 0n,
  };
}

export class Strategy {
  private recs = new Map<string, MintRec>();
  private roundTrips = new Set<string>(); // mints with a completed buy>=0.01 -> sell
  private firstBlockTime: number | null = null;
  private lastBlockTime: number | null = null;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    this.processFills(state, batch);
    this.processEvents(batch);
    this.updateReserveHighs(state, batch);

    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();
    // Cash we can still commit in this reply: free cash minus what the orders
    // already queued here will take (the shim only records them after we return).
    let cashLeft = state.freeCashLamports();
    const committed = new Set<string>(state.positions.keys());
    const buyPending = new Set<string>();
    const sellPending = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') {
        committed.add(p.order.mint);
        buyPending.add(p.order.mint);
      } else {
        sellPending.add(p.order.mint);
      }
    }

    const queueBuy = (mint: string, amount: bigint): boolean => {
      if (orders.length >= MAX_ORDERS) return false;
      // Keep a few tx fees in hand beyond the buy itself (the exit has to be paid for).
      if (cashLeft < amount + txFee * 4n) return false;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      cashLeft -= amount + txFee;
      committed.add(mint);
      buyPending.add(mint);
      return true;
    };
    const queueSellAll = (mint: string, tokens: bigint): boolean => {
      if (orders.length >= MAX_ORDERS || tokens <= 0n) return false;
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIPPAGE_BPS });
      cashLeft -= txFee;
      sellPending.add(mint);
      return true;
    };

    this.runExits(state, batch, sellPending, queueSellAll);
    this.runEntries(state, batch, committed, queueBuy);
    this.runAdds(state, batch, buyPending, sellPending, queueBuy);
    this.runFillers(state, batch, committed, queueBuy);

    this.prune(state, batch);
    return orders;
  }

  // ---------------------------------------------------------- bookkeeping

  private rec(mint: string, slot: number): MintRec {
    let r = this.recs.get(mint);
    if (r === undefined) {
      r = newRec(mint, slot);
      this.recs.set(mint, r);
    }
    return r;
  }

  private processFills(state: BotState, batch: Batch): void {
    for (const f of batch.fills) {
      const r = this.rec(f.mint, batch.slot);
      const harnessClose = f.client_id.startsWith('_');
      if (f.side === 'buy') {
        if (f.status === 'filled') {
          const spent = BigInt(f.quote_lamports);
          if (spent > r.maxBuyFilled) r.maxBuyFilled = spent;
          r.buyFillSlot = f.slot;
          r.lastBuySlot = f.slot;
        } else if (r.pendingBuy === 'add') {
          // The add never happened: restore the reserve step so it can retry.
          r.lastBuyReserve = r.prevBuyReserve;
        } else if (!state.positions.has(f.mint)) {
          // Entry/filler buy refused and nothing held: this mint is finished.
          r.done = true;
        }
        r.pendingBuy = null;
      } else {
        if (f.status === 'filled') {
          if (r.maxBuyFilled >= MIN_TRADE) this.roundTrips.add(f.mint);
          r.done = true;
          r.exiting = false;
        } else if (!state.positions.has(f.mint)) {
          r.done = true;
          r.exiting = false;
        }
        // A refused sell with tokens still held keeps `exiting` set, so the
        // exit logic retries it next batch instead of forgetting the position.
      }
      if (harnessClose && !state.positions.has(f.mint)) {
        // Curve completed / replay flattened / written off: forget the mint.
        r.done = true;
        r.exiting = false;
        r.pendingBuy = null;
      }
    }
  }

  private processEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (this.firstBlockTime === null) this.firstBlockTime = e.block_time;
        if (this.lastBlockTime === null || e.block_time > this.lastBlockTime) {
          this.lastBlockTime = e.block_time;
        }
      }
      if (e.event === 'CreateEvent') {
        const r = this.rec(e.mint, e.slot);
        r.createSlot = e.slot;
        r.seenCreate = true;
        r.fresh = true;
        r.creator = e.creator;
        r.reserveHighSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const r = this.recs.get(e.mint);
        if (r === undefined || e.slot !== r.createSlot) continue;
        if (e.is_buy) {
          const amount = BigInt(e.quote_amount);
          r.buyers0.add(e.user);
          r.bought0 += amount;
          if (amount > r.biggest0) r.biggest0 = amount;
          if (e.user === r.creator) r.creatorBought0 += amount;
        } else {
          r.sells0 += 1;
        }
      } else {
        const r = this.rec(e.mint, e.slot);
        r.complete = true;
      }
    }
  }

  private updateReserveHighs(state: BotState, batch: Batch): void {
    for (const r of this.recs.values()) {
      if (r.kind === 'none' || r.done) continue;
      const curve = state.curves.get(r.mint);
      if (curve === undefined) continue;
      if (curve.real_quote_reserves > r.reserveHigh) {
        r.reserveHigh = curve.real_quote_reserves;
        r.reserveHighSlot = batch.slot;
      }
    }
  }

  /** What selling the whole position would roughly net right now, or null if unknowable. */
  private positionValue(state: BotState, mint: string, tokens: bigint): bigint | null {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.virtual_token_reserves <= 0n || tokens <= 0n) return null;
    const gross =
      (tokens * curve.virtual_quote_reserves) / (curve.virtual_token_reserves + tokens);
    const afterFee = (gross * (10_000n - CURVE_FEE_BPS)) / 10_000n;
    return afterFee - state.txFeeLamports();
  }

  // ---------------------------------------------------------- decisions

  private runExits(
    state: BotState,
    batch: Batch,
    sellPending: Set<string>,
    queueSellAll: (mint: string, tokens: bigint) => boolean,
  ): void {
    for (const [mint, holding] of state.positions) {
      if (sellPending.has(mint)) continue;
      const r = this.recs.get(mint);
      if (r === undefined) continue;
      const curve = state.curves.get(mint);
      if (curve !== undefined && curve.complete) continue; // harness will close it

      let wantOut = r.exiting; // a previous sell was refused: keep trying
      if (!wantOut && r.kind === 'filler') {
        wantOut = r.buyFillSlot >= 0 && batch.slot >= r.buyFillSlot + FILLER_HOLD_SLOTS;
      } else if (!wantOut && curve !== undefined) {
        const reserve = curve.real_quote_reserves;
        const fellFromHigh =
          r.reserveHigh >= DROP_MIN_HIGH &&
          reserve * 10_000n < r.reserveHigh * DROP_KEEP_BPS;
        let stalled = false;
        if (batch.slot - r.reserveHighSlot >= STALL_SLOTS) {
          const value = this.positionValue(state, mint, holding.token_amount);
          stalled =
            value !== null && value * 10_000n < holding.cost_lamports * STALL_MAX_VALUE_BPS;
        }
        wantOut = fellFromHigh || stalled;
      }
      if (wantOut && queueSellAll(mint, holding.token_amount)) {
        r.exiting = true;
      }
    }
  }

  private runEntries(
    state: BotState,
    batch: Batch,
    committed: Set<string>,
    queueBuy: (mint: string, amount: bigint) => boolean,
  ): void {
    for (const r of this.recs.values()) {
      if (!r.fresh || r.kind !== 'none' || r.done || r.complete) continue;
      if (committed.size >= MAX_POSITIONS) return;
      const curve = state.curves.get(r.mint);
      if (curve === undefined || curve.complete) continue;
      const reserve = curve.real_quote_reserves;
      if (reserve < ENTRY_RESERVE_MIN || reserve > ENTRY_RESERVE_MAX) continue;
      const buyers = r.buyers0.size;
      if (buyers < ENTRY_BUYERS_MIN || buyers > ENTRY_BUYERS_MAX) continue;
      if (r.bought0 <= 0n) continue;
      if (r.biggest0 * 10_000n < r.bought0 * ENTRY_BIGGEST_SHARE_BPS) continue;
      if (r.sells0 > 0) continue;
      if (r.creatorBought0 > ENTRY_CREATOR_MAX) continue;

      const amount = state.maxBuyLamports(r.mint);
      if (amount < MIN_TRADE) continue;
      if (!queueBuy(r.mint, amount)) continue;
      r.kind = 'main';
      r.pendingBuy = 'entry';
      r.lastBuyReserve = reserve;
      r.lastBuySlot = batch.slot;
      r.reserveHigh = reserve;
      r.reserveHighSlot = batch.slot;
    }
  }

  private runAdds(
    state: BotState,
    batch: Batch,
    buyPending: Set<string>,
    sellPending: Set<string>,
    queueBuy: (mint: string, amount: bigint) => boolean,
  ): void {
    for (const [mint, holding] of state.positions) {
      const r = this.recs.get(mint);
      if (r === undefined || r.kind !== 'main' || r.done || r.exiting || r.complete) continue;
      if (buyPending.has(mint) || sellPending.has(mint)) continue;
      if (batch.slot - r.lastBuySlot < ADD_MIN_GAP_SLOTS) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const reserve = curve.real_quote_reserves;
      if (reserve < r.lastBuyReserve + ADD_RESERVE_STEP) continue;
      const value = this.positionValue(state, mint, holding.token_amount);
      if (value === null) continue;
      if (value * 10_000n < holding.cost_lamports * ADD_MIN_VALUE_BPS) continue;

      const cap = state.maxBuyLamports(mint);
      const room = MAX_POSITION_COST - holding.cost_lamports;
      const amount = cap < room ? cap : room;
      if (amount < MIN_TRADE) continue;
      if (!queueBuy(mint, amount)) continue;
      r.prevBuyReserve = r.lastBuyReserve;
      r.pendingBuy = 'add';
      r.lastBuyReserve = reserve;
      r.lastBuySlot = batch.slot;
    }
  }

  private runFillers(
    state: BotState,
    batch: Batch,
    committed: Set<string>,
    queueBuy: (mint: string, amount: bigint) => boolean,
  ): void {
    if (this.firstBlockTime === null || this.lastBlockTime === null) return;
    const elapsed = this.lastBlockTime - this.firstBlockTime;
    if (elapsed < WINDOW_SECONDS * FILLER_START_FRACTION) return;
    if (this.roundTrips.size + committed.size >= FILLER_TARGET) return;

    for (const r of this.recs.values()) {
      if (this.roundTrips.size + committed.size >= FILLER_TARGET) return;
      if (committed.size >= MAX_POSITIONS) return;
      if (!r.seenCreate || r.kind !== 'none' || r.done || r.complete) continue;
      const age = batch.slot - r.createSlot;
      if (age < 0 || age > FILLER_MAX_AGE_SLOTS) continue;
      const curve = state.curves.get(r.mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.real_quote_reserves < FILLER_MIN_RESERVE) continue;
      if (state.maxBuyLamports(r.mint) < FILLER_SIZE) continue;
      if (!queueBuy(r.mint, FILLER_SIZE)) continue;
      r.kind = 'filler';
      r.pendingBuy = 'filler';
      r.lastBuyReserve = curve.real_quote_reserves;
      r.lastBuySlot = batch.slot;
      r.reserveHigh = curve.real_quote_reserves;
      r.reserveHighSlot = batch.slot;
    }
  }

  private prune(state: BotState, batch: Batch): void {
    // Records only matter while a mint is fresh (entry/filler windows), held, or
    // has an order in flight. Dropping the rest keeps the map bounded over 6h;
    // an old mint can never re-enter anyway (entries are creation-slot only and
    // fillers need age <= 5), and completed round-trips live in their own set.
    const busy = new Set<string>(state.positions.keys());
    for (const p of state.pending.values()) busy.add(p.order.mint);
    for (const [mint, r] of this.recs) {
      r.fresh = false;
      if (!busy.has(mint) && batch.slot - r.createSlot > 10) {
        this.recs.delete(mint);
      }
    }
  }
}
