import { Client } from "pg";

// Database-backed tests are opt-in through their own variable, never
// DATABASE_URL, so a plain `npm test` cannot reach a developer's database.
// See docs/local-dev.md.
export function assertDisposableDatabaseUrl(url: string): void {
  // Asks pg for the host and port it would really use: ?host= and ?port=
  // parameters override the ones in the URL. Building a Client does not connect.
  const client = new Client({ connectionString: url });
  if (!["localhost", "127.0.0.1"].includes(client.host)) {
    throw new Error("MIGRATION_TEST_DATABASE_URL must point at a local, disposable Postgres");
  }
  // Without a port, pg falls back to PGPORT or 5432: whatever real database
  // happens to be there.
  const parsed = new URL(url);
  // pg reads the last of repeated parameters.
  const port = parsed.searchParams.getAll("port").at(-1) ?? parsed.port;
  if (!(Number(port) > 0) || Number(port) !== client.port) {
    throw new Error("MIGRATION_TEST_DATABASE_URL must name its port explicitly");
  }
}

export function migrationDatabaseUrl(): string | undefined {
  const url = process.env.MIGRATION_TEST_DATABASE_URL;
  if (url) assertDisposableDatabaseUrl(url);
  return url;
}
