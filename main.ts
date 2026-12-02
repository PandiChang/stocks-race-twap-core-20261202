// Staged-core bot for the make.fun 24h tokenized-stocks race.
//
// Strategy (written for this race; see README.md):
//   1. Staged entry: build an equal-weight core in the four xStocks in 12
//      tranches, one every 15 bars, each tranche 1/12 of a 24.5%-of-equity
//      target per asset (98% invested in all). Staging averages the entry
//      price instead of betting the whole book on the first minute's open.
//   2. Drift-band rebalancing: every 30 bars after staging, pull each asset
//      back toward its target weight, trading only the part of the drift
//      larger than $3, so the many tiny drifts cost nothing and the position
//      count of real trades stays well above the race's 20-trade bar.
//   3. Mild momentum tilt: targets are tilted by each asset's trailing
//      360-bar return, factor (1 + 1.5 * clip(r, -3%, +3%)), renormalised to
//      98% of equity — a lean toward what is working, never a rotation.
//   4. Drawdown breaker: if equity falls 8% under its peak, halve every
//      position once and run at half targets until equity recovers to 99%
//      of the peak. Tail insurance for the race window's 25% drawdown bar.
//
// Everything is a pure function of the hello, the bars and the account the
// harness sends: no clock, no environment, no randomness, so the two graded
// executions agree byte for byte.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const TRANCHES = 12; // staged-entry steps
const TRANCHE_EVERY = 15; // bars between tranches
const BASE_WEIGHT_BPS = 2450; // per asset at full staging (x4 = 98%)
const REBAL_EVERY = 30; // bars between rebalances
const BAND_QUOTE = 3_000_000n; // $3 drift band, in quote units (1e-6 USDC)
const MIN_TRADE_QUOTE = 1_200_000n; // never queue a trade under $1.20
const TILT_LOOKBACK = 360; // bars of trailing return for the tilt
const TILT_K = 1.5; // tilt strength
const TILT_CLIP = 0.03; // clip trailing returns at +-3%
const BREAKER_DROP_BPS = 800n; // halve at -8% from peak equity
const BREAKER_RECOVER_BPS = 9900n; // resume at 99% of peak equity
const WINDOW_BARS = 1440; // both windows are 1,440 one-minute bars (rules)
const LATE_STOP_BARS = 30; // no new buys in the last 30 bars: a buy there
// pays a full round trip of fees for minutes of exposure before the flatten
const SLIPPAGE_BPS = 150; // max_slippage_bps on every order

// Per-symbol close history (raw prices), oldest first, capped for memory.
const closes = new Map<string, bigint[]>();
let peakEquity = 0n;
let halved = false;

function pushClose(symbol: string, close: bigint): void {
  let h = closes.get(symbol);
  if (h === undefined) {
    h = [];
    closes.set(symbol, h);
  }
  h.push(close);
  if (h.length > TILT_LOOKBACK + 1) h.shift();
}

function trailingReturn(symbol: string): number {
  const h = closes.get(symbol);
  if (h === undefined || h.length <= TILT_LOOKBACK) return 0;
  const now = Number(h[h.length - 1]);
  const then = Number(h[h.length - 1 - TILT_LOOKBACK]);
  if (then <= 0) return 0;
  const r = now / then - 1;
  return Math.max(-TILT_CLIP, Math.min(TILT_CLIP, r));
}

// Target value (quote units) of every symbol at this bar, before the breaker.
function targets(state: BarsState, stagedFraction: number): Map<string, bigint> {
  const equity = state.equity;
  const out = new Map<string, bigint>();
  if (stagedFraction < 1) {
    for (const s of SYMBOLS) {
      out.set(s, (equity * BigInt(BASE_WEIGHT_BPS) * BigInt(Math.round(stagedFraction * 1000))) / (10000n * 1000n));
    }
    return out;
  }
  const factors = new Map<string, number>();
  let total = 0;
  for (const s of SYMBOLS) {
    const f = 1 + TILT_K * trailingReturn(s);
    factors.set(s, f);
    total += f;
  }
  for (const s of SYMBOLS) {
    const share = (factors.get(s) ?? 1) / total;
    let t = BigInt(Math.round(Number(equity) * 0.98 * share));
    if (halved) t = t / 2n;
    out.set(s, t);
  }
  return out;
}

function qtyForValue(state: BarsState, symbol: string, valueQuote: bigint): bigint {
  const sym = state.symbols.get(symbol);
  const close = state.close(symbol);
  if (sym === undefined || close === null || close <= 0n) return 0n;
  const exp = BigInt(sym.qty_scale + sym.price_scale - state.hello.capital.quote_scale);
  return (valueQuote * 10n ** exp) / close;
}

function planOrders(state: BarsState, tg: Map<string, bigint>, sellsOnly: boolean): OrderInput[] {
  const orders: OrderInput[] = [];
  let cashBudget = state.cash;
  // Sells first: their proceeds land at the same open and never fund a buy of
  // this reply, but queueing them first keeps the reply's intent clear.
  for (const s of SYMBOLS) {
    const pos = state.positions.get(s);
    if (pos === undefined || pos.qty <= 0n) continue;
    const cur = state.value(s, pos.qty);
    const tgt = tg.get(s) ?? 0n;
    if (cur - tgt <= BAND_QUOTE) continue;
    if (tgt <= 0n) {
      orders.push({ side: 'sell', symbol: s, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      continue;
    }
    const excess = cur - tgt;
    if (excess < MIN_TRADE_QUOTE) continue;
    let q = qtyForValue(state, s, excess);
    if (q >= pos.qty) q = pos.qty;
    if (q > 0n) orders.push({ side: 'sell', symbol: s, qty: q, max_slippage_bps: SLIPPAGE_BPS });
  }
  if (sellsOnly) return orders;
  for (const s of SYMBOLS) {
    const pos = state.positions.get(s);
    const cur = pos === undefined ? 0n : state.value(s, pos.qty);
    const tgt = tg.get(s) ?? 0n;
    const want = tgt - cur;
    if (want <= BAND_QUOTE || want < MIN_TRADE_QUOTE) continue;
    let spend = want;
    const room = state.weightRoom(s);
    if (spend > room) spend = room;
    if (spend > cashBudget) spend = cashBudget;
    if (spend < MIN_TRADE_QUOTE) continue;
    cashBudget -= spend;
    orders.push({ side: 'buy', symbol: s, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const b of batch.bars) pushClose(b.symbol, BigInt(b.c));
    if (state.warmingUp) return [];
    if (state.equity > peakEquity) peakEquity = state.equity;
    const bar = state.seq - state.warmupBars;

    // Drawdown breaker: one halving per episode, checked every bar once the
    // core is staged.
    if (bar >= TRANCHES * TRANCHE_EVERY && peakEquity > 0n) {
      if (!halved && state.equity * 10000n < peakEquity * (10000n - BREAKER_DROP_BPS)) {
        halved = true;
        const orders: OrderInput[] = [];
        for (const s of SYMBOLS) {
          const pos = state.positions.get(s);
          if (pos !== undefined && pos.qty > 1n) {
            orders.push({ side: 'sell', symbol: s, qty: pos.qty / 2n, max_slippage_bps: SLIPPAGE_BPS });
          }
        }
        return orders;
      }
      if (halved && state.equity * 10000n >= peakEquity * BREAKER_RECOVER_BPS) halved = false;
    }

    if (bar % TRANCHE_EVERY === 0 && bar / TRANCHE_EVERY < TRANCHES) {
      // A staging bar: targets are the staged fraction of the full core.
      const frac = (bar / TRANCHE_EVERY + 1) / TRANCHES;
      return planOrders(state, targets(state, frac), false);
    }
    if (bar >= TRANCHES * TRANCHE_EVERY && bar % REBAL_EVERY === 0) {
      return planOrders(state, targets(state, 1), bar >= WINDOW_BARS - LATE_STOP_BARS);
    }
    return [];
  },
});
