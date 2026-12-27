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
