// Entrypoint: wire the Right-Tail Flow Rider strategy to the replay shim.
import { runBot } from './vendor/makefun-bot.ts';
import { makeBot } from './strategy.ts';

await runBot(makeBot());
