import type { Bar, BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

export const DEFAULTS = Object.freeze({
  lookback: 60, entryDiscountBps: 100, takeProfitBps: 100,
  stopLossBps: 180, maxHoldBars: 360, cooldownBars: 8,
  targetWeightBps: 8000, maxImpactBps: 10,
  portfolioBrakeBps: 1000, maxSlippageBps: 100,
});

type Frame = { closes: bigint[]; previous: bigint | null; heldBars: number; cooldown: number; lastTime: number | null };
type Settings = { [Key in keyof typeof DEFAULTS]: number };
const BPS = 10000n;
const minimum = (...values: bigint[]) => values.reduce((a, b) => a < b ? a : b);

function doubledMedian(values: bigint[]): bigint {
  const sorted = [...values].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const middle = Math.floor(sorted.length / 2);
  // 2x median avoids rounding half-unit bigint prices
  return sorted.length % 2 ? sorted[middle] * 2n : sorted[middle - 1] + sorted[middle];
}

export class ReversionStrategy {
  private frames = new Map<string, Frame>();
  private peakEquity = 0n;
  private halted = false;
  readonly settings: Settings;

  constructor(settings: Partial<Settings> = {}) {
    this.settings = { ...DEFAULTS, ...settings };
  }

  private frame(symbol: string): Frame {
    let value = this.frames.get(symbol);
    if (!value) {
      value = { closes: [], previous: null, heldBars: 0, cooldown: 0, lastTime: null };
      this.frames.set(symbol, value);
    }
    return value;
  }

  private entrySize(state: BarsState, bar: Bar): bigint {
    if (!bar.c_depth.length || bar.c_depth.some(depth => BigInt(depth) <= 0n)) return 0n;
    const quoteToMicro = 10n ** BigInt(state.hello.capital.quote_scale);
    const depth = minimum(...bar.c_depth.map(value => BigInt(value)));
    const impactBudget = depth * BigInt(this.settings.maxImpactBps) * quoteToMicro / (BPS * 1000000n);
    const target = state.equity * BigInt(this.settings.targetWeightBps) / BPS;
    const weightCap = state.equity * BigInt(state.hello.caps.max_weight_bps) / BPS;
    return minimum(state.cash, target, weightCap, impactBudget);
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.equity > this.peakEquity) this.peakEquity = state.equity;
    if (state.equity * BPS <= this.peakEquity * BigInt(10000 - this.settings.portfolioBrakeBps)) this.halted = true;
    const soldSymbols = new Set<string>();
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'sell') {
        this.frame(fill.symbol).cooldown = this.settings.cooldownBars;
        soldSymbols.add(fill.symbol);
      }
    }
    const orders: OrderInput[] = [];
    for (const bar of batch.bars) {
      if (!state.hello.symbols.some(symbol => symbol.symbol === bar.symbol)) continue;
      const frame = this.frame(bar.symbol);
      const price = BigInt(bar.c);
      if (price <= 0n) continue;
      // reset lookback window after a gap > 5m
      if (frame.lastTime !== null && bar.t - frame.lastTime > 5 * 60000) {
        frame.closes = [];
        frame.previous = null;
      }
      frame.lastTime = bar.t;
      const previous = frame.previous;
      frame.previous = price;
      frame.closes.push(price);
      if (frame.closes.length > this.settings.lookback) frame.closes.shift();
      const held = state.positions.get(bar.symbol);
      frame.heldBars = held ? frame.heldBars + 1 : 0;
      if (!soldSymbols.has(bar.symbol)) frame.cooldown = Math.max(0, frame.cooldown - 1);
      if (state.warmingUp) continue;
      if (held && held.qty > 0n) {
        const value = state.value(bar.symbol, held.qty);
        const profit = value * BPS >= held.cost * BigInt(10000 + this.settings.takeProfitBps);
        const loss = value * BPS <= held.cost * BigInt(10000 - this.settings.stopLossBps);
        if (this.halted || profit || loss || frame.heldBars >= this.settings.maxHoldBars) {
          orders.push({ side: 'sell', symbol: bar.symbol, qty: held.qty, max_slippage_bps: this.settings.maxSlippageBps });
        }
      } else if (!this.halted && frame.cooldown === 0 && frame.closes.length === this.settings.lookback && previous !== null) {
        const reference = doubledMedian(frame.closes);
        if (price * 2n * BPS > reference * BigInt(10000 - this.settings.entryDiscountBps) || price < previous) continue;
        if (state.positions.size >= state.hello.caps.max_open_positions) continue;
        const spend = this.entrySize(state, bar);
        if (spend >= BigInt(state.hello.fees.min_notional_quote_units)) {
          orders.push({ side: 'buy', symbol: bar.symbol, notional_quote_units: spend, max_slippage_bps: this.settings.maxSlippageBps });
        }
      }
      if (orders.length >= Math.min(1, state.hello.caps.max_orders_per_bar)) break;
    }
    return orders;
  }
}
