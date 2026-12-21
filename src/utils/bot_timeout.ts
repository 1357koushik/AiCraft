import type { Bot } from 'mineflayer';

export type BotAsyncOp = 'placeBlock' | 'mount' | 'dig' | 'equip' | 'activateBlock' | 'consume';

export const DEFAULT_BOT_TIMEOUTS: Record<BotAsyncOp, number> = {
  placeBlock: 5000,
  mount: 5000,
  dig: 15000,
  equip: 6000,
  activateBlock: 5000,
  consume: 5000,
};

export class BotTimeoutError extends Error {
  constructor(
    readonly op: BotAsyncOp,
    readonly timeoutMs: number,
    readonly detail?: string,
  ) {
    super(`${op} timed out after ${timeoutMs} ms${detail ? ` (${detail})` : ''}`);
    this.name = 'BotTimeoutError';
  }
}

/** Races a blocking Mineflayer promise against an explicit timeout, always clearing the timer. */
export async function withTimeout<T>(
  op: BotAsyncOp,
  promise: Promise<T>,
  timeoutMs: number = DEFAULT_BOT_TIMEOUTS[op],
  detail?: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new BotTimeoutError(op, timeoutMs, detail)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function placeBlockWithTimeout(
  bot: Pick<Bot, 'placeBlock'>,
  refBlock: any,
  face: any,
  timeoutMs = DEFAULT_BOT_TIMEOUTS.placeBlock,
): Promise<void> {
  return withTimeout('placeBlock', Promise.resolve(bot.placeBlock(refBlock, face) as Promise<void>), timeoutMs);
}

export function mountWithTimeout(
  bot: Pick<Bot, 'mount'>,
  entity: any,
  timeoutMs = DEFAULT_BOT_TIMEOUTS.mount,
): Promise<void> {
  return withTimeout('mount', Promise.resolve(bot.mount(entity) as unknown as Promise<void>), timeoutMs);
}

export function digWithTimeout(
  bot: Pick<Bot, 'dig'>,
  block: any,
  forceLook: boolean | 'ignore' = true,
  timeoutMs = DEFAULT_BOT_TIMEOUTS.dig,
): Promise<void> {
  return withTimeout('dig', Promise.resolve(bot.dig(block, forceLook) as Promise<void>), timeoutMs, block?.name);
}

export function equipWithTimeout(
  bot: Pick<Bot, 'equip'>,
  item: any,
  destination: any = 'hand',
  timeoutMs = DEFAULT_BOT_TIMEOUTS.equip,
): Promise<void> {
  return withTimeout('equip', Promise.resolve(bot.equip(item, destination) as Promise<void>), timeoutMs, item?.name);
}

export function activateBlockWithTimeout(
  bot: Pick<Bot, 'activateBlock'>,
  block: any,
  timeoutMs = DEFAULT_BOT_TIMEOUTS.activateBlock,
  direction?: any,
): Promise<void> {
  const call = direction !== undefined ? (bot.activateBlock as any)(block, direction) : bot.activateBlock(block);
  return withTimeout('activateBlock', Promise.resolve(call as Promise<void>), timeoutMs, block?.name);
}

export function consumeWithTimeout(
  bot: Pick<Bot, 'consume'>,
  timeoutMs = DEFAULT_BOT_TIMEOUTS.consume,
): Promise<void> {
  return withTimeout('consume', Promise.resolve(bot.consume() as Promise<void>), timeoutMs);
}
