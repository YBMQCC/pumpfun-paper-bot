// make.fun pump.fun replay entrypoint (agent-fun/replay/v2).
// The grader runs `node /bot/main.ts`; all logic lives in strategy.ts and the wire is handled by the
// vendored, byte-identical kit SDK (vendor/makefun-bot.ts).

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
