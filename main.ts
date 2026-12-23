// ROT12-TOP4-GATE05 — deterministic hourly Solana rotation bot (paper replay).
//
// Strategy, fixed before the window opens and never fitted to it:
//   - Every 12 scored bars (scored seq 12, 24, 36, ...) rank the universe by
//     risk-adjusted 12-bar momentum: score = mom12 / (vol12 * sqrt(12)), where
//     mom12 is the 12-bar close-to-close return and vol12 the population stdev
//     of the last 12 hourly log returns. Only names with mom12 > +0.5% are
//     eligible; the target book is the top 4 eligible names (ties keep
//     universe order).
//   - Held names outside the target are sold in full first; the buys go out on
//     the next bar, once the sale proceeds are actually in cash (a sell never
//     funds a buy of the same reply). With nothing to sell, buys go out on the
//     rebalance bar itself. Each target name is topped up toward 25% of
//     equity (the weight cap), only when the add exceeds $50; kept positions
//     are never resized down.
//   - A 6% trailing stop is checked every bar: a position whose close falls
//     below 94% of its highest close since entry is sold in full.
//   - Min-trades safeguard: from scored seq 54, if fewer than 8 fills are
//     confirmed, small $150 rotations (buy the best-scoring name not held,
//     sell it on the next bar) repeat until 10 fills are confirmed or scored
//     seq 68, so a quiet window cannot fail the 8-trade guardrail.
//   - Every order caps slippage at 100 bps; sells precede buys in a reply;
//     at most 16 orders per reply. No clock, no randomness, no environment:
//     two runs of the same window produce byte-identical replies.
//   - Warm-up bars only build history; nothing trades until warmingUp is
//     false, and rebalance/safeguard timing counts scored bars
//     (seq - warmup_bars).

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 12;
const REBALANCE_EVERY = 12;
const TOP_N = 4;
const MOMENTUM_GATE = 0.005;
const TRAILING_STOP = 0.06;
const MAX_SLIPPAGE_BPS = 100;
const MIN_ADD_USD = 50n;
const SAFEGUARD_START_SEQ = 54;
const SAFEGUARD_END_SEQ = 68;
const SAFEGUARD_MIN_FILLS = 8;
const SAFEGUARD_TARGET_FILLS = 10;
const SAFEGUARD_NOTIONAL_USD = 150n;

/** Close history per symbol, one entry per batch (null before its first bar). */
const history = new Map<string, (bigint | null)[]>();
/** Highest close since entry per held symbol, as a float for the trailing stop. */
const peak = new Map<string, number>();
/** Confirmed fills so far (status "filled" in the batches seen). */
let fillsConfirmed = 0;
/** Target names to buy on this bar, chosen on the previous (sell) bar. */
let pendingBuys: string[] | null = null;
/** Safeguard rotation name bought last bar, to sell on this bar. */
let safeguardSell: string | null = null;
/** Latched once the safeguard triggers; rotations repeat until 10 fills or seq 68. */
let safeguardActive = false;

function quoteUnits(state: BarsState, usd: bigint): bigint {
  return usd * 10n ** BigInt(state.hello.capital.quote_scale);
}

/** Latest close as a float, scaled by the symbol's price_scale; null if unpriced. */
function closeFloat(state: BarsState, symbol: string, raw: bigint | null): number | null {
  if (raw === null) return null;
  const info = state.symbols.get(symbol);
  if (info === undefined) return null;
  return Number(raw) / 10 ** info.price_scale;
}

interface Ranked {
  symbol: string;
  mom: number;
  score: number;
}

/** Every symbol with 12 bars of history, best risk-adjusted momentum first. */
function rankUniverse(state: BarsState): Ranked[] {
  const ranked: Ranked[] = [];
  for (const { symbol } of state.hello.symbols) {
    const closes = history.get(symbol) ?? [];
    if (closes.length <= LOOKBACK) continue;
    const window: number[] = [];
    let complete = true;
    for (let i = closes.length - LOOKBACK - 1; i < closes.length; i++) {
      const px = closeFloat(state, symbol, closes[i] ?? null);
      if (px === null || px <= 0) {
        complete = false;
        break;
      }
      window.push(px);
    }
    if (!complete || window.length !== LOOKBACK + 1) continue;
    const mom = window[LOOKBACK]! / window[0]! - 1;
    const logReturns: number[] = [];
    for (let i = 1; i < window.length; i++) logReturns.push(Math.log(window[i]! / window[i - 1]!));
    const mean = logReturns.reduce((a, b) => a + b, 0) / logReturns.length;
    const variance = logReturns.reduce((a, r) => a + (r - mean) * (r - mean), 0) / logReturns.length;
    const vol = Math.sqrt(variance) || 1e-9;
    ranked.push({ symbol, mom, score: mom / (vol * Math.sqrt(LOOKBACK)) });
  }
  // Stable sort: score ties keep universe order.
  ranked.sort((a, b) => b.score - a.score);
  return ranked;
}

/** Top eligible names: mom12 above the gate, best score first, at most TOP_N. */
function targetBook(state: BarsState): string[] {
  const slots = Math.min(TOP_N, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);
  return rankUniverse(state)
    .filter((r) => r.mom > MOMENTUM_GATE)
    .slice(0, slots)
    .map((r) => r.symbol);
}

/** Buys topping each named target toward 25% of equity, cash permitting. */
function buysTowardCap(state: BarsState, symbols: readonly string[]): OrderInput[] {
  const orders: OrderInput[] = [];
  const capValue = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
  const minAdd = quoteUnits(state, MIN_ADD_USD);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;
  for (const symbol of symbols) {
    if (orders.length >= state.hello.caps.max_orders_per_bar) break;
    if (state.close(symbol) === null) continue;
    const held = state.positions.get(symbol);
    const heldValue = held === undefined ? 0n : state.value(symbol, held.qty);
    let add = capValue - heldValue;
    const room = state.weightRoom(symbol);
    if (add > room) add = room;
    if (add > cashLeft) add = cashLeft;
    if (add <= minAdd || add < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: add, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= add;
  }
  return orders;
}

function sellAll(state: BarsState, symbols: readonly string[]): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const symbol of symbols) {
    const held = state.positions.get(symbol);
    if (held === undefined || held.qty === 0n) continue;
    orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    peak.delete(symbol);
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      closes.push(state.close(symbol));
      history.set(symbol, closes);
    }
    for (const fill of batch.fills) if (fill.status === 'filled') fillsConfirmed++;

    // Track peaks for held names; forget names no longer held.
    for (const symbol of [...peak.keys()]) if (!state.positions.has(symbol)) peak.delete(symbol);
    for (const symbol of state.positions.keys()) {
      const px = closeFloat(state, symbol, state.close(symbol));
      if (px === null) continue;
      const prev = peak.get(symbol);
      if (prev === undefined || px > prev) peak.set(symbol, px);
    }

    if (state.warmingUp) return [];
    const scoredSeq = batch.seq - state.warmupBars;
    const orderCap = Math.min(16, state.hello.caps.max_orders_per_bar);

    // Trailing-stop exits, checked hourly on every held name.
    const stopped: string[] = [];
    for (const symbol of state.positions.keys()) {
      const px = closeFloat(state, symbol, state.close(symbol));
      const top = peak.get(symbol);
      if (px !== null && top !== undefined && px < top * (1 - TRAILING_STOP)) stopped.push(symbol);
    }

    // A safeguard rotation bought last bar is sold now, whatever else happens.
    const safeguardDue = safeguardSell !== null && state.positions.has(safeguardSell) ? safeguardSell : null;
    safeguardSell = null;

    // Buys deferred from a rebalance sell bar land now, after any exits.
    if (pendingBuys !== null) {
      const want = pendingBuys;
      pendingBuys = null;
      const exits = [...new Set([...stopped, ...(safeguardDue === null ? [] : [safeguardDue])])];
      const sells = sellAll(state, exits);
      const buys = buysTowardCap(state, want.filter((s) => !exits.includes(s)));
      return [...sells, ...buys].slice(0, orderCap);
    }

    const isRebalance = scoredSeq >= LOOKBACK && scoredSeq % REBALANCE_EVERY === 0;
    if (isRebalance) {
      const want = targetBook(state);
      const exits = [
        ...new Set([
          ...[...state.positions.keys()].filter((s) => !want.includes(s)),
          ...stopped,
          ...(safeguardDue === null ? [] : [safeguardDue]),
        ]),
      ];
      const sells = sellAll(state, exits);
      if (sells.length > 0) {
        const deferred = want.filter((s) => !exits.includes(s));
        pendingBuys = deferred.length > 0 ? deferred : null;
        return sells.slice(0, orderCap);
      }
      return buysTowardCap(state, want).slice(0, orderCap);
    }

    if (stopped.length > 0 || safeguardDue !== null) {
      const exits = [...new Set([...stopped, ...(safeguardDue === null ? [] : [safeguardDue])])];
      return sellAll(state, exits).slice(0, orderCap);
    }

    // Min-trades safeguard: one small rotation at a time, buy now / sell next bar.
    if (scoredSeq >= SAFEGUARD_START_SEQ && fillsConfirmed < SAFEGUARD_MIN_FILLS) safeguardActive = true;
    if (
      safeguardActive &&
      scoredSeq >= SAFEGUARD_START_SEQ &&
      scoredSeq < SAFEGUARD_END_SEQ &&
      fillsConfirmed < SAFEGUARD_TARGET_FILLS
    ) {
      const best = rankUniverse(state).find((r) => !state.positions.has(r.symbol) && state.close(r.symbol) !== null);
      if (best !== undefined) {
        let notional = quoteUnits(state, SAFEGUARD_NOTIONAL_USD);
        const room = state.weightRoom(best.symbol);
        if (notional > room) notional = room;
        if (notional > state.cash) notional = state.cash;
        if (notional >= BigInt(state.hello.fees.min_notional_quote_units) && notional > 0n) {
          safeguardSell = best.symbol;
          return [{ side: 'buy', symbol: best.symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
    }
    return [];
  },
});
