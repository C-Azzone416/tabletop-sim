/**
 * Times the server work behind what a player waits for, and counts database
 * round trips (which do not depend on how busy the computer is).
 *
 *   npx tsx scripts/lean/bench-server.ts <repo-root> <postgres-url> [latency-ms] [runs]
 *
 * <repo-root> is the checkout to measure, so the same script measures the
 * starting commit and the new one. The URL must be a local, disposable
 * Postgres that is NOT on port 5432; everything happens in a new schema that is
 * dropped at the end. latency-ms is added to every query, because in
 * production the database is a network hop away.
 */
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [rootArg, urlArg, latencyArg = '5', runsArg = '15'] = process.argv.slice(2);
if (!rootArg || !urlArg) throw new Error('usage: bench-server.ts <repo-root> <postgres-url> [latency-ms] [runs]');
const root = resolve(rootArg);
const latencyMs = Number(latencyArg);
const runs = Number(runsArg);

const url = new URL(urlArg);
if (!['localhost', '127.0.0.1'].includes(url.hostname) || !url.port || url.port === '5432') {
  throw new Error('needs a local disposable Postgres with an explicit port other than 5432');
}

const load = async (path: string) => {
  const mod = await import(pathToFileURL(join(root, path)).href);
  return mod.default && Object.keys(mod).length <= 2 ? mod.default : mod;
};

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

async function main() {
  const pg = createRequire(join(root, 'packages/server/package.json'))('pg');
  const schema = `bench_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: urlArg });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.query(`SET search_path TO ${schema}`);

  try {
    // Before any import: the app reads its database URL as it loads.
    url.searchParams.set('options', `-c search_path=${schema}`);
    process.env.DATABASE_URL = url.toString();
    process.env.ENABLE_DEV_SEED = 'true'; // every mission unlocked

    const { runMigrations } = await load('db/migration-runner.ts');
    const { EXPECTED_MIGRATIONS } = await load('packages/server/src/db/migrations.ts');
    await runMigrations(
      { query: (text: string, params?: unknown[]) => admin.query(text, params) },
      join(root, 'db/migrations'), EXPECTED_MIGRATIONS, { log: () => {} },
    );

    // Delay and count every query the app sends. The pool calls back, a leased
    // client returns a promise; both go through Client.query.
    let queries = 0;
    const original = pg.Client.prototype.query;
    pg.Client.prototype.query = function (...args: unknown[]) {
      if (this === admin) return original.apply(this, args);
      queries += 1;
      if (typeof args.at(-1) === 'function') {
        setTimeout(() => original.apply(this, args), latencyMs);
        return undefined;
      }
      return new Promise((done) => setTimeout(done, latencyMs)).then(() => original.apply(this, args));
    };

    const engine = await load('packages/server/src/engine/game-engine.ts');
    const connections = await load('packages/server/src/ws/connection-manager.ts');
    const { broadcastGameState, clearRoomTimers } = await load('packages/server/src/ws/state-broadcaster.ts');
    const { executeFlipAction } = await load('packages/server/src/ws/flip-actions.ts');

    const samples: Record<string, { ms: number[]; queries: number[] }> = {};
    const measure = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
      const before = queries;
      const start = performance.now();
      const result = await work();
      const entry = (samples[name] ??= { ms: [], queries: [] });
      entry.ms.push(performance.now() - start);
      entry.queries.push(queries - before);
      return result;
    };

    const room = async (gameType: string) => {
      const { game, player } = await engine.createGame('Host', gameType, 4);
      const seats = [player];
      for (const name of ['B', 'C', 'D']) seats.push((await engine.joinGame(game.joinCode, name)).player);
      for (const seat of seats) {
        await engine.executePlayerReady(game.id, seat.id);
        connections.registerConnection({ readyState: 1, send: () => {}, close: () => {} }, seat.id, game.id);
      }
      return { id: game.id as string, hostId: player.id as string };
    };

    for (let run = 0; run <= runs; run++) {
      const wire = await room('wire-game');
      const { game } = await measure('start mission 8 (4 players)', () => engine.startGame(wire.id, wire.hostId, 8));
      await measure('send the board to the room', () => broadcastGameState(wire.id, game));

      const flip = await room('flip');
      const started = await engine.startFlipRoom(flip.id, flip.hostId);
      const state = (await admin.query('SELECT state FROM flip_games WHERE game_id = $1', [flip.id])).rows[0].state;
      await measure('start a Flip round', () =>
        executeFlipAction(flip.id, state.players[state.dealerIndex].id, { kind: 'start-round' }));
      await measure('send the Flip table to the room', () => broadcastGameState(flip.id, started.game));
      clearRoomTimers?.(flip.id);
      if (run === 0) for (const key of Object.keys(samples)) delete samples[key]; // warm-up
    }

    console.log(`${root}\nlatency ${latencyMs} ms, ${runs} runs, medians`);
    console.table(Object.fromEntries(Object.entries(samples).map(([name, { ms, queries: q }]) =>
      [name, { ms: Number(median(ms).toFixed(1)), 'database round trips': median(q) }])));
  } finally {
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
}

// The app's pool and turn timers keep the process alive, so leave explicitly.
main().then(() => process.exit(0), (err) => {
  console.error(err);
  process.exit(1);
});
