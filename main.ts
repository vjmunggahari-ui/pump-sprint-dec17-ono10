// Dip-bounce pullback bot for the pump.fun paper sprint.
//
// The hello message sets the caps and fees; after that, every batch gives us
// the curve state at the end of one slot, and we answer with the orders we
// want decided on that slot. We watch each coin from its CreateEvent and
// only buy a coin that has already proven itself (a peak at least 3.5x its
// launch price, real reserves behind it), then pulled back hard, then
// started bouncing off its post-peak low. Exits are checked before entries
// in every batch so a position that needs closing is never crowded out by
// fresh buys competing for the per-batch order cap.
//
// Everything is deterministic bigint math: no clock, no randomness, no
// network. Prices are kept as exact fractions (virtual quote reserves over
// virtual token reserves) and compared by cross-multiplication, so the same
// batch stream always produces the same orders.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

// A price as an exact fraction: quote reserves over token reserves.
interface Price {
  q: bigint;
  t: bigint;
}

// What we remember about one coin, updated from batch-end curve state.
interface Track {
  mint: string;
  createdSlot: number;
  launch: Price;
  peak: Price;
  lowSincePeak: Price;
  price: Price;
}

// What we remember about our one entry into a coin.
interface Entry {
  price: Price;
  slot: number;
  peakSinceEntry: Price;
  exitSent: boolean;
}

// Compare two prices: -1, 0 or 1 as a is below, equal to or above b.
function cmpPrice(a: Price, b: Price): number {
  const left = a.q * b.t;
  const right = b.q * a.t;
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

// Is price at least num/den times the reference price?
function atLeastRatio(price: Price, ref: Price, num: bigint, den: bigint): boolean {
  return price.q * ref.t * den >= num * ref.q * price.t;
}

// Is price at most num/den times the reference price?
function atMostRatio(price: Price, ref: Price, num: bigint, den: bigint): boolean {
  return price.q * ref.t * den <= num * ref.q * price.t;
}

// Is price strictly below num/den times the reference price?
function belowRatio(price: Price, ref: Price, num: bigint, den: bigint): boolean {
  return price.q * ref.t * den < num * ref.q * price.t;
}

const SOL = LAMPORTS_PER_SOL;
const MIN_REAL_RESERVE = 15n * SOL;
const MIN_ORDER = 12_000_000n; // 0.012 SOL: smaller buys are not worth the fees
// Pullback entries and trailing exits both move fast between the decision
// slot and the fill slot, so buys and sells share one generous slippage cap.
const MAX_SLIPPAGE_BPS = 1500;

const tracks = new Map<string, Track>(); // first-seen order
const entries = new Map<string, Entry>(); // one entry per coin, ever

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const orders = [];

    // Refresh every tracked coin from the batch-end curve state, and start
    // tracking coins whose CreateEvent we have now seen. Coins are visited
    // in first-seen order so decisions are deterministic.
    for (const curve of state.curves.values()) {
      if (curve.created_slot === null) continue;
      if (curve.virtual_quote_reserves <= 0n || curve.virtual_token_reserves <= 0n) continue;
      const price: Price = { q: curve.virtual_quote_reserves, t: curve.virtual_token_reserves };
      const track = tracks.get(curve.mint);
      if (track === undefined) {
        tracks.set(curve.mint, {
          mint: curve.mint,
          createdSlot: curve.created_slot,
          launch: price,
          peak: price,
          lowSincePeak: price,
          price,
        });
        continue;
      }
      track.price = price;
      if (cmpPrice(price, track.peak) > 0) {
        track.peak = price;
        track.lowSincePeak = price;
      } else if (cmpPrice(price, track.lowSincePeak) < 0) {
        track.lowSincePeak = price;
      }
      const entry = entries.get(curve.mint);
      if (entry !== undefined && cmpPrice(price, entry.peakSinceEntry) > 0) {
        entry.peakSinceEntry = price;
      }
    }

    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    // Cash and position slots we have already promised to orders in this
    // reply; the state helpers only know about orders from earlier batches.
    let freeCash = state.freeCashLamports();
    let committed = state.committedPositionCount();

    // Exits first: sell the whole position when any exit rule triggers.
    // Each exit is sent once; if the market refuses it we do not resend.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      const entry = entries.get(mint);
      const track = tracks.get(mint);
      if (entry === undefined || track === undefined || entry.exitSent) continue;
      const price = track.price;
      const trailingStop = belowRatio(price, entry.peakSinceEntry, 88n, 100n);
      const hardStop = belowRatio(price, entry.price, 70n, 100n);
      const takeProfit = atLeastRatio(price, entry.price, 200n, 100n);
      const timeStop = slot - entry.slot >= 800;
      if (!trailingStop && !hardStop && !takeProfit && !timeStop) continue;
      entry.exitSent = true;
      freeCash -= txFee;
      orders.push({
        side: 'sell' as const,
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }

    // Entries: a proven coin in a pullback that has started to bounce.
    for (const track of tracks.values()) {
      if (orders.length >= maxOrders) break;
      if (committed >= state.hello.caps.max_open_positions) break;
      if (entries.has(track.mint)) continue;
      const curve = state.curves.get(track.mint);
      if (curve === undefined || curve.complete) continue;

      const age = slot - track.createdSlot;
      if (age < 50 || age > 30000) continue;
      if (curve.trades < 20) continue;
      if (curve.real_quote_reserves < MIN_REAL_RESERVE) continue;
      // The coin must have proven itself: peak at least 3.5x launch.
      if (!atLeastRatio(track.peak, track.launch, 7n, 2n)) continue;
      // Now in a real pullback: 15%..60% below that peak...
      if (!atMostRatio(track.price, track.peak, 85n, 100n)) continue;
      if (!atLeastRatio(track.price, track.peak, 40n, 100n)) continue;
      // ...but still at or above launch, and bouncing off the low.
      if (cmpPrice(track.price, track.launch) < 0) continue;
      if (!atLeastRatio(track.price, track.lowSincePeak, 105n, 100n)) continue;

      // Stake by reserve depth, capped by the per-coin buy cap for this slot.
      let stake = 350_000_000n; // 0.35 SOL
      if (curve.real_quote_reserves >= 40n * SOL) stake = 800_000_000n;
      else if (curve.real_quote_reserves >= 20n * SOL) stake = 550_000_000n;
      const cap = state.maxBuyLamports(track.mint);
      const amount = stake < cap ? stake : cap;
      if (amount < MIN_ORDER) continue;
      if (freeCash < amount + txFee) continue;

      entries.set(track.mint, {
        price: track.price,
        slot,
        peakSinceEntry: track.price,
        exitSent: false,
      });
      freeCash -= amount + txFee;
      committed += 1;
      orders.push({
        side: 'buy' as const,
        mint: track.mint,
        quote_lamports: amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }

    return orders;
  },
});
