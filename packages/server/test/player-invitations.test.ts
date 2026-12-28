/**
 * Generator tests, including that its output works with the server verifier.
 * All names and passphrases are made up or generated and thrown away.
 *
 * Assertions on passphrases and settings compare booleans, so that a failure
 * cannot print them. The interactive command itself is never run from here: it
 * only starts as the entry point of a real terminal, and the subprocess tests
 * give it pipes. Its name prompt is driven with stand-in streams.
 */
import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import {
  addPlayer,
  askName,
  buildRoster,
  generatePassphrase,
  nameFromEntry,
  readKeys,
  readRoster,
  removePlayer,
  rotatePlayer,
  RosterError,
} from "../../../scripts/player-invitations.mjs";
import { isSupportedName } from "@tabletop/shared";
import { currentRevision, verifyInvitation } from "../src/auth/invitations.js";

const SCRIPT = fileURLToPath(new URL("../../../scripts/player-invitations.mjs", import.meta.url));

const original = process.env.PLAYER_INVITATIONS;

afterEach(() => {
  if (original === undefined) delete process.env.PLAYER_INVITATIONS;
  else process.env.PLAYER_INVITATIONS = original;
});

const accepts = async (name: string, passphrase: string) =>
  (await verifyInvitation(name, passphrase, "local-test")) !== null;

const failure = async (work: () => unknown) => {
  try {
    await work();
  } catch (error) {
    return error as Error;
  }
  throw new Error("Expected a refusal");
};

describe("generator — passphrases", () => {
  it("makes 24 unambiguous symbols in groups of four, without repeats", () => {
    const made = Array.from({ length: 200 }, () => generatePassphrase());
    expect(made.every((p) => /^([a-kmnp-z2-9]{4}-){5}[a-kmnp-z2-9]{4}$/.test(p))).toBe(true);
    expect(new Set(made).size).toBe(made.length);
  });
});

describe("generator — works with the server verifier", { timeout: 60_000 }, () => {
  it("builds a roster whose passphrases are matched exactly", async () => {
    const phrase = "Made Up Phrase, For Tests Only";
    const generated = generatePassphrase();
    process.env.PLAYER_INVITATIONS = await buildRoster([
      { name: "Alice", passphrase: phrase },
      { name: "Zoë 🎲", passphrase: generated },
    ]);

    expect(await accepts("Alice", phrase)).toBe(true);
    expect(await accepts("Zoë 🎲", generated)).toBe(true);
    expect(await accepts("Alice", phrase.toLowerCase())).toBe(false);
    expect(await accepts("Alice", generated)).toBe(false);
  });

  it("adds, rotates and removes one player, leaving the others untouched", async () => {
    const alice = generatePassphrase();
    const start = await buildRoster([{ name: "Alice", passphrase: alice }]);
    const [aliceEntry] = readRoster(start);

    const added = await addPlayer(start, "Bob");
    process.env.PLAYER_INVITATIONS = added.setting;
    expect(JSON.stringify(readRoster(added.setting)[0]) === JSON.stringify(aliceEntry)).toBe(true);
    expect(await accepts("Alice", alice)).toBe(true);
    expect(await accepts("Bob", added.passphrase)).toBe(true);
    const revisions = { alice: currentRevision("Alice"), bob: currentRevision("Bob") };

    const rotated = await rotatePlayer(added.setting, "Bob");
    process.env.PLAYER_INVITATIONS = rotated.setting;
    expect(JSON.stringify(readRoster(rotated.setting)[0]) === JSON.stringify(aliceEntry)).toBe(true);
    expect(await accepts("Bob", added.passphrase)).toBe(false);
    expect(await accepts("Bob", rotated.passphrase)).toBe(true);
    expect(currentRevision("Alice")).toBe(revisions.alice);
    expect(currentRevision("Bob")).not.toBe(revisions.bob);

    process.env.PLAYER_INVITATIONS = removePlayer(rotated.setting, "Bob");
    expect(currentRevision("Bob")).toBeNull();
    expect(currentRevision("Alice")).toBe(revisions.alice);
    expect(await accepts("Bob", rotated.passphrase)).toBe(false);
  });

  it("refuses to add a name too close to an existing one, or to touch a missing one", async () => {
    const start = await buildRoster([{ name: "Alice", passphrase: generatePassphrase() }]);

    for (const work of [
      () => addPlayer(start, "Alice"),
      () => addPlayer(start, "ALICE"),
      () => rotatePlayer(start, "alice"),
      () => removePlayer(start, "Mallory"),
    ]) {
      expect(await failure(work)).toBeInstanceOf(RosterError);
    }
  });
});

describe("generator — refusals", () => {
  const phrase = "made-up-passphrase-number-one";
  const other = "made-up-passphrase-number-two";

  it.each<[string, Array<{ name: string; passphrase: string }>]>([
    ["no entries", []],
    ["names differing only by case", [{ name: "Alice", passphrase: phrase }, { name: "alice", passphrase: other }]],
    ["an untrimmed name", [{ name: "Alice ", passphrase: phrase }]],
    ["an over-long name", [{ name: "A".repeat(21), passphrase: phrase }]],
    ["a short passphrase", [{ name: "Alice", passphrase: "too-short" }]],
    ["an over-long passphrase", [{ name: "Alice", passphrase: "x".repeat(201) }]],
    ["a padded passphrase", [{ name: "Alice", passphrase: `${phrase} ` }]],
    ["a shared passphrase", [{ name: "Alice", passphrase: phrase }, { name: "Bob", passphrase: phrase }]],
  ])("refuses %s without quoting the input", async (_label, entries) => {
    const error = await failure(() => buildRoster(entries));
    expect(error).toBeInstanceOf(RosterError);
    for (const { name, passphrase } of entries) {
      expect(error.message.includes(name)).toBe(false);
      expect(error.message.includes(passphrase)).toBe(false);
    }
  });

  it("refuses an oversized roster before doing any hashing", async () => {
    const entries = Array.from({ length: 1_000 }, (_, i) => ({
      name: `Player ${i}`,
      passphrase: `made-up-passphrase-number-${i}`,
    }));
    const error = await failure(() => buildRoster(entries));
    expect(error.message).toMatch(/too large/);
  });

  it("does not quote an invalid existing setting", async () => {
    const error = await failure(() => readRoster('{"v":1,"players":"made-up-private-text'));
    expect(error).toBeInstanceOf(RosterError);
    expect(error.message.includes("made-up-private-text")).toBe(false);
  });

  it.each(["Alice", "A".repeat(20), "Bo Li", "Zoë 🎲", " Alice", "A".repeat(21), "Bo\u200bb", "Bo\nb", "\u3164"])(
    "agrees with the verifier about the name %j",
    (name) => {
      const bytes = (n: number) => Buffer.alloc(n, 1).toString("base64url");
      const setting = JSON.stringify({
        v: 1,
        players: [{ name, version: bytes(16), salt: bytes(16), hash: bytes(32) }],
      });
      let generatorAccepts = true;
      try {
        readRoster(setting);
      } catch {
        generatorAccepts = false;
      }
      process.env.PLAYER_INVITATIONS = setting;
      expect(currentRevision(name) !== null).toBe(generatorAccepts);
    },
  );
});

describe("generator — the same names as the app", () => {
  it.each([
    "Sam",
    "Bo  Li",
    "",
    " Sam",
    "Sam ",
    "a".repeat(20),
    "a".repeat(21),
    "Sa\u001b[200~m",
    "Sa\tm",
    "Sa\u200dm",
    "Sa\nm",
    "\u3164",
    "Sa\u034fm",
    "Sam\ufe0f",
    "Sa\u{e0100}m",
    "Zoë 🎲",
  ])("agrees with the shared rule about %j", (name) => {
    let taken = false;
    try {
      taken = nameFromEntry([], name) !== null;
    } catch {
      // refused out loud
    }
    expect(taken).toBe(isSupportedName(name));
  });

  it("keeps a pasted escape sequence, so the name is refused rather than altered", () => {
    const { text, end } = readKeys("", "Sa\u001b[200~m\r");

    expect(end).toBe("done");
    expect(text).toBe("Sa\u001b[200~m");
    expect(() => nameFromEntry([], text)).toThrow("not allowed");
  });
});

describe("generator — typed names", () => {
  it("takes a name exactly as typed, and nothing for an empty entry", () => {
    expect(nameFromEntry([], "Bo  Li")).toBe("Bo  Li");
    expect(nameFromEntry([], "")).toBeNull();
  });

  it.each([" Alice", "Alice ", "  ", "Al\tice", "Alice\u200b", "\u3164", "Al\u034fice", "Alice\ufe0f"])(
    "refuses %j rather than tidying it",
    (entry) => {
      expect(() => nameFromEntry([], entry)).toThrow(RosterError);
    },
  );

  it.each(["Alice\r", "Alice\n", "Alice\r\n", "Alice\r\r"])("takes %j as one line ended by Enter", (chunk) => {
    expect(readKeys("", chunk)).toEqual({ text: "Alice", end: "done" });
  });

  it.each(["Alice\rBob", "Alice\nBob\n", "Alice\r\nx", "Alice\r "])("sees that %j runs on past its line", (chunk) => {
    expect(readKeys("", chunk).end).toBe("multiline");
  });

  it("asks again, using no part of a pasted list of names", async () => {
    const input = Object.assign(new EventEmitter(), {
      setEncoding: () => {},
      setRawMode: () => {},
      pause: () => {},
      resume: () => {},
    });
    let shown = "";
    const output = { write: (text: string) => void (shown += text) };
    // Long enough for the prompt to treat the line as complete.
    const type = async (chunk: string) => {
      input.emit("data", chunk);
      await new Promise((resolve) => setTimeout(resolve, 200));
    };

    const asked = askName([], "Name: ", { input, output });
    await type("Alice\rBob\r");
    expect(shown).toContain("more than one line");
    expect(shown).not.toContain("Alice");
    await type("Carol\r");
    await type("y\r");

    await expect(asked).resolves.toBe("Carol");
  });

  it.each(["\u0003", "\u0004", "Alice\r\u0003"])("cancels on %j and restores the terminal", async (chunk) => {
    const raw: boolean[] = [];
    const input = Object.assign(new EventEmitter(), {
      setEncoding: () => {},
      setRawMode: (on: boolean) => void raw.push(on),
      pause: () => {},
      resume: () => {},
    });
    const asked = askName([], "Name: ", { input, output: { write: () => {} } });
    input.emit("data", chunk);

    await expect(asked).rejects.toThrow("Cancelled");
    expect(raw).toEqual([true, false]);
    expect(input.listenerCount("data")).toBe(0);
  });

  it("refuses a paste that arrives in pieces, taking none of it", async () => {
    const input = Object.assign(new EventEmitter(), {
      setEncoding: () => {},
      setRawMode: () => {},
      pause: () => {},
      resume: () => {},
    });
    let shown = "";
    const asked = askName([], "Name: ", { input, output: { write: (text: string) => void (shown += text) } });
    const wait = () => new Promise((resolve) => setTimeout(resolve, 200));

    input.emit("data", "Alice\r");
    input.emit("data", "y\r");
    await wait();
    expect(shown).toContain("more than one line");
    expect(shown).not.toContain("Alice");

    input.emit("data", "\r");
    await wait();
    await expect(asked).resolves.toBeNull();
  });
});

describe("generator — command line", () => {
  // Pipes on every stream, so the command can never become interactive.
  const run = (args: string[], env: Record<string, string>) =>
    spawnSync(process.execPath, [SCRIPT, ...args], {
      env,
      stdio: "pipe",
      encoding: "utf8",
      timeout: 10_000,
    });

  it.each<[string, string[], Record<string, string>, RegExp]>([
    ["arguments", ["made-up-argument"], {}, /takes no arguments/],
    ["CI", [], { CI: "true" }, /does not run in CI/],
    ["pipes instead of a terminal", [], {}, /interactive terminal/],
  ])("refuses %s and prints nothing else", (_label, args, env, reason) => {
    const result = run(args, env);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(reason);
    expect(result.stderr.includes("made-up-argument")).toBe(false);
  });
});
