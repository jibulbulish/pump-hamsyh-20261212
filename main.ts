// Pump.fun 6h paper sprint entry: dip-and-bounce bot (see strategy.ts).
// The grader runs `node main.ts`; the SDK shim in vendor/ is the kit's
// sdk/ts/makefun-bot.ts, vendored byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
