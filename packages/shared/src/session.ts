/**
 * Contract shared by the web app and the game server for signed-in sessions.
 * Nothing here is secret; signing keys stay in server-only settings.
 */

export const PROOF_VERSION = 'v1';

/** One purpose per proof: each derives its own key and audience. */
export const PROOF_PURPOSE = {
  /** Issued at sign-in, held server-side inside the web session. */
  session: 'player-session',
  /** Short-lived, given to the browser to open the socket or read its history. */
  ticket: 'player-ticket',
} as const;

export type ProofPurpose = (typeof PROOF_PURPOSE)[keyof typeof PROOF_PURPOSE];

export const PROOF_LIFETIME_SECONDS: Record<ProofPurpose, number> = {
  'player-session': 24 * 60 * 60,
  'player-ticket': 60,
};

export const MIN_SESSION_SECRET_LENGTH = 32;
export const MAX_PASSPHRASE_LENGTH = 200;
export const MAX_INVITED_NAME_LENGTH = 20;

export const SOCKET_CLOSE = {
  /** No valid session: the player must sign in again. */
  unauthenticated: 4001,
  /** The session is fine, but not for the account or room this page shows. */
  mismatch: 4004,
} as const;

/** Must be the first message on a game socket. */
export interface AuthenticateMessage {
  type: 'authenticate';
  /** A ticket, never the session itself. */
  token: string;
  /** The account the page was loaded for. */
  expectedProfileId: string;
  /** The room the page shows, if it shows one. Only that seat is resumed. */
  joinCode?: string;
}

/** Key for spotting names too alike to tell apart. Never used to match a sign-in. */
export function lookalikeNameKey(name: string): string {
  return name
    .normalize('NFKC')
    .replace(/\p{Default_Ignorable_Code_Point}/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .toUpperCase()
    .toLowerCase();
}

/**
 * A name a player can be invited under, taken exactly as given. Anything else is
 * refused, never trimmed or cleaned. scripts/player-invitations.mjs runs without
 * a build, so it keeps its own copy that must match.
 */
export function isSupportedName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length >= 1 &&
    name.length <= MAX_INVITED_NAME_LENGTH &&
    name === name.trim() &&
    // Anything that can be in a name without showing, joiners and variation selectors too.
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(name) &&
    lookalikeNameKey(name) !== ''
  );
}

/** At least 32 visible ASCII characters, so no spaces, line breaks or padding. */
export function isUsableSessionSecret(secret: unknown): secret is string {
  return (
    typeof secret === 'string' &&
    secret.length >= MIN_SESSION_SECRET_LENGTH &&
    /^[\x21-\x7e]+$/.test(secret)
  );
}
