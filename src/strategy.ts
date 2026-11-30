import type { Batch, Bot, BotState, OrderInput, Pubkey, TradeEventRecord } from '../vendor/makefun-bot.ts';
import { entrySignal, exitSignal, priceOf, type EntryFamily, type Tape } from './signals.ts';

const MIN_BUY = 10_000_000n;
const MAX_EXPOSURE = 1_250_000_000n;
const MAX_STRATEGY_POSITIONS = 5;
const MAX_TAPE = 64;

interface PositionMeta {
  entered: number;
  entryPrice: number;
  peak: number;
  exiting: boolean;
}

function makeTape(created: number, creator: string): Tape {
  return { ticks: [], created, creator, creatorSold: false, decided: false };
}

function tradeTick(event: TradeEventRecord, creator: string) {
  return {
    slot: event.slot,
    price: priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
    buy: event.is_buy,
    sol: BigInt(event.sol_amount),
    user: event.user,
    creator,
    reserve: BigInt(event.real_quote_reserves),
  };
}

export function createStrategy(family: EntryFamily = 'early-organic'): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const positions = new Map<Pubkey, PositionMeta>();
  const tried = new Set<Pubkey>();

  function onBatch(state: BotState, batch: Batch): readonly OrderInput[] {
    const orders: OrderInput[] = [];
    for (const fill of batch.fills) {
      const meta = positions.get(fill.mint);
      if (meta === undefined || fill.client_id.startsWith('_')) continue;
      if (fill.side === 'buy' && fill.status === 'filled' && BigInt(fill.token_amount) > 0n) {
        meta.entryPrice = Number(BigInt(fill.quote_lamports)) / Number(BigInt(fill.token_amount));
        meta.peak = meta.entryPrice;
        meta.entered = fill.slot;
      } else if (fill.side === 'sell' && (fill.status === 'failed' || fill.status === 'rejected')) {
        meta.exiting = false;
      }
    }

    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        tapes.set(event.mint, makeTape(event.slot, event.creator));
      } else if (event.event === 'TradeEvent') {
        let tape = tapes.get(event.mint);
        if (tape === undefined) {
          tape = makeTape(event.slot, event.creator);
          tapes.set(event.mint, tape);
        }
        const tick = tradeTick(event, tape.creator);
        if (!tick.buy && tick.user === tape.creator) tape.creatorSold = true;
        tape.ticks.push(tick);
        while (tape.ticks.length > MAX_TAPE) tape.ticks.shift();
      }
    }

    for (const [mint, meta] of positions) {
      const holding = state.positions.get(mint);
      if (holding === undefined || holding.token_amount === 0n) {
        const inFlight = [...state.pending.values()].some((pending) => pending.order.mint === mint);
        if (!inFlight) positions.delete(mint);
        continue;
      }
      const curve = state.curves.get(mint);
      const tape = tapes.get(mint);
      if (curve === undefined || curve.complete || tape === undefined || meta.exiting) continue;
      const mark = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const signal = exitSignal(tape, batch.slot, mark, meta.entryPrice, meta.peak, meta.entered, family);
      meta.peak = signal.updatePeak;
      if (signal.exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
        meta.exiting = true;
      }
    }

    const maxPositions = Math.min(MAX_STRATEGY_POSITIONS, state.hello.caps.max_open_positions);
    let openSlots = maxPositions - state.committedPositionCount();
    let exposure = state.account.positions.reduce((sum, position) => sum + BigInt(position.cost_lamports), 0n);
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy') exposure += BigInt(pending.order.quote_lamports);
    }
    let freeCash = state.freeCashLamports();

    for (const [mint, tape] of tapes) {
      if (orders.length >= state.hello.caps.max_orders_per_batch || openSlots <= 0) break;
      if (tried.has(mint) || state.positions.has(mint) || [...state.pending.values()].some((pending) => pending.order.mint === mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const signal = entrySignal(tape, batch.slot, curve.real_quote_reserves, family);
      if (signal === null) continue;

      const cap = state.maxBuyLamports(mint);
      const riskBudget = MAX_EXPOSURE - exposure;
      const amount = [cap, signal.targetLamports, riskBudget].reduce((smallest, value) => value < smallest ? value : smallest);
      const txFee = state.txFeeLamports();
      if (amount < MIN_BUY || freeCash < amount + txFee) continue;

      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 10_000 });
      freeCash -= amount + txFee;
      exposure += amount;
      openSlots -= 1;
      tape.decided = true;
      tried.add(mint);
      const spot = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const entryPrice = spot;
      positions.set(mint, { entered: batch.slot + state.hello.latency_slots, entryPrice, peak: entryPrice, exiting: false });
    }

    return orders;
  }

  return { onBatch };
}
