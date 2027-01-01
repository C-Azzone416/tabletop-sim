import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildApp } from './app.js';

const PORT = Number(process.env.PORT) || 3001;

// #140 — deploy-time auto-migrate, baked into the real entrypoint rather
// than an npm `prestart` lifecycle hook, so it runs regardless of whether
// the platform's Start Command is `npm start` or `node dist/index.js`
// directly (can't be verified from the repo — Render's Start Command is
// dashboard-only config). Runs the same idempotent runner used for the
// manual staging fix; a failed migration is a loud, fatal boot error, not a
// silent skip — better to refuse to serve than serve against a stale schema.
// __dirname here is dist/ (this file's tsc output, CommonJS) — ../../../db
// resolves to the repo-root db/ directory regardless of cwd.
function runMigrationsOrExit(): void {
  if (!process.env.DATABASE_URL) return; // buildApp's own DB client surfaces this error
  const migrateScript = join(__dirname, '../../../db/migrate.ts');
  // Node with the tsx loader, not `npx tsx`: npx adds two more processes, about
  // 130 MB and a second of waiting to every cold start. Resolved from this file,
  // so it does not depend on the working directory.
  const tsxLoader = pathToFileURL(require.resolve('tsx')).href;
  const result = spawnSync(process.execPath, ['--import', tsxLoader, migrateScript], { stdio: 'inherit', env: process.env });

  // #212 — result.error (spawn itself failed) and result.signal (killed/OOM)
  // previously collapsed into the same opaque "Migration failed" line as an
  // ordinary SQL failure — none of which have anything to do with each other.
  if (result.error) {
    console.error('[server] Failed to spawn the migration runner:', result.error);
    process.exit(1);
  }
  if (result.signal) {
    console.error(`[server] Migration runner was killed by signal ${result.signal} — refusing to start`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`[server] Migration failed (exit code ${result.status}) — refusing to start`);
    process.exit(1);
  }
}

async function start() {
  runMigrationsOrExit();
  const app = await buildApp();
  await app.listen({ port: PORT, host: '0.0.0.0' });
  console.log(`Server listening on port ${PORT}`);
}

process.on('unhandledRejection', (err) => {
  console.error('[server] Unhandled rejection:', err);
  process.exit(1);
});

start().catch((err) => {
  console.error(err);
  process.exit(1);
});
