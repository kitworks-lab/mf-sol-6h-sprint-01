export interface Tick {
  slot: number;
  price: number;
  buy: boolean;
  sol: bigint;
  user: string;
  creator: string;
  reserve: bigint;
}

export interface Tape {
  ticks: Tick[];
  created: number;
  creator: string;
  creatorSold: boolean;
  decided: boolean;
}

export interface EntrySignal {
  targetLamports: bigint;
  momentum: number;
  buyerCount: number;
}

export type EntryFamily = 'graduation' | 'dip-reclaim' | 'early-organic';

const SOL = 1_000_000_000n;

export function priceOf(virtualQuote: bigint, virtualTokens: bigint): number {
  return virtualTokens === 0n ? 0 : Number(virtualQuote) / Number(virtualTokens);
}

export function entrySignal(tape: Tape, slot: number, reserve: bigint, family: EntryFamily): EntrySignal | null {
  if (tape.decided || tape.creatorSold || slot - tape.created < (family === 'early-organic' ? 60 : 20) || reserve < 3n * SOL) return null;
  const recent = tape.ticks.slice(-10);
  if (recent.length < 7 || slot - recent[recent.length - 1].slot > 8) return null;

  const buyers = new Set(recent.filter((tick) => tick.buy && tick.user !== tape.creator).map((tick) => tick.user));
  if (buyers.size < 4) return null;

  const older = recent.slice(0, 5);
  const newer = recent.slice(-5);
  const oldBuy = older.reduce((sum, tick) => sum + (tick.buy ? tick.sol : 0n), 0n);
  const newBuy = newer.reduce((sum, tick) => sum + (tick.buy ? tick.sol : 0n), 0n);
  const newSell = newer.reduce((sum, tick) => sum + (tick.buy ? 0n : tick.sol), 0n);
  const allBuy = recent.reduce((sum, tick) => sum + (tick.buy ? tick.sol : 0n), 0n);
  const allSell = recent.reduce((sum, tick) => sum + (tick.buy ? 0n : tick.sol), 0n);
  const first = recent[recent.length - 6].price;
  const last = recent[recent.length - 1].price;
  const high = Math.max(...recent.map((tick) => tick.price));
  const momentum = first > 0 ? last / first - 1 : 0;
  const lastTwo = recent.slice(-2);
  const largestBuy = recent.reduce((largest, tick) => tick.buy && tick.user !== tape.creator && tick.sol > largest ? tick.sol : largest, 0n);

  if (allBuy < 150_000_000n || allSell * 2n >= allBuy) return null;
  if (largestBuy * 2n >= allBuy) return null;

  let eligible = false;
  if (family === 'graduation') {
    eligible = reserve >= 15n * SOL && buyers.size >= 5 && momentum >= 0.03 && last >= high * 0.92 &&
      newBuy >= oldBuy && newSell * 2n < newBuy && recent.slice(-3).filter((tick) => tick.buy).length >= 2;
  } else if (family === 'dip-reclaim') {
    const history = tape.ticks.slice(-24);
    const highTick = history.reduce((best, tick) => tick.price > best.price ? tick : best, history[0]);
    const drawdown = highTick.price > 0 ? last / highTick.price : 1;
    const preReclaim = history.slice(-6, -1);
    const trough = preReclaim.length > 0 ? Math.min(...preReclaim.map((tick) => tick.price)) : last;
    const tail = recent.slice(-4);
    eligible = highTick.reserve >= 15n * SOL && reserve >= 15n * SOL && drawdown >= 0.75 && drawdown <= 0.92 &&
      trough > 0 && last >= trough * 1.04 && buyers.size >= 5 &&
      tail.filter((tick) => tick.buy && tick.user !== tape.creator).length >= 3 && newSell < newBuy && lastTwo[1].buy;
  } else {
    eligible = momentum >= 0.10 && last >= high * 0.90 && buyers.size >= 4 &&
      newBuy >= oldBuy + oldBuy / 2n && newSell * 3n < newBuy && lastTwo.every((tick) => tick.buy);
  }
  if (!eligible) return null;

  const strong = reserve >= 20n * SOL && buyers.size >= 8 && momentum >= 0.25 && newBuy >= 1_500_000_000n;
  const exceptional = reserve >= 50n * SOL && buyers.size >= 10 && momentum >= 0.35 && newBuy >= 2_500_000_000n;
  const medium = reserve >= 8n * SOL && buyers.size >= 6 && momentum >= 0.15 && newBuy >= 500_000_000n;
  const targetLamports = family === 'graduation'
    ? exceptional || strong ? 500_000_000n : reserve >= 15n * SOL ? 100_000_000n : 50_000_000n
    : family === 'dip-reclaim'
      ? reserve >= 30n * SOL && buyers.size >= 6 ? 100_000_000n : 50_000_000n
      : exceptional || strong ? 500_000_000n : 10_000_000n;
  return { targetLamports, momentum, buyerCount: buyers.size };
}

export interface ExitSignal {
  exit: boolean;
  updatePeak: number;
}

export function exitSignal(tape: Tape, slot: number, mark: number, entry: number, peak: number, entered: number, family: EntryFamily): ExitSignal {
  const nextPeak = Math.max(peak, mark);
  const recent = tape.ticks.slice(-8);
  const buyVolume = recent.reduce((sum, tick) => sum + (tick.buy ? tick.sol : 0n), 0n);
  const sellVolume = recent.reduce((sum, tick) => sum + (tick.buy ? 0n : tick.sol), 0n);
  const creatorDump = recent.some((tick) => !tick.buy && tick.user === tape.creator && slot - tick.slot <= 4);
  const whaleDump = recent.some((tick) => !tick.buy && tick.sol >= 500_000_000n) && sellVolume > buyVolume / 2n;
  const flowFade = recent.length >= 4 && sellVolume > buyVolume;
  const profit = entry > 0 ? nextPeak / entry : 1;
  const pullback = nextPeak > 0 ? mark / nextPeak : 1;
  const trailingBps = flowFade || sellVolume * 2n >= buyVolume ? 800 : 1_200;
  const trailingFloor = 1 - trailingBps / 10_000;
  const armedTrail = profit >= 1.25 && pullback <= trailingFloor;
  const hardStop = mark <= entry * 0.94;
  const failedFlow = slot - entered >= 6 && profit < 1.05 && flowFade && mark < entry * 1.02;
  const stale = slot - entered >= (family === 'graduation' ? 180 : 48) && nextPeak < entry * 1.05;
  const graduationApproach = family !== 'graduation' && (recent.some((tick) => tick.reserve >= 65n * 1_000_000_000n) ||
    (tape.ticks.length > 0 && tape.ticks[tape.ticks.length - 1].reserve >= 65n * 1_000_000_000n));
  return {
    exit: creatorDump || whaleDump || armedTrail || hardStop || failedFlow || stale || graduationApproach || slot - entered >= 1_000,
    updatePeak: nextPeak,
  };
}
