import test from 'node:test';
import assert from 'node:assert/strict';
import { ReversionStrategy } from '../strategy.ts';

const HELLO = {
  type: 'hello', protocol: 'agent-fun/bars-replay/v1', seed: '1',
  symbols: [{ symbol: 'CBBTC', mint: 'cb-test', price_scale: 5, qty_scale: 8 }],
  capital: { quote: 'USDC', quote_scale: 6, quote_units: '1000000000' },
  bar_interval: '1m', first_close_ms: 60000, latency_bars: 1,
  caps: { max_open_positions: 1, max_orders_per_bar: 16, max_weight_bps: 10000, shorts: false, leverage: false },
  fees: { fee_bps: 4, slippage_bps: 2, min_notional_quote_units: '1000000' },
};

function setup(overrides = {}) {
  const hello = { ...HELLO, ...overrides };
  const state = {
    hello, cash: 1000000000n, equity: 1000000000n, positions: new Map(),
    warmingUp: false, seq: 0,
    value(_symbol, qty) { return qty * this.price / 10000000n; },
    price: 10000000000n,
  };
  return { strategy: new ReversionStrategy(), state };
}

function tick(pair, price, options = {}) {
  pair.state.price = typeof price === 'bigint' ? price : BigInt(Math.round(price * 100000));
  const seq = pair.state.seq++;
  const bar = {
    symbol: 'CBBTC', t: (seq + 1) * 60000,
    o: String(pair.state.price), h: String(pair.state.price), l: String(pair.state.price), c: String(pair.state.price),
    v: null, o_depth: ['1000000000000'], c_depth: options.depth ?? ['1000000000000'],
  };
  return pair.strategy.onBatch(pair.state, { type: 'batch', seq, t: bar.t, bars: options.gap ? [] : [bar], fills: options.fills ?? [] });
}

function warm(pair, price = 100000) {
  for (let i = 0; i < 60; i++) assert.deepEqual(tick(pair, price), []);
}

function held(pair, price = 98500, cost = 800000000n) {
  const qty = cost * 10000000n / BigInt(price * 100000);
  pair.state.positions.set('CBBTC', { qty, cost });
  pair.state.cash = 200000000n;
  return qty;
}

test('warm-up and a flat market never create an order', () => {
  const p = setup();
  warm(p);
  assert.deepEqual(tick(p, 100000), []);
});

test('a large discount requires stabilization before entry', () => {
  const p = setup(); warm(p);
  assert.deepEqual(tick(p, 98300), []);
  const orders = tick(p, 98400);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, 'buy');
  assert.equal(orders[0].symbol, 'CBBTC');
  assert.equal(orders[0].notional_quote_units, 800000000n);
});

test('an entry needs a full one-percent discount from the median', () => {
  const p = setup(); warm(p);
  assert.deepEqual(tick(p, 98990), []);
  assert.deepEqual(tick(p, 99005), []);
});

for (const { price, enters } of [
  { price: 98999.99999, enters: true },
  { price: 99000, enters: true },
  { price: 99000.00001, enters: false },
]) {
  test(`the median-discount boundary at ${price} permits entry: ${enters}`, () => {
    const p = setup(); warm(p);
    assert.deepEqual(tick(p, 98990), []);
    const orders = tick(p, price);
    assert.equal(orders.length, enters ? 1 : 0);
    if (enters) assert.equal(orders[0].side, 'buy');
  });
}

for (const { reference, price, enters } of [
  { reference: 10000000000000000n, price: 9900000000000000n, enters: true },
  { reference: 10000000000000000n, price: 9900000000000001n, enters: false },
  { reference: 18446744073709551615n, price: 18262276632972456098n, enters: true },
  { reference: 18446744073709551615n, price: 18262276632972456099n, enters: false },
]) {
  test(`a raw U64 close of ${price} against median ${reference} permits entry: ${enters}`, () => {
    const p = setup(); warm(p, reference);
    assert.deepEqual(tick(p, price - 1n), []);
    const orders = tick(p, price);
    assert.equal(orders.length, enters ? 1 : 0);
    if (enters) assert.equal(orders[0].side, 'buy');
  });
}

test('a one-unit falling U64 close cannot be mistaken for stabilization', () => {
  const p = setup(); warm(p, 10000000000000000n);
  assert.deepEqual(tick(p, 9800000000000001n), []);
  assert.deepEqual(tick(p, 9800000000000000n), []);
});

test('an even lookback preserves a half-unit median', () => {
  const p = setup();
  for (let i = 0; i < 30; i++) assert.deepEqual(tick(p, 101n), []);
  for (let i = 0; i < 30; i++) assert.deepEqual(tick(p, 102n), []);
  assert.deepEqual(tick(p, 99n), []);
  const orders = tick(p, 100n);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, 'buy');
});

test('an odd lookback compares the exact middle close', () => {
  const p = setup(); p.strategy = new ReversionStrategy({ lookback: 5 });
  for (let i = 0; i < 5; i++) assert.deepEqual(tick(p, 10000n), []);
  assert.deepEqual(tick(p, 9800n), []);
  const orders = tick(p, 9810n);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, 'buy');
});

test('position size respects cash, the published weight cap, and observed depth', () => {
  const p = setup({ caps: { ...HELLO.caps, max_weight_bps: 3000 } }); warm(p);
  p.state.cash = 500000000n;
  tick(p, 98000);
  const [order] = tick(p, 98100, { depth: ['200000000000'] });
  assert.equal(order.notional_quote_units, 200000000n);
});

test('a long data gap invalidates the stale entry reference', () => {
  const p = setup(); warm(p); tick(p, 98000);
  for (let i = 0; i < 6; i++) tick(p, 98000, { gap: true });
  assert.deepEqual(tick(p, 98100), []);
});

test('missing bars never reuse an old signal to place an order', () => {
  const p = setup(); warm(p); tick(p, 98000);
  assert.deepEqual(tick(p, 98100, { gap: true }), []);
});

test('a held position exits after its value exceeds the profit threshold', () => {
  const p = setup(); warm(p); const qty = held(p);
  const [order] = tick(p, 100000);
  assert.equal(order.side, 'sell');
  assert.equal(order.qty, qty);
});

test('a held position exits at the loss threshold', () => {
  const p = setup(); warm(p); const qty = held(p);
  const [order] = tick(p, 96000);
  assert.equal(order.side, 'sell');
  assert.equal(order.qty, qty);
});

test('a rejected buy is not confused with a filled position', () => {
  const p = setup(); warm(p); tick(p, 98000);
  assert.equal(tick(p, 98100)[0].side, 'buy');
  const orders = tick(p, 98200, { fills: [{ side: 'buy', symbol: 'CBBTC', status: 'rejected' }] });
  assert.ok(orders.every(order => order.side === 'buy'));
  assert.equal(p.state.positions.size, 0);
});

for (const { missingBars, fillHasBar } of [
  { missingBars: 0, fillHasBar: true },
  { missingBars: 2, fillHasBar: true },
  { missingBars: 0, fillHasBar: false },
]) {
  test(`cooldown waits eight observed bars after a sale, with ${missingBars} missing bars and fill bar present: ${fillHasBar}`, () => {
    const p = setup(); warm(p); tick(p, 98000);
    assert.equal(tick(p, 98100)[0].side, 'buy');
    const qty = held(p);
    assert.equal(tick(p, 100000)[0].side, 'sell');
    p.state.positions.clear();
    p.state.cash = p.state.equity = 1000000000n;

    const seq = p.state.seq;
    const fill = {
      client_id: 'sale', side: 'sell', symbol: 'CBBTC', status: 'filled', reason: null,
      decided_bar: seq - 1, fill_bar: seq, price: '10000000000', qty: String(qty),
      notional_quote_units: '800000000', fee_quote_units: '320000',
    };
    assert.deepEqual(tick(p, 98000, { fills: [fill], gap: !fillHasBar }), []);
    for (let i = 0; i < missingBars; i++) assert.deepEqual(tick(p, 98000, { gap: true }), []);
    for (let i = 1; i < 8; i++) assert.deepEqual(tick(p, 98000), [], `observed bar ${i} after sale`);
    assert.equal(tick(p, 98000)[0].side, 'buy');
  });
}

test('the portfolio drawdown brake stays latched and prevents re-entry', () => {
  const p = setup(); warm(p);
  p.state.equity = 890000000n;
  tick(p, 98000);
  assert.deepEqual(tick(p, 98100), []);
  p.state.equity = 1000000000n;
  assert.deepEqual(tick(p, 98200), []);
});

test('the portfolio brake activates at exactly ten percent drawdown', () => {
  const p = setup(); warm(p);
  p.state.cash = p.state.equity = 900000000n;
  tick(p, 98000);
  assert.deepEqual(tick(p, 98100), []);
  p.state.cash = p.state.equity = 1000000000n;
  assert.deepEqual(tick(p, 98200), []);
});

test('one quote unit above the brake boundary still permits entry', () => {
  const p = setup(); warm(p);
  p.state.cash = p.state.equity = 900000001n;
  assert.deepEqual(tick(p, 98000), []);
  assert.equal(tick(p, 98100)[0].side, 'buy');
});

test('the brake follows a new equity peak and remains latched after recovery', () => {
  const p = setup(); warm(p);
  p.state.cash = p.state.equity = 1100000000n;
  assert.deepEqual(tick(p, 100000), []);
  p.state.cash = p.state.equity = 990000001n;
  assert.deepEqual(tick(p, 98000), []);
  assert.equal(tick(p, 98100)[0].side, 'buy');
  p.state.cash = p.state.equity = 990000000n;
  assert.deepEqual(tick(p, 98200), []);
  p.state.cash = p.state.equity = 1200000000n;
  assert.deepEqual(tick(p, 98300), []);
});

test('the brake boundary exits a position that has no other exit signal', () => {
  const p = setup(); warm(p); const qty = held(p, 100000);
  p.state.cash = 100000000n;
  p.state.equity = 900000000n;
  const [order] = tick(p, 100000);
  assert.equal(order.side, 'sell');
  assert.equal(order.qty, qty);
});

test('a rejected risk exit is retried without starting a sale cooldown', () => {
  const p = setup(); warm(p); const qty = held(p);
  assert.equal(tick(p, 96000)[0].side, 'sell');
  const seq = p.state.seq;
  const fill = {
    client_id: 'sale', side: 'sell', symbol: 'CBBTC', status: 'rejected', reason: 'max_slippage',
    decided_bar: seq - 1, fill_bar: seq, price: '0', qty: '0',
    notional_quote_units: '0', fee_quote_units: '0',
  };
  const [order] = tick(p, 96000, { fills: [fill] });
  assert.equal(order.side, 'sell');
  assert.equal(order.qty, qty);
  p.state.positions.clear();
  p.state.cash = p.state.equity = 1000000000n;
  assert.equal(tick(p, 96000)[0].side, 'buy');
});

test('a long data gap never disables an existing position risk exit', () => {
  const p = setup(); warm(p); const qty = held(p);
  for (let i = 0; i < 6; i++) tick(p, 96000, { gap: true });
  const [order] = tick(p, 96000);
  assert.equal(order.side, 'sell');
  assert.equal(order.qty, qty);
});

test('a flat held position exits on its 360th observed bar', () => {
  const p = setup(); warm(p); const qty = held(p, 100000);
  for (let i = 1; i < 360; i++) assert.deepEqual(tick(p, 100000), []);
  const [order] = tick(p, 100000);
  assert.equal(order.side, 'sell');
  assert.equal(order.qty, qty);
});

test('warmup batches update indicators but cannot send orders', () => {
  const p = setup(); warm(p); p.state.warmingUp = true;
  tick(p, 98000);
  assert.deepEqual(tick(p, 98100), []);
});

test('replaying the same prefix produces exactly the same decisions', () => {
  const a = setup(); const b = setup();
  const prices = [...Array(60).fill(100000), 98000, 98100, 98050, 98700];
  for (const price of prices) assert.deepEqual(tick(a, price), tick(b, price));
});
