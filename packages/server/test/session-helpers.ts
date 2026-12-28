// Made-up invitations and proofs for tests. Nothing here is a real credential:
// every value is random and lives only as long as the test process.
import { randomBytes } from "node:crypto";
import { vi } from "vitest";
import { currentRevision } from "../src/auth/invitations.js";
import { issueSession, issueTicket, type PlayerSession } from "../src/auth/session-proof.js";

const random = (bytes: number) => randomBytes(bytes).toString("base64url");

export function stubSessionSecret(): void {
  vi.stubEnv("GAME_SESSION_SECRET", randomBytes(32).toString("hex"));
}

/** A roster that invites these names. Its passphrases are unknowable. */
export function invite(...names: string[]): void {
  const players = names.map((name) => ({ name, version: random(16), salt: random(16), hash: random(32) }));
  vi.stubEnv("PLAYER_INVITATIONS", JSON.stringify({ v: 1, players }));
}

export function sessionFor(
  profileId: string,
  name: string,
  revision = currentRevision(name)!,
  expiresAt = Date.now() + 60 * 60 * 1000,
): PlayerSession {
  return { profileId, name, revision, expiresAt };
}

export const ticketFor = (...args: Parameters<typeof sessionFor>) => issueTicket(sessionFor(...args)).token;
export const sessionTokenFor = (...args: Parameters<typeof sessionFor>) => issueSession(sessionFor(...args)).token;

export function authenticateMessage(token: string, expectedProfileId: string, joinCode?: string): string {
  return JSON.stringify({ type: "authenticate", token, expectedProfileId, joinCode });
}
