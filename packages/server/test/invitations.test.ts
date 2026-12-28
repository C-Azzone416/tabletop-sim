/**
 * Verifier tests. All names and passphrases are made up.
 *
 * scrypt is swapped for a cheap stand-in so limits and timing are deterministic;
 * player-invitations.test.ts covers the real derivation end to end.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash, randomBytes } from "node:crypto";

interface KdfCall {
  salt: Buffer;
  length: number;
  options: Record<string, number>;
}

const kdf = vi.hoisted(() => ({
  calls: [] as unknown[],
  held: [] as Array<() => void>,
  hold: false,
}));

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    scrypt: (
      password: string,
      salt: Buffer,
      length: number,
      options: Record<string, number>,
      callback: (error: Error | null, derived: Buffer) => void,
    ) => {
      kdf.calls.push({ salt, length, options });
      const finish = () => callback(null, actual.createHash("sha256").update(salt).update(password).digest());
      if (kdf.hold) kdf.held.push(finish);
      else void Promise.resolve().then(finish);
    },
  };
});

const PASSPHRASE = "made-up-passphrase-for-alice";
const OTHER = "made-up-passphrase-for-bob-x";
const WRONG = "made-up-passphrase-not-right";

const random = (bytes: number) => randomBytes(bytes).toString("base64url");

function entry(name: string, passphrase: string, overrides: Record<string, unknown> = {}) {
  const salt = randomBytes(16);
  return {
    name,
    version: random(16),
    salt: salt.toString("base64url"),
    hash: createHash("sha256").update(salt).update(passphrase).digest("base64url"),
    ...overrides,
  };
}

const setting = (...players: unknown[]) => JSON.stringify({ v: 1, players });

function configure(...players: unknown[]) {
  process.env.PLAYER_INVITATIONS = setting(...players);
}

/** A fresh module each time, so throttle state never leaks between tests. */
async function load() {
  vi.resetModules();
  return import("../src/auth/invitations.js");
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

async function releaseAll() {
  await settle();
  while (kdf.held.length > 0) {
    kdf.held.shift()!();
    await settle();
  }
}

const original = process.env.PLAYER_INVITATIONS;

beforeEach(() => {
  kdf.calls.length = 0;
  kdf.held.length = 0;
  kdf.hold = false;
  delete process.env.PLAYER_INVITATIONS;
});

afterEach(() => {
  vi.useRealTimers();
  if (original === undefined) delete process.env.PLAYER_INVITATIONS;
  else process.env.PLAYER_INVITATIONS = original;
});

describe("invitations — setup validation", () => {
  async function expectUnusable() {
    const { verifyInvitation, currentRevision, InvitationConfigError } = await load();
    expect(currentRevision("Alice")).toBeNull();
    const error = await verifyInvitation("Alice", PASSPHRASE, "source-a").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvitationConfigError);
    expect((error as Error).message).toBe("Invitation setup is missing or invalid");
    expect(kdf.calls).toHaveLength(0);
  }

  it("fails closed when the setting is absent", async () => {
    await expectUnusable();
  });

  const good = () => entry("Alice", PASSPHRASE);
  const sharedSalt = random(16);

  it.each<[string, () => string]>([
    ["empty", () => ""],
    ["not JSON", () => "{not json"],
    ["not an object", () => "[]"],
    ["an unknown format version", () => JSON.stringify({ v: 2, players: [good()] })],
    ["an extra top-level key", () => JSON.stringify({ v: 1, players: [good()], extra: 1 })],
    ["an extra entry key", () => setting({ ...good(), extra: 1 })],
    ["a short salt", () => setting({ ...good(), salt: random(8) })],
    ["a short hash", () => setting({ ...good(), hash: random(16) })],
    ["a short version", () => setting({ ...good(), version: random(8) })],
    ["padded base64", () => setting({ ...good(), salt: `${random(16)}==` })],
    ["an untrimmed name", () => setting(entry(" Alice", PASSPHRASE))],
    ["an over-long name", () => setting(good(), entry("A".repeat(21), OTHER))],
    ["a control character in a name", () => setting(good(), entry("Bo\u0007b", OTHER))],
    ["an invisible character in a name", () => setting(good(), entry("Bo\u200bb", OTHER))],
    ["a repeated name", () => setting(good(), entry("Alice", OTHER))],
    ["names differing only by case", () => setting(good(), entry("alice", OTHER))],
    ["names differing only by spacing", () => setting(good(), entry("Bo Li", OTHER), entry("Bo  Li", WRONG))],
    ["a reused salt", () => setting({ ...good(), salt: sharedSalt }, { ...entry("Bob", OTHER), salt: sharedSalt })],
    ["an oversized value", () => `${setting(good())}${" ".repeat(64 * 1024)}`],
  ])("rejects the whole roster for %s", async (_label, build) => {
    process.env.PLAYER_INVITATIONS = build();
    await expectUnusable();
  });

  it("treats an empty roster as valid but permitting nobody", async () => {
    configure();
    const { verifyInvitation, currentRevision } = await load();
    expect(currentRevision("Alice")).toBeNull();
    await expect(verifyInvitation("Alice", PASSPHRASE, "source-a")).resolves.toBeNull();
  });

  it("does not cap the number of players below the byte limit", async () => {
    configure(...Array.from({ length: 200 }, (_, i) => entry(`Player ${i}`, `made-up-passphrase-${i}`)));
    const { currentRevision } = await load();
    expect(currentRevision("Player 199")).not.toBeNull();
  });

  it("returns null, without throwing, for names that are not on the roster", async () => {
    configure(entry("Alice", PASSPHRASE));
    const { currentRevision } = await load();
    for (const name of ["", "alice", " Alice", "__proto__", "constructor", "x".repeat(10_000)]) {
      expect(currentRevision(name)).toBeNull();
    }
  });
});

describe("invitations — verification", () => {
  it("accepts the right passphrase and returns the current revision", async () => {
    const alice = entry("Alice", PASSPHRASE);
    configure(alice);
    const { verifyInvitation, currentRevision } = await load();

    const result = await verifyInvitation("Alice", PASSPHRASE, "source-a");

    expect(result).toEqual({ name: "Alice", revision: currentRevision("Alice") });
    expect(result!.revision).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(result!.revision).not.toBe(alice.hash);
    expect(result!.revision).not.toBe(alice.salt);
  });

  it.each([
    ["a wrong passphrase", "Alice", WRONG],
    ["another player's passphrase", "Alice", OTHER],
    ["an unknown name", "Mallory", PASSPHRASE],
    ["a name in another case", "alice", PASSPHRASE],
    ["a padded name", "Alice ", PASSPHRASE],
    ["a passphrase in another case", "Alice", PASSPHRASE.toUpperCase()],
    ["a padded passphrase", "Alice", `${PASSPHRASE} `],
  ])("returns null for %s", async (_label, name, passphrase) => {
    configure(entry("Alice", PASSPHRASE), entry("Bob", OTHER));
    const { verifyInvitation } = await load();
    await expect(verifyInvitation(name, passphrase, "source-a")).resolves.toBeNull();
  });

  it("does the same hashing work for known and unknown names", async () => {
    configure(entry("Alice", PASSPHRASE));
    const { verifyInvitation } = await load();

    await verifyInvitation("Alice", WRONG, "source-a");
    await verifyInvitation("Mallory", WRONG, "source-a");

    const calls = kdf.calls as KdfCall[];
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.salt).toHaveLength(16);
      expect(call.length).toBe(32);
      expect(call.options).toEqual({ N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });
    }
  });

  it("refuses empty and over-long passphrases without hashing them", async () => {
    configure(entry("Alice", PASSPHRASE));
    const { verifyInvitation } = await load();

    await expect(verifyInvitation("Alice", "", "source-a")).resolves.toBeNull();
    await expect(verifyInvitation("Alice", "x".repeat(201), "source-a")).resolves.toBeNull();
    expect(kdf.calls).toHaveLength(0);
  });
});

describe("invitations — revision", () => {
  it("changes only for the player who is rotated or removed", async () => {
    const alice = entry("Alice", PASSPHRASE);
    const bob = entry("Bob", OTHER);
    configure(alice, bob);
    const { currentRevision } = await load();
    const before = { alice: currentRevision("Alice"), bob: currentRevision("Bob") };
    expect(before.alice).not.toBe(before.bob);

    const rotated = entry("Alice", WRONG);
    configure(rotated, bob);
    expect(currentRevision("Alice")).not.toBe(before.alice);
    expect(currentRevision("Bob")).toBe(before.bob);

    configure(bob);
    expect(currentRevision("Alice")).toBeNull();
    expect(currentRevision("Bob")).toBe(before.bob);

    configure(entry("Alice", PASSPHRASE), bob);
    expect(currentRevision("Alice")).not.toBeNull();
    expect(currentRevision("Alice")).not.toBe(before.alice);
  });

  it("is derived from the invitation version, not the stored salt or hash", async () => {
    const alice = entry("Alice", PASSPHRASE);
    configure(alice);
    const { currentRevision } = await load();
    const before = currentRevision("Alice");

    configure(entry("Alice", WRONG, { version: alice.version }));
    expect(currentRevision("Alice")).toBe(before);
  });

  it.each([
    ["rotated", () => configure(entry("Alice", PASSPHRASE))],
    ["removed", () => configure()],
  ])("refuses an attempt whose player is %s while it is being checked", async (_label, change) => {
    configure(entry("Alice", PASSPHRASE));
    const { verifyInvitation } = await load();
    kdf.hold = true;

    const attempt = verifyInvitation("Alice", PASSPHRASE, "source-a");
    await settle();
    change();
    await releaseAll();

    await expect(attempt).resolves.toBeNull();
  });
});

describe("invitations — throttling", () => {
  async function setup() {
    configure(entry("Alice", PASSPHRASE));
    const mod = await load();
    vi.useFakeTimers();
    return mod;
  }

  async function failTimes(
    verify: (name: string, passphrase: string, source: string) => Promise<unknown>,
    times: number,
    source: string,
  ) {
    for (let i = 0; i < times; i += 1) {
      const attempt = verify("Alice", WRONG, source);
      await vi.advanceTimersByTimeAsync(8_000);
      await attempt;
    }
  }

  /** Asserts the next attempt from `source` starts hashing after exactly `ms`. */
  async function expectDelay(
    verify: (name: string, passphrase: string, source: string) => Promise<unknown>,
    source: string,
    ms: number,
  ) {
    const before = kdf.calls.length;
    const attempt = verify("Alice", WRONG, source);
    if (ms > 0) {
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(kdf.calls).toHaveLength(before);
    }
    await vi.advanceTimersByTimeAsync(ms > 0 ? 1 : 0);
    expect(kdf.calls).toHaveLength(before + 1);
    await attempt;
  }

  it("backs off after five failures, doubling up to a ceiling", async () => {
    const { verifyInvitation } = await setup();
    for (const ms of [0, 0, 0, 0, 0, 500, 1_000, 2_000, 4_000, 8_000, 8_000]) {
      await expectDelay(verifyInvitation, "source-a", ms);
    }
  });

  it("never locks out a name or, permanently, a source", async () => {
    const { verifyInvitation } = await setup();
    await failTimes(verifyInvitation, 20, "source-a");

    await expect(verifyInvitation("Alice", PASSPHRASE, "source-b")).resolves.not.toBeNull();

    const sameSource = verifyInvitation("Alice", PASSPHRASE, "source-a");
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(sameSource).resolves.not.toBeNull();
  });

  it("forgets failures after a quiet period", async () => {
    const { verifyInvitation } = await setup();
    await failTimes(verifyInvitation, 8, "source-a");
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    await expectDelay(verifyInvitation, "source-a", 0);
  });

  it("tracks a bounded number of sources, dropping the stalest", async () => {
    const { verifyInvitation } = await setup();
    await failTimes(verifyInvitation, 5, "source-a");
    for (let i = 0; i < 1024; i += 1) await verifyInvitation("Alice", WRONG, `other-${i}`);
    await expectDelay(verifyInvitation, "source-a", 0);
  });
});

describe("invitations — concurrency limits", () => {
  async function setup() {
    configure(entry("Alice", PASSPHRASE));
    const mod = await load();
    kdf.hold = true;
    return mod;
  }

  it("runs two hashes at a time and caps attempts in flight per source", async () => {
    const { verifyInvitation } = await setup();

    const queued = Array.from({ length: 8 }, () => verifyInvitation("Alice", PASSPHRASE, "source-a"));
    await settle();
    expect(kdf.calls).toHaveLength(2);
    await expect(verifyInvitation("Alice", PASSPHRASE, "source-a")).resolves.toBeNull();
    const elsewhere = verifyInvitation("Alice", PASSPHRASE, "source-b");

    await releaseAll();
    for (const result of await Promise.all([...queued, elsewhere])) expect(result).not.toBeNull();
    expect(kdf.calls).toHaveLength(9);
  });

  it("caps attempts in flight overall and recovers once they finish", async () => {
    const { verifyInvitation } = await setup();

    const queued = Array.from({ length: 64 }, (_, i) =>
      verifyInvitation("Alice", PASSPHRASE, `source-${i % 8}`),
    );
    await expect(verifyInvitation("Alice", PASSPHRASE, "source-late")).resolves.toBeNull();

    await releaseAll();
    await Promise.all(queued);

    const after = verifyInvitation("Alice", PASSPHRASE, "source-late");
    await releaseAll();
    await expect(after).resolves.not.toBeNull();
  });
});
