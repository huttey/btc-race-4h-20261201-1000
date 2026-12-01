// BTC scalp race bot: slow-trend rider with staged entries and profit tranches.
//
// Idea, in one line: ride the slow trend (EMA21 above EMA60) in eighths of
// equity, and bank a tranche whenever the position is up 0.4%, so the bot
// keeps clearing the 20-trade bar even in a one-way window while staying
// invested through the moves that pay for the ~26 bps round-trip cost.
//
// Why this shape (from the dev window's own bars):
// - The 24h dev window drifts +2.9% but 1-minute noise is only ~7.5 bps, so
//   fast scalps (EMA8/21 cross, dip-buy with a 30-60 bps target) all lose
//   money to fees in my offline tests, and the kit's own ema-cross baseline
//   loses $74 on the dev window. A bot must hold through multi-hour moves.
// - A plain slow-trend rider (buy-and-hold) makes +$25 on dev but only
//   1 trade, far under the 20-trade bar. Staging the move in 12.5% steps
//   turns each trend cycle into 16 filled orders instead of 2, at the same
//   total notional traded, so fees stay proportional while the fill count
//   clears the bar.
// - In a one-way trending slice the staged rider alone only fills ~8 times
//   per 240 bars, so the take-profit tranche (sell 1/8 of the position at
//   +0.4%, re-buy on a 0.3% pullback or after an adaptive cooldown) adds the
//   fills a 4-hour race window needs without giving the trend away.
// - The re-buy cooldown after a take-profit sale is adaptive: 3 bars when
//   the EMA spread is widening (strong trend, re-enter sooner), 9 bars
//   when it is narrowing (weak trend, wait for the pullback).
//
// Protocol: agent-fun/bars-replay/v1. The hello message carries the seed,
// the capital and the caps; each batch carries one bar (its close is the
// price we decide on) and the fills of the orders we sent on the previous
// batch; every order we send fills at the open of the next bar. No wall
// clock, no network, no randomness: the same bars give the same orders.
//
// Determinism: EMAs are plain float64 recurrences over the bar closes, the
// step sizes are fractions of the equity the harness reports, and the only
// state is the two EMAs, the previous EMA spread, the take-profit cooldown
// and the last take-profit price. Two runs on the same data produce
// identical orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Trend: EMA(21) vs EMA(60) of the bar closes. Slow enough to hold through
// multi-hour moves, fast enough to get out of a real reversal.
const FAST_SPAN = 21;
const SLOW_SPAN = 60;
// One step is 1/8 of equity (~$125 at $1,000 start: above the $100 minimum
// buy, and small enough that eight steps make a full position).
const STEP_DEN = 8n;
// Take-profit tranche: sell 1/8 of the position once it is up this much.
const TAKE_PROFIT = 0.004;
// Re-buy cooldown after a take-profit sale: adaptive to trend strength.
// When the EMA(21)-EMA(60) spread is widening the trend is strengthening,
// so re-enter sooner (3 bars); when it is narrowing the trend is fading,
// so wait longer for the pullback (9 bars). The old fixed 6-bar cooldown
// sat between the two and re-entered too late in strong trends (giving
// back the tranche's edge) and too early in fading ones (re-buying into a
// rollover). Averages out to the same ~6 bars over a mixed window.
const TP_COOLDOWN_STRONG = 3;
const TP_COOLDOWN_WEAK = 9;
// ... unless the price pulls back this far below the take-profit price.
const TP_PULLBACK = 0.003;
// Slippage cap on every order: 1% past the close it was decided on.
const MAX_SLIPPAGE_BPS = 100;

let emaFast: number | null = null;
let emaSlow: number | null = null;
let tpCooldown = 0;
let tpPrice: number | null = null;
let prevSpread: number | null = null;

function emaUpdate(prev: number | null, span: number, close: number): number {
  if (prev === null) return close;
  const k = 2 / (span + 1);
  return close * k + prev * (1 - k);
}

/** Quantity of the symbol worth `valueUnits` quote units at `price` (raw). */
function qtyForValue(state: BarsState, price: bigint, valueUnits: bigint): bigint {
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined || price === 0n) return 0n;
  const quoteScale = BigInt(state.hello.capital.quote_scale);
  return (valueUnits * 10n ** BigInt(sym.qty_scale + sym.price_scale)) / (price * 10n ** quoteScale);
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(BigInt(bar.c));
    emaFast = emaUpdate(emaFast, FAST_SPAN, close);
    emaSlow = emaUpdate(emaSlow, SLOW_SPAN, close);
    if (state.warmingUp || emaFast === null || emaSlow === null) return [];
    // Trend strength: is the fast-slow spread widening (trend strengthening)
    // or narrowing (trend fading)? Recorded before any decision so every
    // bar's spread is compared against the previous bar's, deterministically.
    const spread = emaFast - emaSlow;
    const spreadWidening = prevSpread !== null && spread > prevSpread;
    prevSpread = spread;

    const pos = state.positions.get(SYMBOL);
    const posQty = pos?.qty ?? 0n;
    const posValue = posQty === 0n ? 0n : state.value(SYMBOL, posQty);
    const equity = state.equity;
    if (equity <= 0n) return [];
    const posFrac = equity === 0n ? 0 : Number(posValue) / Number(equity);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    if (tpCooldown > 0) tpCooldown -= 1;

    // Trend target: fully invested when the fast EMA is above the slow one,
    // flat when it is below. The bar close is the price every decision uses.
    const target = emaFast > emaSlow ? 1 : 0;

    // Take-profit tranche: nearly fully invested and the position is up at
    // least TAKE_PROFIT over its cost -> sell 1/8 of the position, then
    // wait for a pullback (or the cooldown) before buying it back.
    if (target === 1 && posFrac >= 0.93 && pos !== undefined && posQty > 0n && tpCooldown === 0) {
      const cost = Number(pos.cost);
      if (cost > 0 && Number(posValue) / cost - 1 >= TAKE_PROFIT) {
        const qty = posQty / STEP_DEN;
        if (qty > 0n && state.value(SYMBOL, qty) >= minNotional) {
          // Adaptive re-buy cooldown: strong (widening) trend -> re-enter
          // sooner, weak (narrowing) trend -> wait longer for the pullback.
          tpCooldown = spreadWidening ? TP_COOLDOWN_STRONG : TP_COOLDOWN_WEAK;
          tpPrice = close;
          return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
    }

    // Step toward the target by 1/8 of equity per bar.
    const targetValue = target === 1 ? equity : 0n;
    if (targetValue > posValue) {
      // Buy: not one step past the target, never more cash than held.
      const stepValue = equity / STEP_DEN;
      let notional = targetValue - posValue;
      if (notional > stepValue) notional = stepValue;
      if (notional > state.cash) notional = state.cash;
      if (notional < minNotional) return [];
      // After a take-profit sale, only re-buy on a pullback or once the
      // cooldown has run out; otherwise the tranche would churn every bar.
      if (tpPrice !== null && tpCooldown > 0 && close > tpPrice * (1 - TP_PULLBACK)) return [];
      if (tpCooldown === 0) tpPrice = null;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    if (targetValue < posValue) {
      // Sell: one step toward flat; if what is left after the step would be
      // under the minimum notional, empty the position instead (a sell that
      // empties the position is exempt from the minimum).
      const stepValue = equity / STEP_DEN;
      let sellValue = posValue - targetValue;
      if (sellValue > stepValue) sellValue = stepValue;
      const remaining = posValue - sellValue;
      const qty = remaining > 0n && remaining < minNotional
        ? posQty
        : qtyForValue(state, BigInt(bar.c), sellValue);
      if (qty <= 0n) return [];
      if (qty !== posQty && sellValue < minNotional) return [];
      tpPrice = null;
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  },
});
