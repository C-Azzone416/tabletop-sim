import { getToken } from "next-auth/jwt";
import { gameServerUrl } from "../../lib/gameServer";
import { apiHeaders } from "../../lib/serverApi";

// Gives the signed-in browser a short-lived ticket for the game server. The
// session behind it stays in the encrypted, HTTP-only cookie.
export async function POST(request: Request): Promise<Response> {
  const reply = (status: number, body: object) =>
    Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

  const token = await getToken({
    req: request,
    secret: process.env.AUTH_SECRET,
    // Auth.js prefixes the cookie name on HTTPS.
    secureCookie: (request.headers.get("cookie") ?? "").includes("__Secure-authjs.session-token"),
  });
  const session = token?.gameSession;
  if (typeof session !== "string" || Date.now() >= Number(token?.gameSessionExpiresAt ?? 0)) {
    return reply(401, { error: "Sign in again" });
  }

  const server = gameServerUrl();
  if (!server) return reply(503, { error: "Game server is unavailable" });
  try {
    const res = await fetch(`${server}/sessions/ticket`, {
      method: "POST",
      headers: apiHeaders({ Authorization: `Bearer ${session}` }),
      redirect: "error",
      cache: "no-store",
    });
    if (res.status === 401) return reply(401, { error: "Sign in again" });
    if (!res.ok) return reply(502, { error: "Game server is unavailable" });
    const { ticket, profileId } = await res.json();
    return reply(200, { ticket, profileId });
  } catch {
    return reply(502, { error: "Game server is unavailable" });
  }
}
