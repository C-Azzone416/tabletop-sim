// Keep publication in the same order as the commits, including reconnects
// and timers. Never keep a database lease while sending a socket message.
const tails = new Map<string, Promise<void>>();

export async function inRoomOrder<T>(gameId: string, work: () => Promise<T>): Promise<T> {
  const result = (tails.get(gameId) ?? Promise.resolve()).then(work);
  const tail = result.then(() => {}, () => {});
  tails.set(gameId, tail);
  try {
    return await result;
  } finally {
    if (tails.get(gameId) === tail) tails.delete(gameId);
  }
}

// Timer callbacks have no caller to retry a failed operation. Reschedule
// outside the queue so other work can proceed during the backoff.
export function roomExpiry(
  gameId: string,
  attempt: () => Promise<void>,
  retry: (delayMs: number, fire: () => Promise<void>) => void,
): () => Promise<void> {
  let delayMs = 1_000;
  const fire = () => inRoomOrder(gameId, async () => {
    try {
      await attempt();
    } catch {
      retry(delayMs, fire);
      delayMs = Math.min(delayMs * 2, 30_000);
    }
  });
  return fire;
}
