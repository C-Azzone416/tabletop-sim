#!/usr/bin/env node
/**
 * Owner tool for the PLAYER_INVITATIONS server setting.
 *
 *   node scripts/player-invitations.mjs
 *
 * Interactive terminal only. It takes no arguments, reads and writes no files,
 * and keeps nothing: you paste the current setting in and copy the new one out.
 *
 * The format rules here must match packages/server/src/auth/invitations.ts.
 * Passphrases are hashed exactly as given, with no normalisation.
 *
 * Importing this module runs nothing interactive.
 */
import { randomBytes, scrypt } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const MAX_SETTING_BYTES = 64 * 1024;
const MAX_NAME_LENGTH = 20;
const MIN_PASSPHRASE_LENGTH = 20;
const MAX_PASSPHRASE_LENGTH = 200;
const SCRYPT_OPTIONS = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const HASH_BYTES = 32;
const SALT_BYTES = 16;
const VERSION_BYTES = 16;
// A paste can arrive in pieces; a line is complete once input has gone quiet.
const PASTE_SETTLE_MS = 100;

// 32 symbols (5 bits each), without the easily confused l, o, 0 and 1.
const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
const PASSPHRASE_SYMBOLS = 24; // 120 bits
const GROUP_SIZE = 4;

/** Messages are fixed text: they never quote a name, passphrase or setting. */
export class RosterError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RosterError';
  }
}

function lookalikeKey(name) {
  return name
    .normalize('NFKC')
    .replace(/\p{Default_Ignorable_Code_Point}/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .toUpperCase()
    .toLowerCase();
}

function isValidName(name) {
  return (
    typeof name === 'string' &&
    name.length >= 1 &&
    name.length <= MAX_NAME_LENGTH &&
    name === name.trim() &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(name) &&
    lookalikeKey(name) !== ''
  );
}

function assertNames(names) {
  const seen = new Map();
  names.forEach((name, index) => {
    if (!isValidName(name)) {
      throw new RosterError(
        `Name ${index + 1} is not allowed. Use 1-${MAX_NAME_LENGTH} characters, ` +
          'with no leading or trailing spaces and no invisible characters.',
      );
    }
    const key = lookalikeKey(name);
    if (seen.has(key)) {
      throw new RosterError(
        `Names ${seen.get(key) + 1} and ${index + 1} are the same or differ only by capitals, ` +
          'spacing or look-alike characters. Names are never changed for you, so keep only one.',
      );
    }
    seen.set(key, index);
  });
}

function isEncodedBytes(value, bytes) {
  if (typeof value !== 'string') return false;
  const decoded = Buffer.from(value, 'base64url');
  return decoded.length === bytes && decoded.toString('base64url') === value;
}

function hasExactKeys(value, keys) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => actual.includes(key));
}

function serialize(players) {
  const setting = JSON.stringify({ v: 1, players });
  if (Buffer.byteLength(setting, 'utf8') > MAX_SETTING_BYTES) {
    throw new RosterError('The roster would be too large for the server to accept.');
  }
  return setting;
}

/** Validates an existing setting and returns its entries. */
export function readRoster(setting) {
  const invalid = () => new RosterError('That is not a valid PLAYER_INVITATIONS value.');
  if (typeof setting !== 'string' || Buffer.byteLength(setting, 'utf8') > MAX_SETTING_BYTES) throw invalid();

  let parsed;
  try {
    parsed = JSON.parse(setting);
  } catch {
    // The parser's message can quote the input, so it is not passed on.
    throw invalid();
  }
  if (!hasExactKeys(parsed, ['v', 'players']) || parsed.v !== 1 || !Array.isArray(parsed.players)) throw invalid();

  const salts = new Set();
  for (const player of parsed.players) {
    if (
      !hasExactKeys(player, ['name', 'version', 'salt', 'hash']) ||
      !isEncodedBytes(player.version, VERSION_BYTES) ||
      !isEncodedBytes(player.salt, SALT_BYTES) ||
      !isEncodedBytes(player.hash, HASH_BYTES) ||
      salts.has(player.salt)
    ) {
      throw invalid();
    }
    salts.add(player.salt);
  }
  assertNames(parsed.players.map((player) => player.name));
  return parsed.players;
}

function hashPassphrase(passphrase, salt) {
  return new Promise((resolve, reject) => {
    scrypt(passphrase, salt, HASH_BYTES, SCRYPT_OPTIONS, (error, derived) => {
      if (error) reject(error);
      else resolve(derived);
    });
  });
}

async function createEntry(name, passphrase) {
  const salt = randomBytes(SALT_BYTES);
  const hash = await hashPassphrase(passphrase, salt);
  return {
    name,
    version: randomBytes(VERSION_BYTES).toString('base64url'),
    salt: salt.toString('base64url'),
    hash: hash.toString('base64url'),
  };
}

export function generatePassphrase() {
  // 256 is a multiple of 32, so masking a random byte is unbiased.
  const symbols = Array.from(randomBytes(PASSPHRASE_SYMBOLS), (byte) => ALPHABET[byte & 31]).join('');
  return symbols.match(new RegExp(`.{${GROUP_SIZE}}`, 'g')).join('-');
}

/**
 * Builds a first-time setting from names and passphrases the caller supplies.
 * Intended for made-up credentials in isolated tests; the interactive tool
 * always generates its own passphrases.
 *
 * @param {{ name: string, passphrase: string }[]} entries
 * @returns {Promise<string>}
 */
export async function buildRoster(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new RosterError('Give at least one name and passphrase.');
  }
  assertNames(entries.map((entry) => entry?.name));

  const passphrases = new Set();
  entries.forEach(({ passphrase }, index) => {
    if (
      typeof passphrase !== 'string' ||
      passphrase.length < MIN_PASSPHRASE_LENGTH ||
      passphrase.length > MAX_PASSPHRASE_LENGTH ||
      passphrase !== passphrase.trim() ||
      /[\p{Cc}\p{Cs}]/u.test(passphrase) ||
      passphrases.has(passphrase)
    ) {
      throw new RosterError(
        `Passphrase ${index + 1} must be unique, ${MIN_PASSPHRASE_LENGTH}-${MAX_PASSPHRASE_LENGTH} ` +
          'characters, with no leading or trailing spaces.',
      );
    }
    passphrases.add(passphrase);
  });

  // Check the final size before spending any hashing work.
  const placeholder = (bytes) => Buffer.alloc(bytes).toString('base64url');
  serialize(
    entries.map(({ name }) => ({
      name,
      version: placeholder(VERSION_BYTES),
      salt: placeholder(SALT_BYTES),
      hash: placeholder(HASH_BYTES),
    })),
  );

  const players = [];
  for (const { name, passphrase } of entries) players.push(await createEntry(name, passphrase));
  return serialize(players);
}

function indexOfName(players, name) {
  const index = players.findIndex((player) => player.name === name);
  if (index === -1) throw new RosterError('That name is not on the roster.');
  return index;
}

export async function addPlayer(setting, name) {
  const players = readRoster(setting);
  assertNames([...players.map((player) => player.name), name]);
  const passphrase = generatePassphrase();
  return { setting: serialize([...players, await createEntry(name, passphrase)]), passphrase };
}

export async function rotatePlayer(setting, name) {
  const players = readRoster(setting);
  const index = indexOfName(players, name);
  const passphrase = generatePassphrase();
  const updated = [...players];
  updated[index] = await createEntry(name, passphrase);
  return { setting: serialize(updated), passphrase };
}

export function removePlayer(setting, name) {
  const players = readRoster(setting);
  const index = indexOfName(players, name);
  return serialize(players.filter((_, i) => i !== index));
}

/**
 * A name as typed at the prompt, used exactly: nothing is trimmed. Null when
 * nothing was typed; throws for a name the roster cannot take.
 */
export function nameFromEntry(taken, entry) {
  if (entry === '') return null;
  assertNames([...taken, entry]);
  return entry;
}

/**
 * Adds typed or pasted characters to what has been entered. Other control
 * characters, escape sequences included, are kept, so a name containing one is
 * refused out loud instead of being silently changed.
 */
export function readKeys(entered, chunk) {
  // Cancel wins wherever it appears, even after a line end in the same chunk.
  if (chunk.includes('\x03') || chunk.includes('\x04')) return { text: entered, end: 'cancel' };
  let text = entered;
  let read = 0;
  for (const char of chunk) {
    read += char.length;
    if (char === '\r' || char === '\n') {
      // Enter ends the line. Anything else after it was pasted along with it.
      return { text, end: /[^\r\n]/.test(chunk.slice(read)) ? 'multiline' : 'done' };
    }
    if (char === '\x7f' || char === '\b') text = Array.from(text).slice(0, -1).join('');
    else text += char;
    if (text.length > MAX_SETTING_BYTES) return { text, end: 'long' };
  }
  return { text, end: null };
}

// ---------------------------------------------------------------------------
// Interactive command. The prompts are exported only so that tests can drive
// them with stand-in streams.

/**
 * Reads one line without echoing it. A paste that runs on past the line is
 * never taken in part: with oneLine it gives null, otherwise it is refused.
 */
function readHidden(prompt, { input: stdin = process.stdin, output: stdout = process.stdout, oneLine = false } = {}) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let ended = null;
    let settle;
    const finish = (error, value) => {
      clearTimeout(settle);
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\n');
      if (error) reject(error);
      else resolve(value);
    };
    const complete = () => {
      if (ended === 'done') return finish(null, buffer);
      if (oneLine) return finish(null, null);
      return finish(new RosterError('That was more than one line. Nothing changed.'));
    };
    const onData = (chunk) => {
      const read = readKeys(buffer, chunk);
      if (read.end === 'cancel') return finish(new RosterError('Cancelled. Nothing changed.'));
      if (ended) {
        // The rest of a paste: swallow it, and remember that there was more.
        if (/[^\r\n]/.test(chunk)) ended = 'multiline';
      } else {
        buffer = read.text;
        if (read.end === 'long') return finish(new RosterError('Input is too long.'));
        ended = read.end;
      }
      if (!ended) return;
      clearTimeout(settle);
      settle = setTimeout(complete, PASTE_SETTLE_MS);
    };
    stdin.setEncoding('utf8');
    // Echo goes off before the prompt appears, so nothing typed early shows.
    stdin.setRawMode(true);
    stdout.write(prompt);
    stdin.on('data', onData);
    stdin.resume();
  });
}

const say = (text = '') => process.stdout.write(`${text}\n`);

async function confirm(question, streams) {
  return (await readHidden(`${question} [y/N] `, streams)).trim().toLowerCase() === 'y';
}

async function choosePlayer(players) {
  players.forEach((player, index) => say(`  ${index + 1}) ${player.name}`));
  const choice = (await readHidden('Player number: ')).trim();
  const player = players[Number(choice) - 1];
  if (!/^\d+$/.test(choice) || !player) throw new RosterError('No player has that number. Nothing changed.');
  return player.name;
}

/** Asks for one name, showing it only once it has passed validation. */
export async function askName(taken, prompt, streams = {}) {
  const tell = (text) => (streams.output ?? process.stdout).write(`${text}\n`);
  for (;;) {
    const entry = await readHidden(prompt, { ...streams, oneLine: true });
    if (entry === null) {
      tell('That was more than one line, so none of it was used. Enter one name at a time.');
      continue;
    }
    let name;
    try {
      name = nameFromEntry(taken, entry);
    } catch (error) {
      tell(error.message);
      continue;
    }
    if (name === null) return null;
    if (await confirm(`Use the name "${name}"?`, streams)) return name;
  }
}

async function handOver(setting, issued) {
  if (issued.length > 0) {
    say('\nPassphrases (shown once). Give each player only their own, typed exactly as shown:');
    for (const { name, passphrase } of issued) say(`  ${name}: ${passphrase}`);
  }
  say('\nNew value for the PLAYER_INVITATIONS setting (one line):\n');
  say(setting);
  say('\nNothing takes effect until you save that value on the server and the server restarts with it.');
  // Cleared however the wait ends, cancelling included.
  try {
    await readHidden('Press Enter once you have copied everything. The screen will then be cleared. ', {
      oneLine: true,
    });
  } catch {
    // Cancelling here changes nothing: the value has already been shown.
  } finally {
    process.stdout.write('\x1b[3J\x1b[2J\x1b[H');
  }
}

async function runInteractive() {
  say('Player invitations. Typing is hidden. Nothing is saved to disk.');
  say('  1) Create a new roster');
  say('  2) Add a player');
  say('  3) Give a player a new passphrase');
  say('  4) Remove a player');
  const action = (await readHidden('Choose 1-4: ')).trim();

  if (action === '1') {
    say('Creating a new roster replaces every existing passphrase.');
    say('Enter each name exactly as the player uses it. Leave it empty to finish.');
    const entries = [];
    for (;;) {
      const name = await askName(
        entries.map((entry) => entry.name),
        `Name ${entries.length + 1}: `,
      );
      if (name === null) break;
      entries.push({ name, passphrase: generatePassphrase() });
    }
    if (entries.length === 0) return say('No names given. Nothing changed.');
    return handOver(await buildRoster(entries), entries);
  }

  if (!['2', '3', '4'].includes(action)) return say('Nothing changed.');

  const current = (await readHidden('Paste the current PLAYER_INVITATIONS value, then press Enter: ')).trim();
  const players = readRoster(current);

  if (action === '2') {
    const name = await askName(
      players.map((player) => player.name),
      'New player name: ',
    );
    if (name === null) return say('Nothing changed.');
    const { setting, passphrase } = await addPlayer(current, name);
    return handOver(setting, [{ name, passphrase }]);
  }

  if (players.length === 0) return say('The roster is empty. Nothing changed.');
  const name = await choosePlayer(players);

  if (action === '3') {
    if (!(await confirm(`Replace the passphrase for "${name}"?`))) return say('Nothing changed.');
    const { setting, passphrase } = await rotatePlayer(current, name);
    return handOver(setting, [{ name, passphrase }]);
  }

  if (!(await confirm(`Remove "${name}"?`))) return say('Nothing changed.');
  return handOver(removePlayer(current, name), []);
}

async function main() {
  const refuse = (reason) => {
    process.stderr.write(`${reason}\n`);
    process.exitCode = 1;
  };
  if (process.argv.length > 2) return refuse('This tool takes no arguments.');
  if (process.env.CI || process.env.GITHUB_ACTIONS) return refuse('This tool does not run in CI.');
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return refuse('Run this tool directly in an interactive terminal, without pipes or redirects.');
  }
  try {
    await runInteractive();
  } catch (error) {
    refuse(error instanceof RosterError ? error.message : 'Something went wrong. Nothing was saved.');
  }
}

function isEntryPoint() {
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntryPoint()) await main();
