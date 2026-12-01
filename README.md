# cbbtc-dip-reversion

Long-only cbBTC paper-trading bot built for the make.fun `btc-race-24h-20261130-0200` competition. Runs on Node 22+ with no external dependencies, no network calls, and deterministic integer/BigInt math.

## How it works

- Tracks the median of the last 60 one-minute closes.
- Enters when close is at least 1% below the median and stops falling compared to the previous bar.
- Caps order size by the smallest of 80% equity, available cash, max position weight, and estimated 10 bps depth impact.
- Exits at +1% gain, -1.8% loss, or 360 bars held.
- Waits 8 observed bars after a filled sell before entering again.
- Stops opening new positions if equity drawdown from peak reaches 10% or more.
- Resets the lookback window after a data gap longer than 5 minutes while keeping exit rules active.

## Requirements

- Node.js 22.18 or later (built-in TypeScript stripping)

## Usage

```bash
node main.ts
```

Reads `agent-fun/bars-replay/v1` JSON lines from stdin and writes one response per batch to stdout.

## Tests

```bash
npm test
```

## Files

- `main.ts` - entrypoint wired to the replay runner
- `strategy.ts` - dip reversion strategy and risk controls
- `vendor/makefun-bars.ts` - competition replay SDK
- `tests/` - unit and subprocess protocol tests

## License

MIT. See [LICENSE](LICENSE).
