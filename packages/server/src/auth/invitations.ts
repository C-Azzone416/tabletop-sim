/**
 * Invitation verification: a player name plus an owner-issued passphrase.
 *
 * The roster lives in one private server setting, written by
 * scripts/player-invitations.mjs. The format rules here and there must match.
 *
 * Names and passphrases are compared exactly: no trimming, case folding or
 * other normalisation. Anything missing or malformed permits nobody.
 */
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { isSupportedName, lookalikeNameKey, MAX_PASSPHRASE_LENGTH } from '@tabletop/shared';

const SETTING_NAME = 'PLAYER_INVITATIONS';
const MAX_SETTING_BYTES = 64 * 1024;

// Fixed here on purpose: a setting cannot lower (or inflate) the work factor.
const SCRYPT_OPTIONS = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const HASH_BYTES = 32;
const SALT_BYTES = 16;
const VERSION_BYTES = 16;

// Work and memory bounds. State is per process and resets on restart.
const MAX_CONCURRENT_HASHES = 2;
const MAX_PENDING = 64;
const MAX_PENDING_PER_SOURCE = 8;
const MAX_TRACKED_SOURCES = 1024;
const FREE_FAILURES = 5;
const BASE_DELAY_MS = 500;
const MAX_DELAY_MS = 8_000;
const FAILURE_TTL_MS = 15 * 60 * 1000;

export class InvitationConfigError extends Error {
  constructor() {
    // Fixed message: it must never carry any part of the setting.
    super('Invitation setup is missing or invalid');
    this.name = 'InvitationConfigError';
  }
}

interface Entry {
  revision: string;
  salt: Buffer;
  hash: Buffer;
}

type Roster = Map<string, Entry>;

let cache: { raw: string; roster: Roster | null } | undefined;

function hasExactKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every(key => actual.includes(key));
}

function decodeField(value: unknown, bytes: number): Buffer | null {
  if (typeof value !== 'string') return null;
  const decoded = Buffer.from(value, 'base64url');
  return decoded.length === bytes && decoded.toString('base64url') === value ? decoded : null;
}

function revisionFor(name: string, version: string): string {
  return createHash('sha256')
    .update(`tabletop-invitation-revision\0${name}\0${version}`)
    .digest('base64url');
}

/** Returns null unless the whole roster is valid. */
function parseRoster(raw: string): Roster | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!hasExactKeys(parsed, ['v', 'players']) || parsed.v !== 1 || !Array.isArray(parsed.players)) {
      return null;
    }

    const roster: Roster = new Map();
    const lookalikes = new Set<string>();
    const salts = new Set<string>();
    for (const player of parsed.players) {
      if (!hasExactKeys(player, ['name', 'version', 'salt', 'hash'])) return null;
      const { name, version } = player;
      const salt = decodeField(player.salt, SALT_BYTES);
      const hash = decodeField(player.hash, HASH_BYTES);
      if (!isSupportedName(name) || !decodeField(version, VERSION_BYTES) || !salt || !hash) return null;

      const lookalike = lookalikeNameKey(name);
      const saltKey = salt.toString('base64url');
      if (lookalikes.has(lookalike) || salts.has(saltKey)) return null;
      lookalikes.add(lookalike);
      salts.add(saltKey);

      roster.set(name, { revision: revisionFor(name, version as string), salt, hash });
    }
    return roster;
  } catch {
    // Parser errors can quote their input, so they are dropped here.
    return null;
  }
}

/** Reads the setting on every call; reparses only when it has changed. */
function loadRoster(): Roster | null {
  const raw = process.env[SETTING_NAME];
  if (!raw || Buffer.byteLength(raw, 'utf8') > MAX_SETTING_BYTES) return null;
  if (cache?.raw !== raw) cache = { raw, roster: parseRoster(raw) };
  return cache.roster;
}

/** Cheap and synchronous. Never throws; null means "do not trust this name". */
export function currentRevision(name: string): string | null {
  try {
    return loadRoster()?.get(name)?.revision ?? null;
  } catch {
    return null;
  }
}

// Unknown names are hashed against these, so they cost the same as known ones.
const DUMMY_SALT = randomBytes(SALT_BYTES);
const DUMMY_HASH = randomBytes(HASH_BYTES);

function deriveHash(passphrase: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(passphrase, salt, HASH_BYTES, SCRYPT_OPTIONS, (error, derived) => {
      if (error) reject(error);
      else resolve(derived);
    });
  });
}

let activeHashes = 0;
const hashQueue: Array<() => void> = [];

async function withHashSlot<T>(work: () => Promise<T>): Promise<T> {
  if (activeHashes < MAX_CONCURRENT_HASHES) activeHashes += 1;
  else await new Promise<void>(resolve => hashQueue.push(resolve));
  try {
    return await work();
  } finally {
    // Hand the slot straight to the next waiter so nothing can jump the queue.
    const next = hashQueue.shift();
    if (next) next();
    else activeHashes -= 1;
  }
}

let pending = 0;
const pendingBySource = new Map<string, number>();
const failuresBySource = new Map<string, { count: number; expiresAt: number }>();

function backoffMs(source: string): number {
  const record = failuresBySource.get(source);
  if (!record) return 0;
  if (record.expiresAt <= Date.now()) {
    failuresBySource.delete(source);
    return 0;
  }
  if (record.count < FREE_FAILURES) return 0;
  return Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (record.count - FREE_FAILURES));
}

function recordFailure(source: string): void {
  const previous = failuresBySource.get(source);
  const count = previous && previous.expiresAt > Date.now() ? previous.count + 1 : 1;
  // Delete first so insertion order tracks recency and eviction drops the stalest.
  failuresBySource.delete(source);
  failuresBySource.set(source, { count, expiresAt: Date.now() + FAILURE_TTL_MS });
  if (failuresBySource.size > MAX_TRACKED_SOURCES) {
    failuresBySource.delete(failuresBySource.keys().next().value as string);
  }
}

/**
 * Resolves to null for an unknown name, a wrong passphrase, or a refused
 * attempt (too many in flight), with no way to tell them apart.
 *
 * `source` identifies where the attempt came from and must be set by the
 * server, never taken from something the client controls. Throttling is keyed
 * on it alone, so bad guesses cannot lock a name out.
 */
export async function verifyInvitation(
  name: string,
  passphrase: string,
  source: string,
): Promise<{ name: string; revision: string } | null> {
  if (!loadRoster()) throw new InvitationConfigError();
  if (typeof passphrase !== 'string' || passphrase.length < 1 || passphrase.length > MAX_PASSPHRASE_LENGTH) {
    return null;
  }

  const sourceKey = createHash('sha256').update(String(source)).digest('base64url');
  const fromSource = pendingBySource.get(sourceKey) ?? 0;
  if (pending >= MAX_PENDING || fromSource >= MAX_PENDING_PER_SOURCE) return null;
  pending += 1;
  pendingBySource.set(sourceKey, fromSource + 1);

  try {
    const delay = backoffMs(sourceKey);
    if (delay > 0) await new Promise<void>(resolve => setTimeout(resolve, delay));

    return await withHashSlot(async () => {
      // Looked up after waiting, so a change made meanwhile is honoured.
      const roster = loadRoster();
      if (!roster) throw new InvitationConfigError();
      const entry = roster.get(name);
      const derived = await deriveHash(passphrase, entry?.salt ?? DUMMY_SALT);
      const equal = timingSafeEqual(derived, entry?.hash ?? DUMMY_HASH);

      if (!entry || !equal) {
        recordFailure(sourceKey);
        return null;
      }
      // Rotated or removed while hashing: fail closed.
      return currentRevision(name) === entry.revision ? { name, revision: entry.revision } : null;
    });
  } finally {
    pending -= 1;
    const remaining = (pendingBySource.get(sourceKey) ?? 1) - 1;
    if (remaining > 0) pendingBySource.set(sourceKey, remaining);
    else pendingBySource.delete(sourceKey);
  }
}
