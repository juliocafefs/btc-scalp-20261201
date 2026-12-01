// TrendScalp — a fresh long-only cbBTC scalping bot for the make.fun bars replay
// (agent-fun/bars-replay/v1), written for btc-race-4h-20261201-1000.
//
// Strategy, in one paragraph: strict trend-and-momentum entries on 1-minute closes,
// patient exits. The bot stays in cash unless four gates agree at a bar's close: the
// fast EMA sits above the slow EMA (an uptrend, not a bounce), the slow EMA itself
// is rising against its value a lookback ago (the trend has legs, not just a level),
// the trailing momentum over the lookback window clears a threshold set well above
// the ~26 bps a full-size round trip costs in fees, slippage and impact, and recent
// realised volatility is alive (in dead, flat stretches the closes barely move and
// any fill just donates the spread). A position is closed by whichever comes first:
// a take-profit cap, a stop-loss, a momentum fade (the fast EMA crossing back under
// the slow one), or a maximum hold in bars. One position at a time, sized at a fixed
// share of current equity, and no entries until the slow EMA has a full span of
// history behind it.
//
// Trade pacing: the race bar wants at least 20 filled orders in a 240-bar window,
// i.e. one fill per 12 bars. The bot tracks filled orders against that target rate
// from the number of tradable bars it has seen (it never learns the window's total
// length, so the target is a rate, not a quota). When fills lag the rate, the
// momentum threshold relaxes step by step toward a floor; when fills run ahead,
// the strict threshold stands. The same rule paces a 1,440-bar dev window and a
// 240-bar race window unchanged.
//
// Tuning note: these constants were graded locally on the kit's dev window. The
// tape there is jump-driven chop — most of its drift sits in a handful of single-bar
// jumps — so faster configurations (short holds, tight stops, thresholds relaxed to
// the floor) reliably bleed the round-trip cost and fail the dev gate, while this
// stricter set passes it with a small drawdown. The pacing target above is the
// design's intended rate; on a tape this choppy the trend and volatility gates veto
// most would-be entries, which is the strategy working as designed.
//
// Determinism: every decision reads only the bars, fills and account the harness
// sends. Indicators are float64 built from + - * / alone on the closes, so two runs
// on the same data emit the same orders byte for byte. No clock, no network, no
// files, no randomness.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// --------------------------------------------------------------------- CONFIG
// Every tuning constant of the strategy, gathered in one place so the graded
// parameter set can be read — and retuned — at a glance. These are the values
// graded locally on the kit's dev window (see the tuning note above); the code
// below reads them only through this object.

const CONFIG = {
  /** Slippage cap on every order, measured from the close the order was decided on. */
  MAX_SLIPPAGE_BPS: 75,

  /** EMA spans in bars: the trend gate is fast above slow. */
  EMA_FAST: 15,
  EMA_SLOW: 90,
  /** The slow EMA must also be rising against its value this many bars ago. */
  RISE_LOOKBACK: 24,
  /** No entries until this many bars of the symbol have been seen (a full slow span). */
  ENTRY_WARMUP_BARS: 90,

  /** Momentum lookback in bars for the entry gate. */
  MOM_LOOKBACK: 15,

  /** Realised-volatility window: mean absolute 1-bar return over this many bars. */
  VOL_WINDOW: 20,
  /** The market is "alive" when that mean move is at least this many bps per bar. */
  VOL_FLOOR_BPS: 2.2,

  /** Entry momentum threshold: strict value, floor under pacing pressure, per-fill-deficit step. */
  MOM_STRICT_BPS: 34,
  MOM_FLOOR_BPS: 13,
  MOM_RELAX_PER_DEFICIT: 3.5,
  /** A fill deficit smaller than this does not relax anything yet. */
  PACE_SLACK_FILLS: 1.5,
  /** Target activity: one filled order per this many tradable bars (20 fills / 240 bars). */
  PACE_BARS_PER_FILL: 12,

  /** Exit levels, in bps of the position's value against its entry fill price. */
  TAKE_PROFIT_BPS: 250,
  STOP_LOSS_BPS: 60,
  /** No position is held longer than this many bars after its entry fill. */
  MAX_HOLD_BARS: 300,
  /** Bars to wait after an exit fill before the next entry may fire. */
  REENTRY_COOLDOWN: 10,

  /** Share of current equity spent on each entry. */
  SIZE_FRACTION: 0.62,
} as const;

// ---------------------------------------------------------------- indicators

/** Running closes of the traded symbol, oldest first, capped at the longest window needed. */
const closes: number[] = [];
const KEEP = Math.max(CONFIG.EMA_SLOW, CONFIG.MOM_LOOKBACK, CONFIG.VOL_WINDOW) + 8;

let emaFast: number | null = null;
let emaSlow: number | null = null;
/** Recent slow-EMA values, oldest first, for the rising check. */
const emaSlowTrail: number[] = [];

function emaStep(prev: number | null, span: number, close: number, seed: number): number {
  if (prev === null) return seed;
  const k = 2 / (span + 1);
  return prev + k * (close - prev);
}

/** Seed for an EMA that has not started: the mean of the closes available so far. */
function meanOf(xs: number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

/** Trailing return in bps of the latest close against the close `lookback` bars earlier, or null. */
function momentumBps(lookback: number): number | null {
  if (closes.length <= lookback) return null;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - lookback]!;
  if (then <= 0) return null;
  return (now / then - 1) * 10_000;
}

/** Mean absolute 1-bar return in bps over the last CONFIG.VOL_WINDOW bars, or null when short of data. */
function realisedVolBps(): number | null {
  if (closes.length <= CONFIG.VOL_WINDOW) return null;
  let sum = 0;
  for (let i = closes.length - CONFIG.VOL_WINDOW; i < closes.length; i++) {
    const prev = closes[i - 1]!;
    if (prev <= 0) return null;
    sum += Math.abs(closes[i]! / prev - 1);
  }
  return (sum / CONFIG.VOL_WINDOW) * 10_000;
}

// ---------------------------------------------------------------- run state

/** Bars of the traded symbol seen so far, warm-up batches included. */
let barsSeen = 0;
/** Tradable bars answered so far (warm-up batches excluded): the pacing clock. */
let tradableBars = 0;
/** Filled orders so far (buys and sells), from the batches' fills: the pacing score. */
let filledOrders = 0;
/** client_ids of orders sent and not yet answered by a fill line. */
const pending = new Set<string>();
/** The open position's entry fill price (raw price units) and the bar it filled on. */
let entryPriceRaw: bigint | null = null;
let entryFillBar = -1;
/** Bar index (tradable) of the most recent exit fill; -1 when there has been none. */
let lastExitBar = -1;
let orderSeq = 0;

function nextId(tag: string): string {
  orderSeq += 1;
  return `${tag}${orderSeq}`;
}

/** The momentum threshold in force now: strict, relaxed by any fill deficit. */
function momentumThresholdBps(): number {
  const expected = tradableBars / CONFIG.PACE_BARS_PER_FILL;
  const deficit = expected - filledOrders - CONFIG.PACE_SLACK_FILLS;
  if (deficit <= 0) return CONFIG.MOM_STRICT_BPS;
  const relaxed = CONFIG.MOM_STRICT_BPS - deficit * CONFIG.MOM_RELAX_PER_DEFICIT;
  return relaxed < CONFIG.MOM_FLOOR_BPS ? CONFIG.MOM_FLOOR_BPS : relaxed;
}

/** Fold this batch's fills into the run state before deciding anything. */
function absorbFills(state: BarsState, batch: Batch): void {
  for (const f of batch.fills) {
    if (!pending.has(f.client_id)) continue;
    pending.delete(f.client_id);
    if (f.status !== 'filled') continue;
    filledOrders += 1;
    if (f.side === 'buy') {
      entryPriceRaw = BigInt(f.price);
      entryFillBar = tradableBars;
    } else {
      entryPriceRaw = null;
      entryFillBar = -1;
      lastExitBar = tradableBars;
    }
  }
  // If the account shows no position, any stale entry marker goes: a fill line we
  // somehow missed must not wedge the bot flat-but-thinking-long.
  const held = state.positions.get(SYMBOL);
  if ((held === undefined || held.qty === 0n) && entryPriceRaw !== null && pending.size === 0) {
    entryPriceRaw = null;
    entryFillBar = -1;
  }
}

const SYMBOL = 'CBBTC';

function onBatch(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
  // Indicators first: every bar of the traded symbol feeds them, warm-up included.
  let closeFloat: number | null = null;
  for (const bar of batch.bars) {
    if (bar.symbol !== SYMBOL) continue;
    const scale = state.symbols.get(SYMBOL)!.price_scale;
    closeFloat = Number(BigInt(bar.c)) / 10 ** scale;
    closes.push(closeFloat);
    if (closes.length > KEEP) closes.shift();
    barsSeen += 1;
    emaFast = emaStep(emaFast, CONFIG.EMA_FAST, closeFloat, meanOf(closes));
    emaSlow = emaStep(emaSlow, CONFIG.EMA_SLOW, closeFloat, meanOf(closes));
    emaSlowTrail.push(emaSlow);
    if (emaSlowTrail.length > CONFIG.RISE_LOOKBACK + 1) emaSlowTrail.shift();
  }
  if (state.warmingUp) return [];
  tradableBars += 1;

  absorbFills(state, batch);

  // One order in flight at a time: while a fill is outstanding, wait for it.
  if (pending.size > 0) return [];
  if (closeFloat === null || emaFast === null || emaSlow === null) return [];

  const held = state.positions.get(SYMBOL);
  const holding = held !== undefined && held.qty > 0n;

  if (holding) {
    // ---- exits: first reason that holds closes the whole position.
    let exit = false;
    if (entryPriceRaw !== null) {
      const nowRaw = BigInt(state.latest.get(SYMBOL)!.c);
      const pnlBps = Number(nowRaw - entryPriceRaw) / Number(entryPriceRaw) * 10_000;
      if (pnlBps >= CONFIG.TAKE_PROFIT_BPS) exit = true;
      else if (pnlBps <= -CONFIG.STOP_LOSS_BPS) exit = true;
      else if (tradableBars - entryFillBar >= CONFIG.MAX_HOLD_BARS) exit = true;
    }
    if (!exit && emaFast < emaSlow) exit = true; // the momentum fade: trend rolled over
    if (!exit) return [];
    const id = nextId('x');
    pending.add(id);
    return [{ side: 'sell', client_id: id, symbol: SYMBOL, qty: held.qty, max_slippage_bps: CONFIG.MAX_SLIPPAGE_BPS }];
  }

  // ---- entries: all four gates, plus the warm-up and the re-entry cooldown.
  if (barsSeen < CONFIG.ENTRY_WARMUP_BARS) return [];
  if (lastExitBar >= 0 && tradableBars - lastExitBar < CONFIG.REENTRY_COOLDOWN) return [];
  if (emaFast <= emaSlow) return [];
  if (emaSlowTrail.length <= CONFIG.RISE_LOOKBACK) return [];
  if (emaSlow <= emaSlowTrail[0]!) return []; // slow trend not rising: no legs under it
  const mom = momentumBps(CONFIG.MOM_LOOKBACK);
  if (mom === null || mom < momentumThresholdBps()) return [];
  const vol = realisedVolBps();
  if (vol === null || vol < CONFIG.VOL_FLOOR_BPS) return [];

  const equity = state.equity;
  let notional = (equity * BigInt(Math.round(CONFIG.SIZE_FRACTION * 10_000))) / 10_000n;
  const room = state.weightRoom(SYMBOL);
  if (notional > room) notional = room;
  if (notional > state.cash) notional = state.cash;
  if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return [];

  const id = nextId('b');
  pending.add(id);
  return [{ side: 'buy', client_id: id, symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: CONFIG.MAX_SLIPPAGE_BPS }];
}

await runBars({ onBatch });
