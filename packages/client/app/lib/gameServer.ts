// Server-side only: where the web server may send a passphrase or a session.

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The game server's base URL, or null if credentials must not travel there.
 * HTTPS is required, except to this same machine when not hosted. Callers must
 * also refuse redirects.
 */
export function gameServerUrl(): string | null {
  // Set by Vercel itself on every deployment.
  const hosted = Boolean(process.env.VERCEL);
  const raw = process.env.NEXT_PUBLIC_SERVER_URL;
  if (!raw) return hosted ? null : "http://localhost:3001";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;
  const secure =
    url.protocol === "https:" ||
    (url.protocol === "http:" && !hosted && LOOPBACK.has(url.hostname));
  return secure ? raw.replace(/\/+$/, "") : null;
}
