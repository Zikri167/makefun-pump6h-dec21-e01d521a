// Entry point: the grader runs `node main.ts`. All logic lives in strategy.ts;
// the vendored shim owns the wire protocol.
import { runBot } from './vendor/makefun-bot.ts';
import { Strategy } from './strategy.ts';

const strategy = new Strategy();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
