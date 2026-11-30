import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './src/strategy.ts';

await runBot(createStrategy());
