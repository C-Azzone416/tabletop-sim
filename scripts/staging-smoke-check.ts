/**
 * Post-deploy smoke check for the dev-tooling gate on staging (issue #122).
 *
 * PR #98's fail-closed gate (ENABLE_DEV_SEED === 'true' && NODE_ENV !== 'production')
 * silently disabled all /dev/* routes on staging for ~26 hours because Render
 * defaults Node services to NODE_ENV=production — nothing caught it until a
 * human noticed. This check hits the real staging deployment and fails loudly
 * (non-zero exit, named observed values) if either of the two invariants a
 * working manual staging-testing session depends on has drifted:
 *
 *   1. Dev routes are actually registered (today's NODE_ENV incident).
 *   2. CORS still allows the staging client's origin (the #121 class of drift —
 *      the allowlist silently falling out of sync with the real deployed URL).
 *
 * Before those, it loads the client itself: `/` and `/dev` must each return
 * 200 with the expected page content. Sending the client URL only as an Origin
 * header let a deleted deployment pass. The scripts and stylesheets each page
 * references are fetched too, so HTML over a broken or missing bundle fails.
 * Nothing is executed: a bundle that downloads but crashes in the browser
 * still passes.
 *
 * Same probe covers both: POST /dev/seed with the client's origin as the Origin
 * header, then check the response status (not 404) and the
 * access-control-allow-origin response header (present, matching). Cleans up
 * the seeded game via /dev/cleanup so the smoke check doesn't leak games into
 * staging.
 *
 * Reachability (the initial /health call) retries with backoff before
 * failing — Render's dev-tier services commonly cold-start/spin down on
 * inactivity, and this runs on a schedule against a service that may
 * legitimately be asleep. Without a retry, a cold start is indistinguishable
 * from a real outage, which undermines trust in the check as a deploy gate
 * (zippy-weasel, PR #125 review). Once the server has answered /health once,
 * it's warm — the /dev/seed route/CORS checks after that stay fail-fast.
 *
 * #262 — same secret-gate interaction as prod-smoke-check.ts: #252's
 * shared-secret preHandler hook now sits in front of every /dev/* route
 * including on staging, so once API_ACCESS_KEY is configured there, an
 * unauthenticated probe gets 401 before this check can observe whether the
 * #98/#121 invariants it exists for are actually holding — and that 401
 * would previously be misread as "dev routes are not registered," the
 * opposite failure mode from what #122 was about. The apiAccessKey param
 * lets this check authenticate; a 401 is now its own distinct failure,
 * separate from the real "routes not registered" (404) case.
 *
 * Usage: npx tsx scripts/staging-smoke-check.ts <serverUrl> <clientUrl> [apiAccessKey]
 */
import { setTimeout as sleep } from 'timers/promises';

const [serverUrl, clientUrl, apiAccessKey] = process.argv.slice(2);

function fail(message: string): never {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

if (!serverUrl || !clientUrl) {
  console.error('Usage: npx tsx scripts/staging-smoke-check.ts <serverUrl> <clientUrl> [apiAccessKey]');
  fail(`missing ${[!serverUrl && 'server URL', !clientUrl && 'client URL'].filter(Boolean).join(' and ')}.`);
}

let stagingOrigin = '';
try {
  stagingOrigin = new URL(clientUrl).origin;
} catch {
  fail(`client URL is not a valid URL: ${clientUrl}`);
}

if (!apiAccessKey) {
  console.log(
    'WARN: no apiAccessKey provided — a 401 from #252\'s access gate will be indistinguishable from a ' +
    'genuine "dev routes not registered" failure this check exists to catch. See #262.'
  );
}

const apiKeyHeaders: Record<string, string> = apiAccessKey ? { 'x-api-key': apiAccessKey } : {};

// Render's free/starter-tier cold start can take up to ~50s. 6 attempts with
// this backoff schedule covers that with margin (total wait ~63s) without
// dragging out a genuine-outage failure indefinitely.
const HEALTH_RETRY_DELAYS_MS = [2_000, 5_000, 8_000, 12_000, 16_000, 20_000];

async function waitForHealthy(): Promise<void> {
  for (let attempt = 0; attempt <= HEALTH_RETRY_DELAYS_MS.length; attempt++) {
    try {
      const healthRes = await fetch(`${serverUrl}/health`);
      if (healthRes.ok) {
        console.log(`OK: ${serverUrl}/health -> ${healthRes.status}${attempt > 0 ? ` (after ${attempt} retr${attempt === 1 ? 'y' : 'ies'})` : ''}`);
        return;
      }
      console.log(`  attempt ${attempt + 1}: ${serverUrl}/health -> ${healthRes.status}, retrying...`);
    } catch (err) {
      console.log(`  attempt ${attempt + 1}: ${serverUrl}/health unreachable (${err instanceof Error ? err.message : err}), retrying...`);
    }
    if (attempt < HEALTH_RETRY_DELAYS_MS.length) {
      await sleep(HEALTH_RETRY_DELAYS_MS[attempt]);
    }
  }
  fail(
    `${serverUrl}/health did not respond OK after ${HEALTH_RETRY_DELAYS_MS.length + 1} attempts ` +
    `(~${Math.round(HEALTH_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0) / 1000)}s of retries) — server is not reachable/healthy.`
  );
}

// Each page with text only it renders. /dev is a 404 unless dev tools are
// enabled, so it also catches the check being pointed at a production build.
const CLIENT_PAGES = [
  { path: '/', marker: '<title>Tabletop Simulator</title>' },
  { path: '/dev', marker: 'Dev Test Panel' },
];

function attribute(tag: string, name: string): string | undefined {
  const match = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
  return (match?.[1] ?? match?.[2])?.replaceAll('&amp;', '&');
}

// The same-origin scripts and stylesheets a page references.
function referencedAssets(html: string, pageUrl: string): { scripts: string[]; stylesheets: string[] } {
  const scripts: string[] = [];
  const stylesheets: string[] = [];
  for (const [tag, name] of html.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<(script|link)\b[^>]*>/gi)) {
    const isScript = name.toLowerCase() === 'script';
    if (!isScript && attribute(tag, 'rel')?.toLowerCase() !== 'stylesheet') continue;
    const reference = attribute(tag, isScript ? 'src' : 'href');
    if (!reference) continue;
    const asset = new URL(reference, pageUrl);
    if (asset.origin === stagingOrigin) (isScript ? scripts : stylesheets).push(asset.href);
  }
  return { scripts, stylesheets };
}

// Redirects are not followed: a sign-in wall answering 200 is not the site.
function load(url: string, label = url): Promise<Response> {
  return fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(30_000) }).catch((err) =>
    fail(`${label} did not load: ${err instanceof Error ? err.message : err}`)
  );
}

async function checkAsset(url: string): Promise<void> {
  const res = await load(url, `asset ${url}`);
  if (res.status !== 200) {
    fail(`asset ${url} -> ${res.status}, expected 200.`);
  }
  const body = await res.text();
  if (!body.trim()) {
    fail(`asset ${url} -> 200 but is empty.`);
  }
  if (res.headers.get('content-type')?.includes('text/html') || body.trimStart().startsWith('<')) {
    fail(`asset ${url} -> 200 but returned HTML instead of the asset.`);
  }
}

async function checkClientLoads(): Promise<void> {
  const checked = new Set<string>();
  for (const { path, marker } of CLIENT_PAGES) {
    const url = `${stagingOrigin}${path}`;
    const res = await load(url);
    if (res.status !== 200) {
      const vercelError = res.headers.get('x-vercel-error');
      fail(`${url} -> ${res.status}${vercelError ? ` (${vercelError})` : ''}, expected 200.`);
    }
    const html = await res.text();
    if (!html.includes(marker)) {
      fail(`${url} -> 200 but the page does not contain "${marker}".`);
    }
    console.log(`OK: ${url} -> 200, page contains "${marker}"`);

    const { scripts, stylesheets } = referencedAssets(html, url);
    if (scripts.length === 0 || stylesheets.length === 0) {
      fail(
        `${url} references ${scripts.length} script(s) and ${stylesheets.length} stylesheet(s) ` +
        'on its own origin, expected at least one of each.'
      );
    }
    const unchecked = [...new Set([...scripts, ...stylesheets])].filter((asset) => !checked.has(asset));
    for (const asset of unchecked) {
      await checkAsset(asset);
      checked.add(asset);
    }
    console.log(`OK: ${url} assets load (${unchecked.length} fetched, others already checked)`);
  }
}

function postDev(path: string, body: object, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${serverUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...apiKeyHeaders, ...headers },
    body: JSON.stringify(body),
  });
}

async function run(): Promise<void> {
  await checkClientLoads();
  await waitForHealthy();

  const seedRes = await postDev('/dev/seed', {}, { Origin: stagingOrigin });

  if (seedRes.status === 401) {
    fail(
      apiAccessKey
        ? `POST ${serverUrl}/dev/seed returned 401 even with this check's API key.\n` +
          `  Check that this check's apiAccessKey secret matches staging's configured API_ACCESS_KEY.`
        : `POST ${serverUrl}/dev/seed returned 401 (#252's access gate rejected the unauthenticated probe).\n` +
          `  This check has no apiAccessKey configured, so it cannot get past that gate to verify dev routes ` +
          `are registered and CORS is correct. This is NOT the same failure as "routes not registered" — see #262.`
    );
  }

  if (seedRes.status === 404) {
    fail(
      `POST ${serverUrl}/dev/seed returned 404 — dev routes are not registered.\n` +
      `  Check ENABLE_DEV_SEED and NODE_ENV on this deployment (fail-closed gate: ` +
      `both ENABLE_DEV_SEED === 'true' and NODE_ENV !== 'production' are required).`
    );
  }

  const allowOrigin = seedRes.headers.get('access-control-allow-origin');
  if (allowOrigin !== stagingOrigin) {
    fail(
      `POST ${serverUrl}/dev/seed did not return a matching CORS header for Origin: ${stagingOrigin}.\n` +
      `  Observed access-control-allow-origin: ${allowOrigin ?? '(none)'}\n` +
      `  Check CORS_ORIGINS on this deployment allows the real staging client URL.`
    );
  }

  if (!seedRes.ok) {
    fail(`POST ${serverUrl}/dev/seed returned ${seedRes.status} — dev routes registered and CORS ok, but seeding itself failed.`);
  }

  const seeded = await seedRes.json() as { joinCode: string };
  console.log(`OK: POST ${serverUrl}/dev/seed -> ${seedRes.status}, access-control-allow-origin matches, seeded ${seeded.joinCode}`);

  const cleanupRes = await postDev('/dev/cleanup', { joinCode: seeded.joinCode });
  if (!cleanupRes.ok) {
    console.warn(`WARN: cleanup of seeded game ${seeded.joinCode} failed (${cleanupRes.status}) — not a smoke-check failure, but staging may accumulate a stray game.`);
  } else {
    console.log(`OK: cleaned up seeded game ${seeded.joinCode}`);
  }

  await checkMigrationsCurrent();

  console.log('\nSmoke check passed: client pages and their assets load, dev routes registered, CORS allows the client origin, schema is current.');
}

// #141 — assert the DB this deployment is actually talking to has every
// migration db/migrate.ts knows about applied. Would have caught the
// 008/009 drift behind #140 immediately instead of waiting for a human to
// hit a missing column on a live session.
async function checkMigrationsCurrent(): Promise<void> {
  const res = await fetch(`${serverUrl}/dev/migrations-status`, {
    headers: { Origin: stagingOrigin, ...apiKeyHeaders },
  });
  if (res.status === 401) {
    fail(
      `GET ${serverUrl}/dev/migrations-status returned 401 — #252's access gate rejected this check.\n` +
      `  ${apiAccessKey ? "Check that this check's apiAccessKey secret matches staging's configured API_ACCESS_KEY." : 'This check has no apiAccessKey configured.'}`
    );
  }
  if (!res.ok) {
    fail(`GET ${serverUrl}/dev/migrations-status returned ${res.status} — could not verify schema currency.`);
  }
  const status = await res.json() as { missing: string[]; current: boolean };
  if (!status.current) {
    fail(
      `staging schema is stale — missing migration(s): ${status.missing.join(', ')}\n` +
      `  Run db/migrate.ts against this deployment's DATABASE_URL.`
    );
  }
  console.log('OK: schema is current, no missing migrations.');
}

run().catch((err) => {
  console.error('FAIL: smoke check errored unexpectedly:', err instanceof Error ? err.message : err);
  process.exit(1);
});
