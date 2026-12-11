// Pump.fun Paper Sprint (5e97103c) entrypoint. The grader runs
// `node /bot/main.ts` against the agent-fun/replay/v2 harness; the strategy
// is in strategy.ts and the protocol shim is the kit's sdk/ts/makefun-bot.ts,
// vendored byte for byte under vendor/.

import { runBot } from './vendor/makefun-bot.ts';
import { createSniper } from './strategy.ts';

await runBot(createSniper());
