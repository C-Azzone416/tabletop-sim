// Made-up invitations for the local E2E stack, new on every run and never
// written anywhere. The format matches scripts/player-invitations.mjs.
import { randomBytes, scryptSync } from "node:crypto";

// Names the real sign-in form may use. A replacement worker (after a failure)
// takes the next block, so it never reuses a name that may still hold a seat.
const NAMES_PER_WORKER = 32;
const WORKERS = 3;

export function invitedName(worker: number, index: number): string {
  if (worker >= WORKERS || index >= NAMES_PER_WORKER) {
    throw new Error("Out of invited test names: raise the limits in test/e2e/invitations.ts.");
  }
  return `Guest-${String(worker * NAMES_PER_WORKER + index).padStart(3, "0")}`;
}

/**
 * Puts throwaway sign-in settings in `env`, once per run: Playwright workers
 * inherit them. Anything already configured in the shell is replaced.
 */
export function provisionSignIn(env: NodeJS.ProcessEnv): void {
  if (env.E2E_PASSPHRASE) return;
  const passphrase = `e2e-fake-${randomBytes(24).toString("hex")}`;
  const random = (bytes: number) => randomBytes(bytes).toString("base64url");
  const players = Array.from({ length: NAMES_PER_WORKER * WORKERS }, (_, i) => {
    const salt = randomBytes(16);
    const hash = scryptSync(passphrase, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });
    return {
      name: invitedName(Math.floor(i / NAMES_PER_WORKER), i % NAMES_PER_WORKER),
      version: random(16),
      salt: salt.toString("base64url"),
      hash: hash.toString("base64url"),
    };
  });
  env.E2E_PASSPHRASE = passphrase;
  env.GAME_SESSION_SECRET = randomBytes(32).toString("hex");
  env.PLAYER_INVITATIONS = JSON.stringify({ v: 1, players });
}
