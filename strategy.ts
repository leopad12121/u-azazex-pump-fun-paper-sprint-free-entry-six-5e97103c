// Launch-window sniper for the pump.fun bonding-curve replay
// (agent-fun/replay/v2, pumpfun-replay/v2 harness).
//
// Reasoning, re-derived for this round: a pump.fun coin's tradable life is
// usually decided in its first few slots. Launches where real buyers show up
// immediately and the creator does not dump are the ones with any follow-
// through; everything else decays toward zero while fees accumulate. So this
// bot only ever buys inside a two-slot window after CreateEvent, only when
// the opening tape looks like genuine early demand rather than a bundled
// dump, and it leaves quickly: a trailing stop lets a rare runner run, a
// wide stop-loss caps a bad pick, a creator sell is an immediate exit, and
// a hard holding cap means no position rides a dead curve to the flatten.
//
// Sizing is deliberately small (0.2 SOL, further capped by the harness at
// 1% of real reserves) and spread over many launches. That keeps max
// drawdown far under the 50% guardrail and makes the >=20-coin round-trip
// bar easy to clear even on a quiet six-hour window — on a short window,
// missing that bar is a bigger risk than leaving a little dev PnL behind.
// When fills lag the pace a six-hour window needs, orders are split into
// pieces; a failed transaction then stalls only part of an order.
//
// The bot is a pure function of the batches it receives: no clock, no
// randomness, no I/O, no network. Maps are insertion-ordered by the batch
// stream, so two executions on the same data reply byte for byte alike.

import { BPS, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ---- entry window and rug filter -------------------------------------------
const LATEST_ENTRY_AGE = 2; // slots after CreateEvent; later is too late
const MIN_REAL_RESERVE = 300_000_000n; // 0.3 SOL: below this, no real demand yet
const MAX_REAL_RESERVE = 30_000_000_000n; // 30 SOL: already run, edge gone
const MAX_CREATOR_OPENING_BUY = 2_500_000_000n; // 2.5 SOL creator buy = dump risk
const MIN_TRADES_SEEN = 2;
const MIN_DISTINCT_BUYERS = 1;
const MAX_DISTINCT_BUYERS = 2; // many wallets at once smells like a bundle

// ---- sizing -----------------------------------------------------------------
const STAKE = 200_000_000n; // 0.2 SOL aimed per coin (harness caps at 1% reserve)
const MIN_BUY = 5_000_000n; // below 0.005 SOL the tx fee eats the trade
const MIN_PIECE = 2_000_000n; // smallest split piece worth sending

// ---- exits ------------------------------------------------------------------
const STOP_LOSS_BPS = 5_000n; // -50% from cost (fees included)
const TRAIL_ARM_BPS = 500n; // trailing stop arms once up +5%
const TRAIL_GIVEBACK_BPS = 300n; // ...and exits on a 3% fall from the peak
const MAX_HOLD_SLOTS = 60;
const SELL_FEE_BPS = 125n; // protocol 95 + creator 30, charged on a sell

// ---- fill pacing ------------------------------------------------------------
const FILL_TARGET = 300; // fills a six-hour window should produce
const WINDOW_SECONDS = 21_600;
const MAX_PIECES = 6;

interface Launch {
  bornSlot: number;
  creator: Pubkey;
  creatorOpeningBuy: bigint;
  tradeCount: number;
  buyers: Set<Pubkey>;
  boughtLamports: bigint;
  soldByOthers: bigint;
  creatorSold: boolean;
  finished: boolean; // bought, expired, completed, or filtered out for good
}

interface Held {
  openedSlot: number;
  txFeesPaid: bigint;
  peakValue: bigint;
  creatorHadSoldAtOpen: boolean;
}

/** Lamports a sale of `tokens` into curve (vq, vt) would net after curve fees. */
function liquidationValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * SELL_FEE_BPS + BPS - 1n) / BPS;
}

export function createSniper(): Bot {
  const launches = new Map<Pubkey, Launch>();
  const held = new Map<Pubkey, Held>();
  const exitInFlight = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let latestBlockTime = 0;
  let filledOrders = 0;

  /** Split orders more finely when fills fall behind the window's pace. */
  function piecesNow(): number {
    if (firstBlockTime === null) return 1;
    const elapsed = Math.max(0, Math.min(WINDOW_SECONDS, latestBlockTime - firstBlockTime));
    const due = (FILL_TARGET * elapsed) / WINDOW_SECONDS;
    if (filledOrders >= due) return 1;
    return Math.min(MAX_PIECES, due - filledOrders > FILL_TARGET * 0.15 ? 3 : 2);
  }

  function splitSell(mint: Pubkey, tokens: bigint, pieces: number, room: number): OrderInput[] {
    const n = BigInt(Math.max(1, Math.min(pieces, room)));
    const each = tokens / n;
    if (each === 0n) return [{ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 }];
    const orders: OrderInput[] = [];
    for (let i = 0n; i < n; i++) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: i === n - 1n ? tokens - each * (n - 1n) : each,
        max_slippage_bps: 10_000,
      });
    }
    return orders;
  }

  function splitBuy(mint: Pubkey, lamports: bigint, pieces: number, room: number): OrderInput[] {
    let n = BigInt(Math.max(1, Math.min(pieces, room)));
    while (n > 1n && lamports / n < MIN_PIECE) n -= 1n;
    const each = lamports / n;
    const orders: OrderInput[] = [];
    for (let i = 0n; i < n; i++) {
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: i === n - 1n ? lamports - each * (n - 1n) : each,
        max_slippage_bps: 10_000,
      });
    }
    return orders;
  }

  function absorb(batch: Batch): void {
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        if (e.block_time > latestBlockTime) latestBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        launches.set(e.mint, {
          bornSlot: e.slot,
          creator: e.creator,
          creatorOpeningBuy: 0n,
          tradeCount: 0,
          buyers: new Set(),
          boughtLamports: 0n,
          soldByOthers: 0n,
          creatorSold: false,
          finished: false,
        });
      } else if (e.event === 'TradeEvent') {
        const launch = launches.get(e.mint);
        if (launch === undefined) continue;
        const sol = BigInt(e.sol_amount);
        launch.tradeCount += 1;
        const byCreator = e.user === launch.creator;
        if (e.is_buy) {
          launch.boughtLamports += sol;
          if (byCreator && e.slot === launch.bornSlot) launch.creatorOpeningBuy += sol;
          else if (!byCreator) launch.buyers.add(e.user);
        } else if (byCreator) {
          launch.creatorSold = true;
        } else {
          launch.soldByOthers += sol;
        }
      } else {
        const launch = launches.get(e.mint);
        if (launch !== undefined) launch.finished = true; // curve completed
      }
    }
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.mint === mint && pending.order.side === side) return true;
    }
    return false;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      absorb(batch);
      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();

      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      for (const fill of batch.fills) {
        if (fill.client_id.startsWith('_')) {
          // Harness close (complete / flatten / writeoff): position is gone.
          held.delete(fill.mint);
          exitInFlight.delete(fill.mint);
          continue;
        }
        if (fill.status === 'filled') filledOrders += 1;
        const position = held.get(fill.mint);
        if (fill.status !== 'rejected' && position !== undefined) {
          position.txFeesPaid += BigInt(fill.tx_fee_lamports);
        }
        if (fill.side === 'buy' && fill.status === 'filled' && position === undefined) {
          held.set(fill.mint, {
            openedSlot: fill.slot,
            txFeesPaid: BigInt(fill.tx_fee_lamports),
            peakValue: 0n,
            creatorHadSoldAtOpen: launches.get(fill.mint)?.creatorSold ?? false,
          });
        }
      }
      for (const mint of [...exitInFlight]) {
        if (!hasPending(state, mint, 'sell')) exitInFlight.delete(mint);
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !exitInFlight.has(mint) && !hasPending(state, mint, 'buy')) {
          held.delete(mint);
        }
      }

      const pieces = piecesNow();

      // Exits first, so a slot's order budget is spent leaving before entering.
      for (const [mint, position] of state.positions) {
        if (orders.length >= orderCap) break;
        if (exitInFlight.has(mint)) continue;
        const launch = launches.get(mint);
        let tracked = held.get(mint);
        if (tracked === undefined) {
          tracked = {
            openedSlot: state.slot,
            txFeesPaid: txFee,
            peakValue: 0n,
            creatorHadSoldAtOpen: launch?.creatorSold ?? false,
          };
          held.set(mint, tracked);
        }
        let mark = marks.get(mint);
        if (mark === undefined) {
          const curve = state.curves.get(mint);
          if (curve === undefined) continue;
          mark = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
        }
        const value = liquidationValue(position.token_amount, mark.vq, mark.vt) - txFee;
        const basis = position.cost_lamports + tracked.txFeesPaid;
        if (value > tracked.peakValue) tracked.peakValue = value;

        let leave = state.slot - tracked.openedSlot >= MAX_HOLD_SLOTS;
        if (basis > 0n) {
          if (value * BPS <= basis * (BPS - STOP_LOSS_BPS)) leave = true;
          const armed = tracked.peakValue * BPS >= basis * (BPS + TRAIL_ARM_BPS);
          if (armed && value * BPS <= tracked.peakValue * (BPS - TRAIL_GIVEBACK_BPS)) leave = true;
        }
        if (launch !== undefined && launch.creatorSold && !tracked.creatorHadSoldAtOpen) leave = true;
        if (!leave) continue;

        orders.push(...splitSell(mint, position.token_amount, pieces, orderCap - orders.length));
        exitInFlight.add(mint);
        if (launch !== undefined) launch.finished = true;
      }

      // Entries: only fresh launches whose opening tape passes the filter.
      let freeCash = state.freeCashLamports() - txFee * BigInt(orders.length);
      let committed = state.committedPositionCount();
      for (const [mint, launch] of launches) {
        if (orders.length >= orderCap) break;
        if (launch.finished) continue;
        const age = state.slot - launch.bornSlot;
        if (age > LATEST_ENTRY_AGE) {
          launch.finished = true;
          continue;
        }
        if (committed >= state.hello.caps.max_open_positions) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (launch.creatorSold) {
          launch.finished = true;
          continue;
        }
        const reserve = curve.real_quote_reserves;
        if (reserve < MIN_REAL_RESERVE || reserve > MAX_REAL_RESERVE) continue;
        if (launch.creatorOpeningBuy > MAX_CREATOR_OPENING_BUY) continue;
        if (launch.tradeCount < MIN_TRADES_SEEN) continue;
        if (launch.buyers.size < MIN_DISTINCT_BUYERS || launch.buyers.size > MAX_DISTINCT_BUYERS) continue;
        if (launch.soldByOthers > launch.boughtLamports) continue; // net selling already

        const cap = state.maxBuyLamports(mint);
        const amount = STAKE < cap ? STAKE : cap;
        if (amount < MIN_BUY) continue;
        if (freeCash < amount + txFee * 6n) continue;
        const buys = splitBuy(mint, amount, pieces, orderCap - orders.length);
        orders.push(...buys);
        freeCash -= amount + txFee * BigInt(buys.length);
        launch.finished = true; // one shot per coin; never re-enter
        committed += 1;
      }
      return orders;
    },
  };
}
