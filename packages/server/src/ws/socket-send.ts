import type { WebSocket } from 'ws';

// Only buffer on a synchronous send failure. A slow or broken connection
// must not stop publication to other seats or cause a move to run again.
const pending = new WeakMap<WebSocket, string[]>();

export function discardFrames(socket: WebSocket): void {
  pending.delete(socket);
}

function write(socket: WebSocket, data: string): void {
  socket.send(data, (err) => {
    // An async transport error can arrive after later frames were sent.
    // Reconnect for a fresh view instead of replaying out of order.
    if (err && socket.readyState === 1) {
      discardFrames(socket);
      socket.terminate();
    }
  });
}

export function sendFrame(socket: WebSocket, data: string): void {
  if (socket.readyState !== 1) return;
  const queued = pending.get(socket);
  if (queued) {
    // Bound memory while preserving order. A broken socket has to reconnect
    // for a fresh view rather than skip frames or build an unbounded backlog.
    if (queued.length >= 32) {
      discardFrames(socket);
      socket.terminate();
      return;
    }
    queued.push(data);
    return;
  }

  try {
    write(socket, data);
  } catch {
    const frames = [data];
    pending.set(socket, frames);
    const flush = (delay: number) => {
      if (pending.get(socket) !== frames) return; // removed or reassigned
      try {
        while (socket.readyState === 1 && frames.length) {
          write(socket, frames[0]);
          frames.shift();
        }
        discardFrames(socket);
      } catch {
        if (delay < 4_000) {
          setTimeout(() => flush(delay * 2), delay * 2);
        } else {
          discardFrames(socket);
          socket.terminate();
        }
      }
    };
    setTimeout(() => flush(1_000), 1_000);
  }
}
