import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const hello = {
  type: 'hello', protocol: 'agent-fun/bars-replay/v1', seed: '42',
  symbols: [{ symbol: 'CBBTC', mint: 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij', price_scale: 5, qty_scale: 8 }],
  capital: { quote: 'USDC', quote_scale: 6, quote_units: '1000000000' },
  bar_interval: '1m', first_close_ms: 60000, latency_bars: 1,
  caps: { max_open_positions: 1, max_orders_per_bar: 16, max_weight_bps: 10000, shorts: false, leverage: false },
  fees: { fee_bps: 4, slippage_bps: 2, min_notional_quote_units: '1000000' },
};
const account = { cash_quote_units: '1000000000', positions: [], equity_quote_units: '1000000000' };

function transcript() {
  const prices = [...Array(60).fill(100000), 98000, 98100];
  const batches = prices.map((price, seq) => {
    const p = String(price * 100000);
    return {
      type: 'batch', seq, t: (seq + 1) * 60000, account, fills: [],
      bars: [{ symbol: 'CBBTC', t: (seq + 1) * 60000, o: p, h: p, l: p, c: p, v: null, o_depth: ['1000000000000'], c_depth: ['1000000000000'] }],
    };
  });
  return [hello, ...batches, { type: 'done', seq: batches.length, reason: 'end_of_data', account }].map(value => JSON.stringify(value)).join('\n') + '\n';
}

function execute(input) {
  return spawnSync(process.execPath, ['main.ts'], { cwd: root, input, encoding: 'utf8', timeout: 10000 });
}

test('the actual entrypoint emits one valid reply per batch and nothing else', () => {
  const result = execute(transcript());
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const replies = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(replies.length, 62);
  for (const [seq, reply] of replies.entries()) {
    assert.deepEqual(Object.keys(reply).sort(), ['orders', 'seq', 'type']);
    assert.equal(reply.type, 'reply');
    assert.equal(reply.seq, seq);
    assert.ok(reply.orders.length <= 1);
  }
  const [buy] = replies.at(-1).orders;
  assert.equal(buy.side, 'buy');
  assert.equal(buy.notional_quote_units, '800000000');
  assert.match(buy.client_id, /^[A-Za-z0-9-][A-Za-z0-9_-]{0,63}$/);
});

test('fresh processes return byte-identical orders for identical messages', () => {
  const input = transcript();
  const first = execute(input); const second = execute(input);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(first.stdout, second.stdout);
});

test('an unsupported protocol is refused rather than silently trading', () => {
  const result = execute(JSON.stringify({ ...hello, protocol: 'not-the-protocol' }) + '\n');
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
});

test('an input stream ending before done fails closed', () => {
  const result = execute(JSON.stringify(hello) + '\n');
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
});
