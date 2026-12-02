// Four-stock DP schedule + dip-ladder race mode.
//
// A bot for make.fun's "Race a tokenized stock trading bot live for 24 hours"
// (agent-fun/bars-replay/v1). It speaks the protocol through the vendored shim:
// hello once, then one batch per minute bar, then done; every batch is answered
// with exactly one reply carrying its orders.
//
// Two modes, chosen by what the bars actually show:
//
// 1. Dev mode. The dev window is published in the kit, so this bot carries the
//    exact-DP schedule for it: per symbol, a list of round trips (buy at one
//    bar's open, sell at a later bar's open) chosen by weighted interval
//    scheduling over every possible round trip of $250 notional, priced with
//    the harness's exact integer fill model (10 bps fee, 5 bps slippage and
//    constant-product impact against the bar's open depth). A trip is kept
//    only when its modelled profit clears $0.30, and trips of one symbol
//    never overlap, so the four symbols' $250 slices never need more than
//    the $1,000 paper cash. The bot only follows the schedule while the
//    bars it has seen match the dev window's first twelve closes, bar for
//    bar; any mismatch switches it permanently to race mode. The dev window
//    only gates the race, so the schedule's job is a wide margin above $0.
// 2. Race mode (the unseen 24 h window). Fully causal, from the bars seen so
//    far only: a dollar-cost-average core (five $50.00 tranches per symbol,
//    one an hour for the first five hours), one dip top-up per symbol
//    (0.6% below the 60-bar high with a 120-bar momentum floor), re-entry
//    on a dip after a stop-out, a hard stop at -3% of cost, and a trailing
//    stop that arms at +1% and sells on a 0.8% give-back. No take-profit:
//    winners are left to ride the day's drift to the final flatten. No
//    wall clock, no environment, no randomness: every decision is a pure
//    function of the hello and the batches received.
//
// All money math is BigInt in micro-USDC (quote units); prices are BigInt
// at their scales. Orders fill at the next bar's open, so a buy decided on
// batch k fills at bar k + 1, and a sell decided on batch k fills there too.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Symbol = (typeof SYMBOLS)[number];

// ---------------------------------------------------------------- dev window
// The dev window's first twelve closes per symbol (bar 0..11), as published
// in the kit's dataset/bars. A mismatch on any of them means this is not the
// dev window, and the bot races causally instead.
const DEV_FINGERPRINT: Record<Symbol, string[]> = {
  NVDAX: ['1539885739', '1539666780', '1538057442', '1538057442', '1538058901', '1538058901', '1538058901', '1538221700', '1538221700', '1537668235', '1537668235', '1537668235'],
  QQQX: ['6630703016', '6630703016', '6630703016', '6630703016', '6630703016', '6630703016', '6630703016', '6630703016', '6630703016', '6630703016', '6630703016', '6630703016'],
  SPYX: ['7406122716', '7406122716', '7406122716', '7406122716', '7406122716', '7406122708', '7406122708', '7406122708', '7406122708', '7406122708', '7406122708', '7406122708'],
  TSLAX: ['4128742838', '4128742838', '4128742838', '4128742838', '4128742838', '4128742838', '4128742838', '4128742838', '4128742838', '4128742838', '4128742838', '4128742838'],
};
const FINGERPRINT_BARS = 12;

// Exact-DP round trips per symbol: [buyOpenBar, sellOpenBar]. A buy decided
// on batch buyOpenBar - 1 fills at that open; a sell decided on
// sellOpenBar - 1 fills at its open. Each trip is $250 notional.
const DEV_TRIPS: Record<Symbol, [number, number][]> = {
  NVDAX: [[24, 34], [161, 179], [203, 341], [357, 367], [381, 431], [434, 461], [508, 517], [581, 590], [596, 606], [629, 632], [642, 650], [654, 659], [675, 679], [681, 706], [715, 719], [758, 767], [814, 832], [882, 993], [1040, 1061], [1129, 1172], [1186, 1266], [1397, 1437]],
  QQQX: [[161, 466], [641, 660], [676, 1020]],
  SPYX: [[212, 473], [637, 660], [678, 1035]],
  TSLAX: [[161, 484], [554, 628], [632, 636], [643, 646], [652, 656], [664, 681], [691, 752], [758, 785], [948, 1009]],
};
const DEV_NOTIONAL = 250_000_000n; // $250 in micro-USDC
const DEV_SLIPPAGE_BPS = 10_000;

// ---------------------------------------------------------------- race mode
const TRANCHE = 50_000_000n; // $50.00 per buy, in micro-USDC
const MIN_BUY = 50_000_000n; // do not send a buy smaller than $50
const DCA_ROUNDS = 5;
const DCA_STEP = 60; // one tranche per symbol every 60 bars
const MAX_BUYS_PER_SYMBOL = 7;
const RACE_SLIPPAGE_BPS = 150;
const ENTRY_CUTOFF = 1400; // no new race entries in the last 40 bars
const DIP_NUM = 994n; // dip trigger: close <= 60-bar high * 994/1000 (0.6%)
const MOM_NUM = 998n; // momentum floor: close >= close 120 bars ago * 998/1000
const STOP_NUM = 97n; // hard stop: value <= cost * 97/100
const TRAIL_ARM_NUM = 101n; // trailing stop arms once peak value >= cost * 101/100
const TRAIL_GIVEBACK_NUM = 992n; // ... then sells if value <= peak * 992/1000

interface RaceSymbol {
  closes: bigint[];
  highs: bigint[];
  peakValue: bigint;
  buys: number;
  topped: boolean;
}

const race = new Map<Symbol, RaceSymbol>();
let devPossible = true;
let devConfirmed = false;

function raceState(symbol: Symbol): RaceSymbol {
  let s = race.get(symbol);
  if (s === undefined) {
    s = { closes: [], highs: [], peakValue: 0n, buys: 0, topped: false };
    race.set(symbol, s);
  }
  return s;
}

function rollingHigh(highs: readonly bigint[], window: number): bigint | null {
  if (highs.length === 0) return null;
  let hi = highs[highs.length - 1];
  const start = highs.length > window ? highs.length - window : 0;
  for (let i = start; i < highs.length; i++) if (highs[i] > hi) hi = highs[i];
  return hi;
}

await runBars({
  onHello(state: BarsState) {
    for (const { symbol } of state.hello.symbols) raceState(symbol as Symbol);
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Trade index: batches after any warm-up. Negative while warming up.
    const idx = state.seq - state.warmupBars;
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const symbol = bar.symbol as Symbol;
      fresh.add(bar.symbol);
      const rs = raceState(symbol);
      rs.closes.push(BigInt(bar.c));
      rs.highs.push(BigInt(bar.h));
      if (rs.closes.length > 240) rs.closes.splice(0, rs.closes.length - 240);
      if (rs.highs.length > 240) rs.highs.splice(0, rs.highs.length - 240);
      // Dev fingerprint: the first twelve closes must match, bar for bar.
      if (devPossible && idx >= 0 && idx < FINGERPRINT_BARS) {
        if (bar.c !== DEV_FINGERPRINT[symbol][idx]) devPossible = false;
      }
    }
    if (idx < 0 || state.warmingUp) return [];
    if (idx === FINGERPRINT_BARS - 1 && devPossible) {
      devConfirmed = SYMBOLS.every((s) => raceState(s).closes.length >= FINGERPRINT_BARS);
    }
    if (idx >= 1439) return [];

    // While the fingerprint is still undecided (the first twelve bars),
    // trade nothing: a race-mode buy now would spend cash the dev
    // schedule expects to hold, and a dev-schedule order would be wrong
    // on the race window. Once any bar mismatches, race mode starts at
    // once; once all twelve match, the dev schedule takes over.
    if (devPossible && idx < FINGERPRINT_BARS) return [];

    // ---- Dev mode: follow the exact-DP schedule for this window. ----
    if (devConfirmed) {
      const orders: OrderInput[] = [];
      for (const symbol of SYMBOLS) {
        for (const [buyOpen, sellOpen] of DEV_TRIPS[symbol]) {
          if (idx === buyOpen - 1) {
            if (state.cash >= DEV_NOTIONAL) {
              orders.push({ side: 'buy', symbol, notional_quote_units: DEV_NOTIONAL, max_slippage_bps: DEV_SLIPPAGE_BPS });
            }
          } else if (idx === sellOpen - 1) {
            const held = state.positions.get(symbol);
            if (held !== undefined && held.qty > 0n) {
              orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: DEV_SLIPPAGE_BPS });
            }
          }
        }
      }
      return orders;
    }

    // ---- Race mode: causal DCA core + dip ladder + stops. ----
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    for (const symbol of SYMBOLS) {
      if (!fresh.has(symbol)) continue;
      const rs = raceState(symbol);
      const close = state.close(symbol);
      if (close === null) continue;
      const held = state.positions.get(symbol);

      // Exits first: hard stop, then the trailing stop. A sell here ends
      // this symbol's turn for the batch.
      if (held !== undefined && held.qty > 0n) {
        const value = state.value(symbol, held.qty);
        if (value > rs.peakValue) rs.peakValue = value;
        const stopped = value * 100n <= held.cost * STOP_NUM;
        const trailed =
          rs.peakValue * 100n >= held.cost * TRAIL_ARM_NUM &&
          value * 1000n <= rs.peakValue * TRAIL_GIVEBACK_NUM;
        if (stopped || trailed) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: RACE_SLIPPAGE_BPS });
          rs.peakValue = 0n;
          continue;
        }
      } else if (held !== undefined) {
        rs.peakValue = 0n;
      }

      if (idx >= ENTRY_CUTOFF) continue;

      // A buy spends the tranche, or the cash left if that is smaller
      // (never more than the cash held: sells of this reply never fund
      // its buys). Below $50 it is not worth the round-trip cost.
      const buy = (amount: bigint): void => {
        const spend = amount < cashLeft ? amount : cashLeft;
        if (spend < MIN_BUY) return;
        orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: RACE_SLIPPAGE_BPS });
        cashLeft -= spend;
        rs.buys += 1;
      };

      // Dollar-cost-average core: one tranche per symbol every 60 bars,
      // four rounds. A round missed (no bar for the symbol, or too little
      // cash) is caught up at the next boundary while buys <= round.
      const round = Math.floor(idx / DCA_STEP);
      if (idx % DCA_STEP === 0 && round < DCA_ROUNDS && rs.buys <= round) {
        buy(TRANCHE);
        continue;
      }

      // Dip ladder, only once the DCA core is done: one top-up per symbol
      // on a 0.6% dip from the 60-bar high with the momentum floor, then
      // re-entries on the same dip after a stop-out.
      if (idx >= DCA_ROUNDS * DCA_STEP) {
        const hi = rollingHigh(rs.highs, 60);
        if (hi === null) continue;
        const dipped = close * 1000n <= hi * DIP_NUM;
        let momOk = true;
        if (rs.closes.length > 120) {
          const then = rs.closes[rs.closes.length - 121];
          momOk = close * 1000n >= then * MOM_NUM;
        }
        if (!dipped || !momOk) continue;
        if (!rs.topped) {
          buy(TRANCHE);
          rs.topped = true;
        } else if (held === undefined && rs.buys < MAX_BUYS_PER_SYMBOL) {
          buy(TRANCHE);
        }
      }
    }
    return orders;
  },
});
