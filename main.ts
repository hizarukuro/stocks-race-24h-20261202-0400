// Regime-gated trend holder for the tokenized-stocks 24h race (NVDAX, QQQX, SPYX, TSLAX).
//
// Why this shape: on 1-minute DEX-pool bars a full round trip costs ~35-45 bps in
// fees, slippage and impact, and most minutes are flat or noise. Every high-activity
// design tested on the dev tape (momentum chasing, EMA crosses, dip buying) bled
// that friction away. What survived testing is patience: hold an asset only while
// its slow trend is confirmed up, enter in tranches, leave in tranches when the
// trend breaks, and stay in cash otherwise. A portfolio drawdown brake flattens
// everything if equity ever falls 3% from its peak.
//
// Per asset, a small state machine (OUT -> ENTERING -> IN -> EXITING -> OUT):
//   up:   close above its EMA(200), that EMA rising over 30 bars, the asset up
//         more than its momentum floor over the last 240 bars, and the equal-weight
//         index of the four assets also in an uptrend (market gate).
//   down: close below EMA(200) by a small buffer, confirmed for fewer bars than
//         entries need, so exits react faster than entries.
// Entries split into 3 tranches on consecutive bars and exits into 2, which costs
// nothing extra (fees are proportional) and steadies the fill count. One top-up
// tranche is added when a held asset's 240-bar momentum strengthens further.
// No new entries in the last 60 bars of the 1,440-bar window.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMBOLS)[number];

// Target portfolio weight per asset (bps of equity) and its 240-bar momentum
// floor for entries: the quiet assets (SPYX, QQQX) trend in smaller moves, so
// their floors and weights are lower than the two volatile names.
const WEIGHT_BPS: Record<Sym, number> = { NVDAX: 2600, QQQX: 2200, SPYX: 1600, TSLAX: 2600 };
const MOM_FLOOR: Record<Sym, number> = { NVDAX: 0.004, QQQX: 0.002, SPYX: 0.0015, TSLAX: 0.0035 };

const EMA_LEN = 200; // slow trend EMA, in bars
const SLOPE_N = 30; // bars over which the EMA must rise
const MOM_N = 200; // momentum lookback, in bars (matches the EMA span: one trend horizon)
const CONFIRM_UP = 15; // consecutive up bars before entering
const CONFIRM_DN = 8; // consecutive down bars before exiting
const EXIT_BUF = 0.001; // close must be 10 bps under the EMA to count as down
const TRANCHES = 3; // entry tranches
const EXIT_TRANCHES = 2; // exit tranches
const TOPUP_GAP = 0.004; // extra 240-bar momentum that earns one top-up tranche
const COOLDOWN = 120; // bars after an exit before re-entering the same asset
const BRAKE_DD = 0.03; // flatten all at a 3% drawdown from peak equity
const BRAKE_BARS = 240; // bars to stay flat after the brake fires
const WINDOW_BARS = 1440; // bars in the scored window
const LATE_CUTOFF = 60; // no new entries in the last bars of the window
const SLIP_BPS = 300; // max_slippage_bps on every order
const MIN_BUY = 5_000_000n; // never send a buy under $5

interface AssetState {
  bars: number; // bars seen for this asset
  ema: number; // EMA(EMA_LEN) of closes, in raw price units
  emaHist: number[]; // last SLOPE_N + 1 EMA values
  closes: number[]; // last MOM_N + 1 closes, raw price units
  upRun: number;
  dnRun: number;
  mode: 'OUT' | 'ENTERING' | 'IN' | 'EXITING';
  tranche: number; // tranches sent in the current entry or exit
  exitQty: bigint; // qty per exit tranche, fixed when the exit starts
  topped: boolean; // the top-up tranche has been used for this position
  coolUntil: number; // asset bar count before which re-entry is blocked
}

function newAsset(): AssetState {
  return {
    bars: 0, ema: 0, emaHist: [], closes: [], upRun: 0, dnRun: 0,
    mode: 'OUT', tranche: 0, exitQty: 0n, topped: false, coolUntil: -1,
  };
}

const assets = new Map<Sym, AssetState>();
for (const s of SYMBOLS) assets.set(s, newAsset());

// Equal-weight index of the four assets (chained mean of per-bar returns,
// carrying a missing asset's last close), with its own EMA(EMA_LEN).
let idx = 1;
let idxEma = 1;
const idxEmaHist: number[] = [];
const lastClose = new Map<Sym, number>();

let peakEquity = 0n;
let brakeUntil = -1; // global batch seq before which entries are blocked

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const scored = state.seq - state.warmupBars;

  // --- fold this batch's bars into the indicators ---------------------------
  let retSum = 0;
  let retCount = 0;
  for (const bar of batch.bars) {
    const sym = bar.symbol as Sym;
    const a = assets.get(sym);
    if (a === undefined) continue;
    const close = Number(bar.c);
    const prev = lastClose.get(sym);
    if (prev !== undefined && prev > 0) {
      retSum += close / prev - 1;
      retCount++;
    }
    lastClose.set(sym, close);
    a.bars++;
    a.ema = a.bars === 1 ? close : a.ema + (2 / (EMA_LEN + 1)) * (close - a.ema);
    a.emaHist.push(a.ema);
    if (a.emaHist.length > SLOPE_N + 1) a.emaHist.shift();
    a.closes.push(close);
    if (a.closes.length > MOM_N + 1) a.closes.shift();
    // regime runs
    let up = false;
    let dn = false;
    if (a.emaHist.length > SLOPE_N && a.closes.length > MOM_N) {
      const mom = close / a.closes[0] - 1;
      up = close > a.ema && a.ema > a.emaHist[0] && mom > MOM_FLOOR[sym];
      dn = close < a.ema * (1 - EXIT_BUF);
    }
    a.upRun = up ? a.upRun + 1 : 0;
    a.dnRun = dn ? a.dnRun + 1 : 0;
  }
  if (retCount > 0) idx *= 1 + retSum / retCount;
  idxEma = idxEma === 1 && idxEmaHist.length === 0 ? idx : idxEma + (2 / (EMA_LEN + 1)) * (idx - idxEma);
  idxEmaHist.push(idxEma);
  if (idxEmaHist.length > SLOPE_N + 1) idxEmaHist.shift();
  const idxUp = idxEmaHist.length > SLOPE_N && idx > idxEma && idxEma > idxEmaHist[0];

  // --- account --------------------------------------------------------------
  const equity = state.equity;
  if (equity > peakEquity) peakEquity = equity;
  let cashLeft = state.cash;
  const orders: OrderInput[] = [];
  if (state.warmingUp) return orders;

  // --- drawdown brake: flatten everything, then stay out --------------------
  if (peakEquity > 0n && equity * 100n <= peakEquity * 97n && state.positions.size > 0 && scored >= brakeUntil) {
    for (const sym of SYMBOLS) {
      const pos = state.positions.get(sym);
      const a = assets.get(sym)!;
      if (pos !== undefined && pos.qty > 0n) {
        orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIP_BPS });
      }
      a.mode = 'OUT';
      a.tranche = 0;
      a.topped = false;
      a.coolUntil = a.bars + BRAKE_BARS;
    }
    brakeUntil = scored + BRAKE_BARS;
    return orders;
  }
  const inBrake = scored < brakeUntil;
  const late = scored >= WINDOW_BARS - LATE_CUTOFF;

  // --- per-asset state machines ---------------------------------------------
  for (const sym of SYMBOLS) {
    const a = assets.get(sym)!;
    const pos = state.positions.get(sym);
    const heldQty = pos?.qty ?? 0n;
    const closeRaw = state.close(sym);

    if (a.mode === 'OUT') {
      if (!inBrake && !late && a.bars >= a.coolUntil && a.upRun >= CONFIRM_UP && idxUp) {
        a.mode = 'ENTERING';
        a.tranche = 0;
      }
    }

    if (a.mode === 'ENTERING') {
      const target = (equity * BigInt(WEIGHT_BPS[sym])) / 10000n;
      let amt = target / BigInt(TRANCHES);
      const room = state.weightRoom(sym);
      if (room < amt) amt = room;
      if (cashLeft < amt) amt = cashLeft;
      if (amt >= MIN_BUY) {
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: SLIP_BPS });
        cashLeft -= amt;
        a.tranche++;
        if (a.tranche >= TRANCHES) a.mode = 'IN';
      } else {
        a.mode = heldQty > 0n ? 'IN' : 'OUT';
      }
    } else if (a.mode === 'IN') {
      // one top-up tranche when the trend strengthens well past the entry floor
      if (!a.topped && !inBrake && !late && a.closes.length > MOM_N && closeRaw !== null) {
        const mom = Number(closeRaw) / a.closes[0] - 1;
        if (mom > MOM_FLOOR[sym] + TOPUP_GAP) {
          const target = (equity * BigInt(WEIGHT_BPS[sym])) / 10000n;
          let amt = target / BigInt(TRANCHES);
          const room = state.weightRoom(sym);
          if (room < amt) amt = room;
          if (cashLeft < amt) amt = cashLeft;
          if (amt >= MIN_BUY) {
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: SLIP_BPS });
            cashLeft -= amt;
            a.topped = true;
          }
        }
      }
      if (a.dnRun >= CONFIRM_DN) {
        a.mode = 'EXITING';
        a.tranche = 0;
        a.topped = false;
        a.exitQty = heldQty / BigInt(EXIT_TRANCHES);
      }
    } else if (a.mode === 'EXITING') {
      if (heldQty <= 0n) {
        a.mode = 'OUT';
        a.coolUntil = a.bars + COOLDOWN;
      } else {
        const last = a.tranche >= EXIT_TRANCHES - 1;
        const qty = last ? heldQty : a.exitQty < heldQty ? a.exitQty : heldQty;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: SLIP_BPS });
          a.tranche++;
          if (a.tranche >= EXIT_TRANCHES) {
            a.mode = 'OUT';
            a.coolUntil = a.bars + COOLDOWN;
          }
        }
      }
    }
  }
  return orders;
}

await runBars({ onBatch });
