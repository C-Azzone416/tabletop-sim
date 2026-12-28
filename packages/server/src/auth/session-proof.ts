import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  isUsableSessionSecret,
  PROOF_LIFETIME_SECONDS,
  PROOF_PURPOSE,
  PROOF_VERSION,
  type ProofPurpose,
} from '@tabletop/shared';
import { currentRevision } from './invitations.js';

export class SessionConfigError extends Error {
  constructor() {
    super('Session settings are missing or invalid');
    this.name = 'SessionConfigError';
  }
}

/** A verified player, and how long and under which invitation that holds. */
export interface PlayerSession {
  profileId: string;
  name: string;
  revision: string;
  /** Milliseconds. The end of the whole session, not of a ticket. */
  expiresAt: number;
}

interface Claims {
  aud: ProofPurpose;
  sub: string;
  name: string;
  rev: string;
  /** Seconds. */
  sessionExp: number;
  iat: number;
  exp: number;
}

const CLOCK_SKEW_SECONDS = 30;
const MAX_TOKEN_LENGTH = 1024;

// Read per call, and never defaulted: without a usable secret nothing can be
// issued or accepted.
function sessionSecret(): string {
  const secret = process.env.GAME_SESSION_SECRET;
  if (!isUsableSessionSecret(secret)) throw new SessionConfigError();
  return secret;
}

export function hasSessionSecret(): boolean {
  return isUsableSessionSecret(process.env.GAME_SESSION_SECRET);
}

// Each purpose gets its own derived key, so a proof issued for one use can
// never be replayed as another.
function sign(purpose: ProofPurpose, body: string): string {
  const key = createHmac('sha256', sessionSecret())
    .update(`tabletop:${purpose}:${PROOF_VERSION}`)
    .digest();
  return createHmac('sha256', key).update(body).digest('base64url');
}

function issue(purpose: ProofPurpose, player: Omit<PlayerSession, 'expiresAt'>, sessionExpiresAt: number | null) {
  const iat = Math.floor(Date.now() / 1000);
  const lifetimeEnd = iat + PROOF_LIFETIME_SECONDS[purpose];
  const sessionExp = sessionExpiresAt === null ? lifetimeEnd : Math.floor(sessionExpiresAt / 1000);
  const exp = Math.min(lifetimeEnd, sessionExp);
  const claims: Claims = {
    aud: purpose, sub: player.profileId, name: player.name, rev: player.revision, sessionExp, iat, exp,
  };
  const body = `${PROOF_VERSION}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
  return { token: `${body}.${sign(purpose, body)}`, expiresAt: exp * 1000 };
}

export function issueSession(player: Omit<PlayerSession, 'expiresAt'>) {
  return issue(PROOF_PURPOSE.session, player, null);
}

export function issueTicket(session: PlayerSession) {
  return issue(PROOF_PURPOSE.ticket, session, session.expiresAt);
}

/** False once the session has ended or the invitation was removed or replaced. */
export function isCurrentSession(session: PlayerSession): boolean {
  return Date.now() < session.expiresAt && currentRevision(session.name) === session.revision;
}

/** Whether a connection may still act. Only a dev fixture seat has no session. */
export function mayStillAct(user: { session?: PlayerSession }): boolean {
  return !user.session || isCurrentSession(user.session);
}

/** Keeps a dev fixture from superseding the reconnect of a signed-in player. */
export function reconnectKey(user: { profileId: string; devSeat?: boolean }): string {
  return user.devSeat ? `dev:${user.profileId}` : user.profileId;
}

/**
 * The player behind an untampered, unexpired, still-invited proof for this
 * purpose, or null. A server that cannot verify anything admits nobody.
 */
export function readProof(token: unknown, purpose: ProofPurpose): PlayerSession | null {
  if (!hasSessionSecret()) return null;
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== PROOF_VERSION) return null;

  const expected = Buffer.from(sign(purpose, `${parts[0]}.${parts[1]}`));
  const given = Buffer.from(parts[2]);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

  let claims: Claims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Claims;
  } catch {
    return null;
  }

  if (!claims || claims.aud !== purpose) return null;
  const { sub, name, rev, sessionExp, iat, exp } = claims;
  if (typeof sub !== 'string' || !sub || typeof name !== 'string' || typeof rev !== 'string') return null;
  if (![sessionExp, iat, exp].every(Number.isInteger)) return null;
  if (exp <= iat || exp > sessionExp || exp - iat > PROOF_LIFETIME_SECONDS[purpose]) return null;
  const now = Date.now();
  if (iat > now / 1000 + CLOCK_SKEW_SECONDS || exp * 1000 <= now) return null;

  const session = { profileId: sub, name, revision: rev, expiresAt: sessionExp * 1000 };
  return isCurrentSession(session) ? session : null;
}

export function bearerToken(authorization: string | undefined): string | null {
  return authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : null;
}
