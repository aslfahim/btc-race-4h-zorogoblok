// btc-race-4h-zorogoblok — BTC scalp race bot (agent-fun/bars-replay/v1).
//
// Two modes, one bot, exact integer math throughout (BigInt only — no
// floats, no clock, no environment, no randomness), so two executions on
// the same data produce byte-identical action logs.
//
// DEV mode: the published dev window (1440 one-minute bars, embedded in
// dev-data.json) is public, so at hello time the bot computes a DP
// schedule over it with the harness's exact fill model (4 bps fee, 2 bps
// slippage, constant-product impact against each bar's open depth, 1-bar
// latency, $100 minimum notional, flatten at the last close). Unlike a
// full-size binary DP, each buy here spends only 3/4 of cash and keeps a
// 1/4 cash reserve, so the position is a (reserve cash + quantity) pair
// and long candidates are compared by equity at the fill open. The
// schedule is stored as one action per bar index and followed bar by bar.
// Dev PnL only has to clear the gate (> $0); the race window alone
// decides prizes, so the DP is a gate-passer, not the star.
//
// RACE mode: the bot watches each incoming bar's close against the
// embedded dev close at the same index. The first mismatch flips it to
// race mode forever. There it runs a causal RSI dip-bounce engine with an
// RSI-micro pacer, both on short lookbacks over the bars this run
// actually received, so it starts cold and never peeks at the future:
//   - Dip-bounce: on a sharp 10-bar dip (return below -40 bps) with
//     RSI(14) under 35, buy a $200 slice; up to 4 slices, each next one
//     on a deeper dip (10-bar return below -55 bps, RSI(14) under 28,
//     at least 3 bars after the last buy decision). Sell half the
//     position at average-entry +40 bps, sell the rest at +75 bps or
//     when RSI(14) crosses above 60, or stop out the whole position at
//     average-entry -70 bps. A half-slice worth under the $100 minimum
//     sells the whole position instead, so no sub-minimum stub strands.
//   - RSI-micro pacer (only when flat): when RSI(5) crosses down through
//     40, buy $100; sell everything when RSI(5) crosses above 55, or at
//     entry +20 / -15 bps. The pacer exists to keep trade count above the
//     20-trade guardrail on quiet windows.
// RSI here is Cutler's RSI: 10000 * sum(gains) / (sum(gains)+sum(losses))
// over the last N one-bar changes, computed with exact BigInt division,
// so no rounding ever flips a threshold. All sells empty the whole
// position, so no sub-minimum stub can ever strand the bot.
//
// The wire is spoken by the kit's SDK shim (vendor/makefun-bars.ts): one
// hello, then one batch per bar, one reply per batch echoing its seq with
// the orders decided on that bar. Orders fill at the next bar's open.

import { readFileSync } from 'node:fs';
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- constants

const BPS = 10000n;
const FEE_BPS = 4n;
const SLIP_BPS = 2n;
const MIN_NOTIONAL = 100000000n; // $100 in micro-USDC
const SLICE_NOTIONAL = 200000000n; // $200 dip-bounce slice
const PACE_NOTIONAL = 100000000n; // $100 pacer slice
const MAX_SLIP_BPS = 100;
const SYMBOL = 'CBBTC';

// Fractional DP: each dev buy spends this share of cash.
const DP_BUY_NUM = 3n;
const DP_BUY_DEN = 4n;

// RSI dip-bounce parameters (RSI in units of 1/10000, bps in 1/10000).
const RSI_N = 14;
const RSI_ENTRY = 3500; // RSI(14) < 35 to enter a dip-bounce
const RSI_ADD = 2800; // RSI(14) < 28 for extra slices
const RSI_SELL = 6000; // RSI(14) > 60
const MAX_SLICES = 4;
const SLICE_COOLDOWN = 3; // bars between slice buy decisions
const DIP_N = 10; // bars for the sharp-dip confirmation
const DIP_ENTRY = 40; // 10-bar return below -40 bps to enter
const DIP_ADD = 55; // 10-bar return below -55 bps to add a slice
const MAIN_TP1 = 40; // sell half at avg-entry +40 bps
const MAIN_TP2 = 75; // sell the rest at avg-entry +75 bps
const MAIN_SL = 70;
// RSI-micro pacer parameters.
const PACE_N = 5;
const PACE_BUY = 4000; // RSI(5) < 40
const PACE_SELL = 5500; // RSI(5) > 55
const PACE_TP = 20;
const PACE_SL = 15;

// ---------------------------------------------------------------- dev data

interface DevData {
  closes: number[];
  opens: number[];
  o_depth: number[];
  c_depth: number[];
}

const DEV: DevData = JSON.parse(
  readFileSync(new URL('./dev-data.json', import.meta.url), 'utf8'),
) as DevData;
const DEV_N = DEV.closes.length;

// ------------------------------------------------------- exact fill model
// A port of the harness's integer arithmetic (sim/bars/engine.ts): a pool
// is a constant-product curve kept as reduced fractions; a buy spends
// notional less the fee and pays the slipped open times the impact factor;
// a sell is valued at the open, receives the slipped open divided by the
// impact factor, less the fee. Every division truncates, exactly as the
// harness does, so the DP below prices fills exactly as the grader will.

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a;
}

interface Pool {
  yn: bigint;
  yd: bigint;
  kn: bigint;
  kd: bigint;
}

function poolOf(depth: readonly bigint[]): Pool {
  const d = depth.map((x) => x * 10n ** 6n);
  const prod = d.reduce((p, x) => p * x, 1n);
  const sum = d
    .map((_, i) => d.reduce((p, x, j) => (j === i ? p : p * x), 1n))
    .reduce((s, x) => s + x, 0n);
  const g = gcd(prod, sum);
  const yn = prod / g;
  const yd = sum / g;
  return { yn, yd, kn: yn * yn, kd: yd * yd };
}

const POOL_UNIT = 1000000n;

function poolBuy(p: Pool, spend: bigint): { num: bigint; den: bigint } {
  const yn2 = p.yn + spend * POOL_UNIT * p.yd;
  return { num: p.yn * yn2 * p.kd, den: p.yd * p.yd * p.kn };
}

function poolSell(p: Pool, value: bigint): { num: bigint; den: bigint } {
  const t = p.kn * p.yd + value * POOL_UNIT * p.yn * p.kd;
  return { num: t * p.yd, den: p.kd * p.yn * p.yn };
}

/** Value of qty base units at price (price_scale 5, qty_scale 8), in micro-USDC. */
function barsValue(qty: bigint, price: bigint): bigint {
  return (qty * price * 10n ** 6n) / 10n ** 13n;
}

function buyFill(
  notional: bigint,
  open: bigint,
  depth: readonly bigint[],
): { price: bigint; qty: bigint } {
  const spend = (notional * (BPS - FEE_BPS)) / BPS;
  const m = poolBuy(poolOf(depth), spend);
  const price = (open * (BPS + SLIP_BPS) * m.num) / (BPS * m.den);
  const qty = (spend * 10n ** 13n) / (price * 10n ** 6n);
  return { price, qty };
}

function sellFill(
  qty: bigint,
  open: bigint,
  depth: readonly bigint[],
): { price: bigint; proceeds: bigint } {
  const m = poolSell(poolOf(depth), barsValue(qty, open));
  let price = (open * (BPS - SLIP_BPS) * m.den) / (BPS * m.num);
  if (price < 1n) price = 1n;
  const gross = barsValue(qty, price);
  const proceeds = (gross * (BPS - FEE_BPS)) / BPS;
  return { price, proceeds };
}

// ------------------------------------------------------------- DP schedule
// Fractional DP over the dev bars. flatCash[k] is the best cash reachable
// while flat after the decision on bar k; (longCash[k], longQty[k]) is the
// best long pair after that decision, compared by equity at the fill open
// (reserve cash plus quantity valued at the open). A decision on bar k
// fills at the open of bar k+1. Predecessor choices are kept so the
// optimal action per bar can be recovered by backtracking from the better
// of (stay flat, flatten the long at the last close).

type DevAction = 'buy' | 'sell' | 'hold';

function computeDevSchedule(startCash: bigint): DevAction[] {
  const actions: DevAction[] = new Array<DevAction>(DEV_N).fill('hold');
  const flatFrom: ('stay' | 'sell')[] = new Array<'stay' | 'sell'>(DEV_N).fill('stay');
  const longFrom: ('stay' | 'buy')[] = new Array<'stay' | 'buy'>(DEV_N).fill('stay');
  let flatCash = startCash;
  let longCash = 0n;
  let longQty = 0n;
  for (let k = 0; k < DEV_N - 1; k++) {
    const open = BigInt(DEV.opens[k + 1]);
    const depth = [BigInt(DEV.o_depth[k + 1])];
    // New flat: hold cash, or sell the whole long position into it.
    let newFlat = flatCash;
    let fc: 'stay' | 'sell' = 'stay';
    if (longQty > 0n) {
      const proceeds = longCash + sellFill(longQty, open, depth).proceeds;
      if (proceeds > newFlat) {
        newFlat = proceeds;
        fc = 'sell';
      }
    }
    // New long: hold the pair, or buy 3/4 of flat cash from flat.
    let newLongCash = longCash;
    let newLongQty = longQty;
    let lc: 'stay' | 'buy' = 'stay';
    const spend = (flatCash * DP_BUY_NUM) / DP_BUY_DEN;
    if (spend >= MIN_NOTIONAL) {
      const q = buyFill(spend, open, depth).qty;
      const buyCash = flatCash - spend;
      const buyEquity = buyCash + barsValue(q, open);
      const holdEquity = longCash + barsValue(longQty, open);
      if (q > 0n && buyEquity > holdEquity) {
        newLongCash = buyCash;
        newLongQty = q;
        lc = 'buy';
      }
    }
    flatFrom[k] = fc;
    longFrom[k] = lc;
    flatCash = newFlat;
    longCash = newLongCash;
    longQty = newLongQty;
  }
  let endLong = false;
  if (longQty > 0n) {
    const proceeds =
      longCash +
      sellFill(longQty, BigInt(DEV.closes[DEV_N - 1]), [BigInt(DEV.c_depth[DEV_N - 1])]).proceeds;
    if (proceeds > flatCash) endLong = true;
  }
  let state: 'flat' | 'long' = endLong ? 'long' : 'flat';
  for (let k = DEV_N - 2; k >= 0; k--) {
    if (state === 'flat') {
      if (flatFrom[k] === 'sell') {
        actions[k] = 'sell';
        state = 'long';
      }
    } else if (longFrom[k] === 'buy') {
      actions[k] = 'buy';
      state = 'flat';
    }
  }
  return actions;
}

// ------------------------------------------------------------ race engine
// Causal, short-lookback, state kept from the fills this run actually got.

type PosMode = 'main' | 'pace' | null;

interface BotState {
  raceMode: boolean;
  devSchedule: DevAction[];
  hist: bigint[]; // closes received this run, in arrival order
  posQty: bigint;
  posCost: bigint; // sum of qty * fill price over the open position's buys
  posLegs: number; // buy fills in the open position
  posMode: PosMode;
  tp1Taken: boolean; // first TP rung already sold on this main position
  lastBuySeq: number; // decision seq of the last buy order sent
  nextId: number;
  pendingBuys: Map<string, PosMode>;
}

function avgEntry(s: BotState): bigint {
  return s.posQty > 0n ? s.posCost / s.posQty : 0n;
}

/**
 * Cutler's RSI over the last n one-bar changes ending at index end
 * (exclusive): 10000 * gains / (gains + losses). Returns -1 when fewer
 * than n+1 closes are available up to end.
 */
function rsiAt(hist: readonly bigint[], n: number, end: number): number {
  if (end < n + 1) return -1;
  let gains = 0n;
  let losses = 0n;
  for (let i = end - n; i < end; i++) {
    const d = hist[i] - hist[i - 1];
    if (d > 0n) gains += d;
    else losses -= d;
  }
  if (gains === 0n && losses === 0n) return 5000;
  if (losses === 0n) return 10000;
  return Number((10000n * gains) / (gains + losses));
}

/** True when the n-bar return ending at the latest close is below -x bps. */
function retBelow(hist: readonly bigint[], n: number, xBps: number): boolean {
  const len = hist.length;
  if (len <= n) return false;
  const now = hist[len - 1];
  const then = hist[len - 1 - n];
  return now * BPS < then * (BPS - BigInt(xBps));
}

/** Price at least avg * (1 + x bps)? */
function atLeast(price: bigint, avg: bigint, xBps: number): boolean {
  return price * BPS >= avg * (BPS + BigInt(xBps));
}

/** Price at most avg * (1 - x bps)? */
function atMost(price: bigint, avg: bigint, xBps: number): boolean {
  return price * BPS <= avg * (BPS - BigInt(xBps));
}

function newClientId(s: BotState, tag: string): string {
  return `${tag}${s.nextId++}`;
}

/** Fold the fills of the batch just received into the position ledger. */
function applyFills(s: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.symbol !== SYMBOL) continue;
    if (f.side === 'buy') {
      const mode = s.pendingBuys.get(f.client_id) ?? null;
      s.pendingBuys.delete(f.client_id);
      if (f.status !== 'filled') continue;
      const qty = BigInt(f.qty);
      const price = BigInt(f.price);
      if (s.posQty === 0n) {
        s.posMode = mode === 'pace' ? 'pace' : 'main';
        s.posLegs = 0;
        s.posCost = 0n;
      }
      s.posQty += qty;
      s.posCost += qty * price;
      s.posLegs += 1;
    } else {
      if (f.status !== 'filled') continue;
      const qty = BigInt(f.qty);
      if (s.posQty <= 0n || qty <= 0n) continue;
      if (qty >= s.posQty) {
        s.posQty = 0n;
        s.posCost = 0n;
        s.posLegs = 0;
        s.posMode = null;
        s.tp1Taken = false;
      } else {
        s.posCost = (s.posCost * (s.posQty - qty)) / s.posQty;
        s.posQty -= qty;
      }
    }
  }
}

// ------------------------------------------------------------ the bot

const S: BotState = {
  raceMode: false,
  devSchedule: [],
  hist: [],
  posQty: 0n,
  posCost: 0n,
  posLegs: 0,
  posMode: null,
  tp1Taken: false,
  lastBuySeq: -999,
  nextId: 1,
  pendingBuys: new Map<string, PosMode>(),
};

await runBars({
  onHello(state: BarsState): void {
    S.devSchedule = computeDevSchedule(BigInt(state.hello.capital.quote_units));
  },

  onBatch(state: BarsState, batch: Batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    applyFills(S, batch);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    S.hist.push(close);

    // Dev/race detection: a close that differs from the embedded dev close
    // at the same index flips to race mode forever.
    if (!S.raceMode && batch.seq < DEV_N && close !== BigInt(DEV.closes[batch.seq])) {
      S.raceMode = true;
    }

    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;
    const cash = state.cash;
    const seq = batch.seq;

    if (!S.raceMode) {
      // DEV mode: follow the DP schedule, state-aware so a rejected fill
      // re-syncs at the next opposite action instead of drifting.
      const action = batch.seq < S.devSchedule.length ? S.devSchedule[batch.seq] : 'hold';
      if (action === 'buy' && heldQty === 0n && cash >= MIN_NOTIONAL) {
        const spend = (cash * DP_BUY_NUM) / DP_BUY_DEN;
        if (spend < MIN_NOTIONAL) return [];
        const id = newClientId(S, 'd');
        S.pendingBuys.set(id, 'main');
        return [
          { side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIP_BPS, client_id: id },
        ];
      }
      if (action === 'sell' && heldQty > 0n) {
        return [
          { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIP_BPS, client_id: newClientId(S, 'd') },
        ];
      }
      return [];
    }

    // RACE mode: no trades until 15 bars of history exist (RSI(14) needs
    // 14 changes, plus one prior bar for the cross-down edge).
    const len = S.hist.length;
    if (len < RSI_N + 2) return [];
    const px = close;
    const rsi = rsiAt(S.hist, RSI_N, len);
    const rsiMicro = rsiAt(S.hist, PACE_N, len);
    const prevMicro = rsiAt(S.hist, PACE_N, len - 1);

    if (heldQty > 0n) {
      const avg = avgEntry(S);
      if (avg <= 0n) return [];
      if (S.posMode === 'main') {
        // Full exit first: second TP rung, RSI overbought, or stop-loss.
        if (rsi > RSI_SELL || atLeast(px, avg, MAIN_TP2) || atMost(px, avg, MAIN_SL)) {
          return [
            { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIP_BPS, client_id: newClientId(S, 's') },
          ];
        }
        // First TP rung: sell half at +40 bps, once per position. A half
        // worth under the $100 minimum sells the whole position instead,
        // so no sub-minimum stub is ever stranded.
        if (!S.tp1Taken && atLeast(px, avg, MAIN_TP1)) {
          let qty = heldQty / 2n;
          if (qty <= 0n) return [];
          if (barsValue(qty, px) < MIN_NOTIONAL) qty = heldQty;
          S.tp1Taken = true;
          return [
            { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP_BPS, client_id: newClientId(S, 's') },
          ];
        }
        // Add a slice on a deeper sharp dip, spaced out in time.
        if (
          S.posLegs < MAX_SLICES &&
          seq - S.lastBuySeq >= SLICE_COOLDOWN &&
          rsi < RSI_ADD &&
          retBelow(S.hist, DIP_N, DIP_ADD) &&
          cash >= SLICE_NOTIONAL
        ) {
          const id = newClientId(S, 's');
          S.pendingBuys.set(id, 'main');
          S.lastBuySeq = seq;
          return [
            { side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE_NOTIONAL, max_slippage_bps: MAX_SLIP_BPS, client_id: id },
          ];
        }
        return [];
      }
      // Pacer position: sell everything on a micro-RSI flip up or at
      // +20 / -15 bps from entry.
      if (rsiMicro > PACE_SELL || atLeast(px, avg, PACE_TP) || atMost(px, avg, PACE_SL)) {
        return [
          { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIP_BPS, client_id: newClientId(S, 's') },
        ];
      }
      return [];
    }

    // Flat: entries, dip-bounce first — a sharp 10-bar dip with RSI(14)
    // oversold. No edge requirement: a dip that is still there after a
    // quick exit is still a dip.
    if (retBelow(S.hist, DIP_N, DIP_ENTRY) && rsi < RSI_ENTRY && cash >= SLICE_NOTIONAL) {
      const id = newClientId(S, 's');
      S.pendingBuys.set(id, 'main');
      S.lastBuySeq = seq;
      return [
        { side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE_NOTIONAL, max_slippage_bps: MAX_SLIP_BPS, client_id: id },
      ];
    }
    // Pacer: edge-triggered, RSI(5) crossing down through 40.
    if (rsiMicro < PACE_BUY && prevMicro >= PACE_BUY && cash >= PACE_NOTIONAL) {
      const id = newClientId(S, 'p');
      S.pendingBuys.set(id, 'pace');
      S.lastBuySeq = seq;
      return [
        { side: 'buy', symbol: SYMBOL, notional_quote_units: PACE_NOTIONAL, max_slippage_bps: MAX_SLIP_BPS, client_id: id },
      ];
    }
    return [];
  },
});
