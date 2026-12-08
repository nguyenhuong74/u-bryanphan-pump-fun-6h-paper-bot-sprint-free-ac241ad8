// Momentum sniper: buy only fresh curves that already proved they can run.
//
// What the dev data actually shows (24h, 1222 coins, 765 curves reaching 1 SOL
// of real reserve): buying every fresh curve loses -- the median coin bleeds
// ~25% within minutes of its birth burst, while only ~11% ever double. No
// entry-time feature predicts the doublers well, except one: a coin whose price
// already rose >= 50% from its first trade to the moment its real reserve hits
// 1 SOL (strong, distributed buying pressure) hits +15% before -5% about 40%
// of the time, roughly double the base rate. So this bot buys ONLY those
// momentum-proven coins, once each, at the first batch where the 1%-of-real-
// reserve size cap allows a guardrail-sized (>= 0.01 SOL) buy, and then gets
// out fast: take +15%, cut at -5%, or give up after ~12 minutes. No trailing
// stop, no averaging down, no second buy of a coin (a sold coin stays decided
// forever). The burst itself is untradable -- by the time any bot can act, the
// price has already spiked ~12% inside the trigger slot -- so the bot rides
// the momentum that is already proven instead of chasing the burst.
//
// Deterministic: every decision comes from the batch's events, slots and the
// account state only. No clock, no environment, no randomness.
//
// Entry (per fresh coin, decided once, at the first batch where it qualifies):
//   - real SOL reserve >= 1 SOL, so the per-reply size cap allows >= 0.01 SOL;
//   - created within the last MAX_AGE_SLOTS slots (fresh curve);
//   - current price >= 1.5x its first observed trade price (proven momentum);
//     no upper bound: the strongest movers keep running most often.
//   A coin that qualifies but finds no free position slot is retried on the
// next batches (still ratio- and age-checked) instead of being dropped.
// Exit (per held position, checked every batch):
//   - take profit at +15% over the filled entry unit price;
//   - stop loss at -5%;
//   - time exit after MAX_HOLD_SLOTS slots, whatever the price, to rotate slots.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bot.ts';

// ---- tunables (all in lamports / slots / unitless ratios) -----------------

// Smallest buy that counts toward the 20-coin round-trip guardrail.
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL
// Largest single buy; the per-reply 1% reserve cap usually binds first.
const STAKE_LAMPORTS = 50_000_000n; // 0.05 SOL
// A coin must hold at least this much real SOL before it is buyable at all,
// because the size cap is 1% of the real reserve.
const MIN_REAL_SOL_LAMPORTS = 1_000_000_000n; // 1 SOL
// Freshness: only coins created within this many slots (~48 min at ~0.4 s/slot).
const MAX_AGE_SLOTS = 7200;
// Entry price band vs the coin's first observed trade price: only coins that
// already ran >= 50% (proven momentum). There is deliberately NO upper bound:
// the dev data shows the strongest movers (even 10x+ by the trigger) keep
// running more often than they dump, and capping them out also risks falling
// below the 20-coin round-trip guardrail in the shorter 6h final window.
const ENTRY_MIN_RATIO = 1.5;
// Exits, as ratios of current unit price to filled entry unit price.
const TAKE_PROFIT_RATIO = 1.15;
const STOP_LOSS_RATIO = 0.95;
// Hard time exit, in slots (~12 min).
const MAX_HOLD_SLOTS = 1800;
// Never reject a fill for the price moving during the 2-slot latency.
const MAX_SLIPPAGE_BPS = 10_000;

// ---- per-coin tracking ----------------------------------------------------

/** What we remember about a fresh coin while it is still an entry candidate. */
interface Candidate {
  mint: string;
  createdSlot: number;
  firstPrice: number; // SOL per token at the first trade we saw
  lastPrice: number;
  trades: number;
}

/** What we remember about a position once its buy has filled. */
interface Held {
  mint: string;
  entryUnitLamports: number; // cost lamports per token, fees included
  entrySlot: number; // slot of the batch where the position first showed up
}

const candidates = new Map<string, Candidate>();
const held = new Map<string, Held>();
/** Mints whose entry decision is final (bought, skipped or sold): never re-entered. */
const decidedMints = new Set<string>();

/** Unit price of a curve in lamports of SOL per token (float ratio, deterministic). */
function unitPriceLamports(virtualQuote: bigint, virtualTokens: bigint): number {
  if (virtualTokens <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualTokens);
}

/**
 * Fold one batch's events into the candidate table: new curves appear, trades
 * refresh price. A coin leaves the table once it is decided or its curve
 * completes, so the table stays bounded to live fresh coins. A decided mint is
 * never tracked again, so a sold coin cannot be bought a second time.
 */
function trackBatch(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!candidates.has(e.mint) && !decidedMints.has(e.mint)) {
        candidates.set(e.mint, {
          mint: e.mint,
          createdSlot: e.slot,
          firstPrice: 0,
          lastPrice: 0,
          trades: 0,
        });
      }
      continue;
    }
    if (e.event === 'CompleteEvent') {
      candidates.delete(e.mint);
      continue;
    }
    // TradeEvent.
    if (decidedMints.has(e.mint)) continue;
    let c = candidates.get(e.mint);
    if (c === undefined) {
      // First seen through a trade (no CreateEvent in this window): treat this
      // trade as the coin's birth for pricing purposes.
      c = {
        mint: e.mint,
        createdSlot: e.slot,
        firstPrice: 0,
        lastPrice: 0,
        trades: 0,
      };
      candidates.set(e.mint, c);
    }
    const price = unitPriceLamports(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
    if (price <= 0) continue;
    if (c.trades === 0) c.firstPrice = price;
    c.lastPrice = price;
    c.trades += 1;
  }
}

/**
 * Decide the buys for this batch. Returns buy orders for fresh candidates that
 * pass every filter, in batch-event order, respecting position slots, the
 * per-batch order cap and free cash. A candidate is decided once, win or lose.
 */
function decideBuys(state: BotState, batch: Batch): BuyInput[] {
  const { caps } = state.hello;
  const tx = state.txFeeLamports();
  let free = state.freeCashLamports();
  let slots = caps.max_open_positions - state.committedPositionCount();
  const orders: BuyInput[] = [];
  // No early return when slots are full: a coin that qualifies while no slot
  // is free is left undecided and retried on the next batches (see below),
  // rather than being dropped or bought late at a stale price.
  for (const e of batch.events) {
    if (orders.length >= caps.max_orders_per_batch) break;
    const c = candidates.get(e.mint);
    if (c === undefined) continue;
    const curve = state.curves.get(e.mint);
    if (curve === undefined || curve.complete) {
      decidedMints.add(e.mint);
      candidates.delete(e.mint);
      continue;
    }
    // Too old: a fresh-coin bot has no edge on a stale curve.
    if (batch.slot - c.createdSlot > MAX_AGE_SLOTS) {
      decidedMints.add(e.mint);
      candidates.delete(e.mint);
      continue;
    }
    // Needs enough real reserve for a guardrail-counting buy.
    if (curve.real_quote_reserves < MIN_REAL_SOL_LAMPORTS) continue;
    const cap = state.maxBuyLamports(e.mint);
    if (cap < MIN_BUY_LAMPORTS) continue;
    // Momentum filter: only a coin that already ran >= 50% from its first
    // trade (proven buying pressure) is worth riding. This batch is the
    // decision point -- the first where the size cap allows a guardrail-sized
    // buy -- so a coin below the bar is decided (skipped) now, not bought
    // later at a worse price if it runs then.
    if (c.firstPrice <= 0 || c.lastPrice <= 0) continue;
    const ratio = c.lastPrice / c.firstPrice;
    if (ratio < ENTRY_MIN_RATIO) {
      decidedMints.add(e.mint);
      candidates.delete(e.mint);
      continue;
    }
    // This is the entry: the first batch where the size cap allows a
    // guardrail-sized buy on a fresh coin that already ran >= 50%. Place the
    // buy when a slot and the cash are free; when they are not, leave the
    // coin undecided so it is reconsidered on the next batch (still ratio-
    // and age-checked then) instead of losing the entry to a full book.
    // Size a little under the cap so a small reserve dip before the fill
    // (2 slots later) does not get the order rejected for size; never below
    // the guardrail minimum.
    let amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
    if (amount > MIN_BUY_LAMPORTS) amount = (amount * 9n) / 10n;
    if (amount < MIN_BUY_LAMPORTS) amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
    if (slots <= 0 || free < amount + tx) continue;
    decidedMints.add(e.mint);
    candidates.delete(e.mint);
    orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    free -= amount + tx;
    slots -= 1;
  }
  return orders;
}

/**
 * Decide the sells for this batch. For every held position: register it the
 * first time it shows up (entry unit price from the filled cost, so fees and
 * the 2-slot latency are already in the number), then sell everything when
 * any exit fires: take-profit, stop-loss, or the time exit. Positions whose
 * curve completed are closed by the harness itself.
 */
function decideSells(state: BotState, batch: Batch): SellInput[] {
  const orders: SellInput[] = [];
  // Mints with a sell already in flight: never send a second sell for the
  // same tokens (the first one fills 2 slots after it was decided, and the
  // position still shows as held until then).
  const sellPending = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') sellPending.add(p.order.mint);
  }
  for (const [mint, pos] of state.positions) {
    if (sellPending.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined) continue;
    let h = held.get(mint);
    if (h === undefined) {
      const tokens = Number(pos.token_amount);
      const entryUnit = tokens > 0 ? Number(pos.cost_lamports) / tokens : 0;
      if (entryUnit <= 0) continue;
      h = { mint, entryUnitLamports: entryUnit, entrySlot: batch.slot };
      held.set(mint, h);
    }
    const price = unitPriceLamports(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    const ratio = price / h.entryUnitLamports;
    let reason = '';
    if (ratio >= TAKE_PROFIT_RATIO) reason = 'take-profit';
    else if (ratio <= STOP_LOSS_RATIO) reason = 'stop-loss';
    else if (batch.slot - h.entrySlot > MAX_HOLD_SLOTS) reason = 'time-exit';
    if (reason === '') continue;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    console.error(`sell ${mint.slice(0, 8)} ${reason} ratio=${ratio.toFixed(3)}`);
  }
  // Drop bookkeeping for positions that vanished (harness closes, flattening).
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    trackBatch(batch);
    const sells = decideSells(state, batch);
    const buys = decideBuys(state, batch);
    const orders: OrderInput[] = [...sells, ...buys];
    // The shim enforces the per-batch cap, but never send more than it anyway.
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
  onDone(state, done) {
    const cashSol = Number(BigInt(done.account.cash_lamports)) / 1e9;
    console.error(`done: cash=${cashSol.toFixed(4)} SOL positions=${done.account.positions.length}`);
  },
});
