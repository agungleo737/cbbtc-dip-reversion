import { runBars } from './vendor/makefun-bars.ts';
import { ReversionStrategy } from './strategy.ts';

const strategy = new ReversionStrategy();
await runBars({ onBatch: (state, batch) => strategy.onBatch(state, batch) });
