import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { isSupportedName, PROOF_PURPOSE, SOCKET_CLOSE, type ServerMessage } from '@tabletop/shared';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import * as gamesDb from './db/games.js';
import * as playersDb from './db/players.js';
import * as profilesDb from './db/profiles.js';
import * as outcomesDb from './db/outcomes.js';
import { handleMessage, handleDisconnect, withTimeout } from './ws/message-handler.js';
import {
  beginReconnect, getAuthenticatedUser, setAuthenticatedUser, registerConnection,
  hasPendingLeave, cancelPendingLeave, broadcastToGame,
} from './ws/connection-manager.js';
import { authenticateProfile, type AuthenticatedUser } from './ws/auth.js';
import { InvitationConfigError, verifyInvitation } from './auth/invitations.js';
import {
  bearerToken, hasSessionSecret, issueSession, issueTicket, mayStillAct, readProof, reconnectKey,
} from './auth/session-proof.js';
import { publishGameState } from './ws/state-broadcaster.js';
import { inRoomOrder } from './ws/room-queue.js';
import { TRUST_PROXY_ONE_HOP } from './trust-proxy.js';
import { registerDevRoutes } from './dev/routes.js';

// Retry only reads. Keep buffered commands out of the room until the seat
// is verified. Persistent failure reaches the upgrade handler's retryable close.
async function reconnectRead<T>(current: () => boolean, read: () => Promise<T>): Promise<T | undefined> {
  for (let attempt = 0; current(); attempt++) {
    try {
      return await withTimeout(read(), 'reconnect');
    } catch (err) {
      if (attempt >= 2) throw err;
      await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** attempt));
    }
  }
}

// #252 — pre-launch access gate. Two independent mechanisms, per Caroline's
// requirement: a shared secret alone would still let anyone holding it mint
// or claim any name, so the allow-list is not optional once the secret
// exists. Both read once at boot, not per-request. Unset (dev/test default)
// disables the corresponding gate entirely — see docs/local-dev.md. In
// production, unset is a startup failure rather than a silent open door.
function getAccessKey(): string | null {
  return process.env.API_ACCESS_KEY?.trim() || null;
}

function getProfileAllowlist(): Set<string> | null {
  const raw = process.env.PROFILE_ALLOWLIST;
  if (!raw) return null;
  const names = raw.split(',').map(n => n.trim().toLowerCase()).filter(Boolean);
  return names.length > 0 ? new Set(names) : null;
}

// #259 — weasel's FINAL review of #252 flagged the naive `===` secret
// comparison as timing-leaky (short-circuits on the first differing byte).
// Hashing both sides to a fixed-size SHA-256 digest before comparing means
// timingSafeEqual is always called on two equal-length (32-byte) buffers —
// no length guard is needed at all, so there's nothing left to leak: unlike
// comparing the raw strings, this reveals nothing about the candidate's
// length OR content, only ever "matches" or "doesn't."
function secretsMatch(candidate: string, expected: string): boolean {
  const candidateDigest = createHash('sha256').update(candidate).digest();
  const expectedDigest = createHash('sha256').update(expected).digest();
  return timingSafeEqual(candidateDigest, expectedDigest);
}

// #264 — POST /profiles has no request-cost check, so anyone already
// holding the #252 shared secret can enumerate PROFILE_ALLOWLIST membership
// (200/201 vs 403) at whatever speed the server allows. This route's blast
// radius is "which first names are invited," not game state — a lightweight
// self-contained limiter matches that severity; no new dependency for one
// low-risk route. Fixed-window per key, in-memory. Never pruned: bounded by
// the count of distinct callers this process ever sees, a non-issue at this
// project's scale (an invite-only game for a handful of people), and adding
// a sweep/interval would need its own shutdown handling for one Low-severity
// route.
function createRateLimiter(max: number, windowMs: number): (key: string) => boolean {
  const hits = new Map<string, { count: number; windowStart: number }>();
  return (key: string): boolean => {
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || now - entry.windowStart >= windowMs) {
      hits.set(key, { count: 1, windowStart: now });
      return true;
    }
    entry.count += 1;
    return entry.count <= max;
  };
}

// How long a new socket may take to send its ticket.
const AUTHENTICATE_TIMEOUT_MS = 10_000;

interface Admission {
  user: AuthenticatedUser;
  joinCode?: string;
}

// The first message of a signed-in player's socket. Checks the ticket's role,
// that it belongs to the account the page was loaded for, and its shape.
function readAuthentication(raw: string): Admission | 'mismatch' | null {
  let msg: Record<string, unknown>;
  try {
    msg = (JSON.parse(raw) ?? {}) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (msg.type !== 'authenticate') return null;
  const session = readProof(msg.token, PROOF_PURPOSE.ticket);
  if (!session) return null;
  // Nothing a page queued for one account may run as another.
  if (msg.expectedProfileId !== session.profileId) return 'mismatch';
  const { joinCode } = msg;
  if (joinCode !== undefined && (typeof joinCode !== 'string' || !joinCode || joinCode.length > 12)) return null;
  return { user: { profileId: session.profileId, name: session.name, session }, joinCode };
}

// Seed and E2E tooling opens seats by query parameters. Only outside
// production, and only for a seat in a dev-seeded room (checked on admission).
function readDevSeat(url: string): Admission | null {
  if (process.env.ENABLE_DEV_SEED !== 'true' || process.env.NODE_ENV === 'production') return null;
  const query = new URL(url, 'http://localhost').searchParams;
  const profileId = query.get('profileId');
  const name = query.get('name');
  const joinCode = query.get('joinCode');
  if (!profileId || !name || !joinCode) return null;
  return { user: { profileId, name, devSeat: true }, joinCode };
}

// The seat this connection may resume: the one in the room the page shows, or
// for a page that shows none, the player's current seat.
async function findSeat({ user, joinCode }: Admission) {
  if (!joinCode) return playersDb.getActivePlayerByProfileId(user.profileId);
  const seat = await playersDb.getSeatByProfileAndJoinCode(user.profileId, joinCode);
  if (seat && user.devSeat && await gamesDb.getGameCreatedVia(seat.gameId) !== 'dev_seed') return null;
  return seat;
}

export async function buildApp() {
  const apiAccessKey = getAccessKey();
  const profileAllowlist = getProfileAllowlist();

  if (process.env.NODE_ENV === 'production') {
    if (!apiAccessKey) {
      throw new Error('API_ACCESS_KEY must be set in production — see docs/access-control.md (#252)');
    }
    if (!profileAllowlist) {
      throw new Error('PROFILE_ALLOWLIST must be set in production — see docs/access-control.md (#252)');
    }
  }

  // #82 — wire value/colour must never reach a log line, even by accident:
  // the whole game mechanic is hidden information (#187), and a log is just
  // another place the server can disclose state it isn't supposed to. Pino
  // redact paths match exact depth, not arbitrary nesting, so this covers
  // these field names at the top level and one level of nesting (e.g. a
  // future `log.info({ result: { value } })`) — it is not a blanket
  // guarantee against every possible shape. Authors still need to not log
  // full wire/candidate objects; this is a backstop for the common cases,
  // not a substitute for that discipline.
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? 'info',
      redact: [
        'req.url',
        'value', 'color', 'guessedValue', 'wireValue', 'wireColor',
        'nearWinValue', 'nearWinColor', 'soloCutValue', 'soloCutColor',
        '*.value', '*.color', '*.guessedValue', '*.wireValue', '*.wireColor',
        '*.nearWinValue', '*.nearWinColor', '*.soloCutValue', '*.soloCutColor',
      ],
    },
    // #264/#279 — `trustProxy: true` was wrong: Fastify's `request.ip`
    // getter (lib/request.js) with `true` trusts every entry in
    // X-Forwarded-For and returns the FIRST (leftmost) one, which is
    // exactly the entry a caller supplies themselves, unmodified, if
    // nothing downstream strips it — toucan demonstrated live against the
    // deployed environment that changing the header resets the rate-limit
    // quota completely, so `true` made the limiter trust the one value an
    // attacker fully controls.
    //
    // `trustProxy: 1` trusts exactly one hop: Fastify counts inward from
    // `request.socket.remoteAddress` (always trusted, hop 0) and returns
    // the address at the boundary once N (here 1) additional hops have been
    // walked — i.e. the rightmost X-Forwarded-For entry. The open question
    // this doesn't fully resolve: Render's own docs describe TWO layers in
    // front of the app (Cloudflare's edge, then Render's load balancer —
    // render.com/articles/how-render-handles-ddos-attacks), and if both
    // independently append to XFF, the real client IP would be the
    // SECOND-from-right entry, needing `trustProxy: 2`, not 1. Whether
    // Render's LB actually appends its own hop distinctly from Cloudflare's,
    // or passes Cloudflare's XFF through unmodified, isn't settled by
    // public docs — see the write-up on #278/#264 for the sources checked
    // and why 1 is being shipped now regardless (it fully closes the
    // caller-controlled-leftmost-entry spoof either way; the open question
    // is only whether it resolves to the exact client IP or a shared
    // Cloudflare-edge IP one hop out from it — a precision gap, not a
    // reopened spoof).
    //
    // The option is the one-hop predicate from ./trust-proxy.ts rather than the
    // number 1: Fastify >= 5.12 makes a numeric value fail closed (see there);
    // the predicate keeps the exact pre-5.12 `trustProxy: 1` semantics.
    //
    // Nothing sits between a local dev server and its caller, so this is a
    // no-op locally either way.
    trustProxy: TRUST_PROXY_ONE_HOP,
  });

  const allowedOrigins = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(',')
    : ['http://localhost:3000'];

  // Vercel's dashboard "Visit" button lands on the per-deployment preview URL
  // (hash rotates every deploy), not the stable branch alias in CORS_ORIGINS —
  // that's the natural-but-blocked click path (issue #121). Anchored on the
  // full origin including scheme, not a substring/includes() check, so an
  // attacker-registered lookalike project can't slip through. Confirmed
  // pattern from 4 real deployments (2026-07-22): `tabletop-<hash>-c-azzone416s-projects.vercel.app`
  // — note the prefix is `tabletop-`, not `tabletop-sim-` (project rename artifact).
  const VERCEL_PREVIEW_ORIGIN = /^https:\/\/tabletop-[a-z0-9]+-c-azzone416s-projects\.vercel\.app$/;
  // Same condition as every other /dev/* route gate — structurally impossible
  // to activate in production regardless of misconfiguration elsewhere.
  const allowVercelPreviews = process.env.ENABLE_DEV_SEED === 'true' && process.env.NODE_ENV !== 'production';

  await app.register(cors, {
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
      if (allowVercelPreviews && VERCEL_PREVIEW_ORIGIN.test(origin)) return callback(null, true);
      return callback(new Error('Not allowed by CORS'), false);
    },
  });
  await app.register(websocket, { options: { maxPayload: 4096 } });

  // Shared-secret gate — the first of the two #252 mechanisms. Runs before
  // every route handler except the liveness probes. Accepts the secret as
  // either the `x-api-key` header (plain HTTP fetches) or an `apiKey` query
  // param (the WS upgrade — browsers can't set custom headers on that
  // handshake, so it rides the URL the same way profileId/name already do).
  app.addHook('preHandler', async (request, reply) => {
    if (!apiAccessKey) return;
    if (request.url.startsWith('/health')) return;
    const headerKey = request.headers['x-api-key'];
    const queryKey = (request.query as Record<string, unknown> | undefined)?.apiKey;
    const provided = typeof headerKey === 'string' ? headerKey : typeof queryKey === 'string' ? queryKey : null;
    if (provided === null || !secretsMatch(provided, apiAccessKey)) {
      return reply.status(401).send({ error: 'Unauthorized' });
    }
  });

  app.get('/health', async () => ({ status: 'ok' }));
  app.get('/healthz', async () => ({ status: 'ok' }));

  // #481 — lets a post-deploy check ask "which commit is actually running
  // right now," the one thing no static build check can answer. Render
  // injects RENDER_GIT_COMMIT into every service automatically (no build
  // step or manual wiring needed); null locally/on any host that isn't
  // Render, which is expected and not an error. Deliberately NOT exempted
  // from the #252 preHandler gate above like /health is — this is
  // diagnostic-per-deploy information, not a liveness probe a platform
  // needs to reach unauthenticated.
  app.get('/version', async () => ({ commit: process.env.RENDER_GIT_COMMIT ?? null }));

  // #264 — 20 requests/minute per IP by default, overridable via env for
  // whoever ends up tuning it against real traffic. Checked as its own
  // preHandler, before the route body below ever reads `name` or touches
  // profileAllowlist: whether a request gets 429'd depends only on how many
  // requests this IP has made, never on what name it sent, so the limiter
  // can't become a second oracle layered on top of the one #264 is about.
  const profilesRateLimitMax = Number(process.env.PROFILES_RATE_LIMIT_MAX ?? 20);
  const profilesRateLimitWindowMs = Number(process.env.PROFILES_RATE_LIMIT_WINDOW_MS ?? 60_000);
  const allowProfilesRequest = createRateLimiter(profilesRateLimitMax, profilesRateLimitWindowMs);

  app.post('/profiles', {
    preHandler: async (request, reply) => {
      if (!allowProfilesRequest(request.ip)) {
        return reply.status(429).send({ error: 'Too many requests' });
      }
    },
  }, async (request, reply) => {
    const { name, passphrase } = (request.body ?? {}) as { name?: unknown; passphrase?: unknown };
    // The name is used exactly as given: invitations are never matched loosely.
    if (!isSupportedName(name) || typeof passphrase !== 'string' || !passphrase) {
      return reply.status(400).send({ error: 'name (1-20 chars) and passphrase are required' });
    }
    const unavailable = () => {
      app.log.error('[POST /profiles] sign-in unavailable: check GAME_SESSION_SECRET and PLAYER_INVITATIONS');
      return reply.status(503).send({ error: 'Sign-in is unavailable' });
    };
    // There is no name-only fallback for an unconfigured server.
    if (!hasSessionSecret()) return unavailable();
    try {
      const invitation = await verifyInvitation(name, passphrase, request.ip);
      // One answer for an unknown name and a wrong passphrase.
      if (!invitation) return reply.status(401).send({ error: 'Sign-in failed' });
      // #252 — the allow-list still applies on top of the invitation.
      if (profileAllowlist && !profileAllowlist.has(name.toLowerCase())) {
        return reply.status(403).send({ error: 'This name is not on the invite list' });
      }
      const existing = await profilesDb.getProfileByName(name);
      const profile = existing ?? await profilesDb.createProfile(name);
      const session = issueSession({ profileId: profile.id, name: profile.name, revision: invitation.revision });
      return reply.status(existing ? 200 : 201).send({ profile, session });
    } catch (err) {
      if (err instanceof InvitationConfigError) return unavailable();
      app.log.error({ err }, '[POST /profiles] DB error');
      return reply.status(500).send({ error: 'Internal server error' });
    }
  });

  // Exchanges the session held by the web server for a ticket the browser may
  // hold: it expires in a minute and carries the end of the session with it.
  app.post('/sessions/ticket', async (request, reply) => {
    const session = readProof(bearerToken(request.headers.authorization), PROOF_PURPOSE.session);
    try {
      if (!session || !await authenticateProfile(session.profileId, session.name)) {
        return reply.status(401).send({ error: 'Authentication required' });
      }
      return { ticket: issueTicket(session).token, profileId: session.profileId };
    } catch (err) {
      app.log.error({ err }, '[POST /sessions/ticket] DB error');
      return reply.status(500).send({ error: 'Internal server error' });
    }
  });

  // Reads are open to a ticket holder only, never to a dev fixture seat.
  async function authenticateRequest(request: FastifyRequest) {
    const session = readProof(bearerToken(request.headers.authorization), PROOF_PURPOSE.ticket);
    return session && authenticateProfile(session.profileId, session.name);
  }

  // #194/#222 — the caller must be signed in as the profile named in the URL.
  async function requireOwnProfile(request: FastifyRequest, reply: FastifyReply) {
    const user = await authenticateRequest(request);
    if (!user) {
      return reply.status(401).send({ error: 'Authentication required' });
    }
    if (user.profileId !== (request.params as { id: string }).id) {
      return reply.status(403).send({ error: 'Forbidden' });
    }
  }

  // #194 — own-profile only: a profile's {id, name} composes with #189's
  // un-gated mission-outcomes route into a profile-enumeration + history-leak
  // path once a profileId is known by any means, so this can't stay open.
  app.get<{ Params: { id: string } }>('/profiles/:id', { preHandler: requireOwnProfile }, async (request, reply) => {
    try {
      const profile = await profilesDb.getProfileById(request.params.id);
      if (!profile) {
        return reply.status(404).send({ error: 'Profile not found' });
      }
      return { profile };
    } catch (err) {
      app.log.error({ err }, '[GET /profiles/:id] DB error');
      return reply.status(500).send({ error: 'Internal server error' });
    }
  });

  // #170 — per-profile mission outcomes for the home-screen indicators.
  // Missions absent from the array were never played.
  // #222 — own-profile only, same #194 pattern: this route was the exact
  // history-leak the #194 comment on /profiles/:id above warned would
  // compose with an un-gated mission-outcomes endpoint — it just hadn't
  // been closed yet. IMPORTANT: the client's useMissionOutcomes call must
  // send its ticket, or the mission-unlock picker breaks — see #222.
  app.get<{ Params: { id: string } }>('/profiles/:id/mission-outcomes', { preHandler: requireOwnProfile }, async (request, reply) => {
    try {
      const profile = await profilesDb.getProfileById(request.params.id);
      if (!profile) {
        return reply.status(404).send({ error: 'Profile not found' });
      }
      const outcomes = await outcomesDb.getMissionOutcomesByProfileId(profile.id);
      return { outcomes };
    } catch (err) {
      app.log.error({ err }, '[GET /profiles/:id/mission-outcomes] DB error');
      return reply.status(500).send({ error: 'Internal server error' });
    }
  });

  // #194 — seated-player-in-that-game only: returns mission/detonator state
  // and every seated player's id/name/seatOrder, which was a full identity +
  // live-progress leak to anyone with a join code, no session required.
  app.get<{ Params: { joinCode: string } }>('/games/:joinCode', async (request, reply) => {
    const user = await authenticateRequest(request);
    if (!user) {
      return reply.status(401).send({ error: 'Authentication required' });
    }
    const { joinCode } = request.params;
    try {
      const game = await gamesDb.getGameByJoinCode(joinCode);
      if (!game) {
        return reply.status(404).send({ error: 'Game not found' });
      }
      const seatedProfileIds = await playersDb.getPlayerProfileIdsByGameId(game.id);
      if (!seatedProfileIds.includes(user.profileId)) {
        return reply.status(403).send({ error: 'Forbidden' });
      }
      const players = await playersDb.getPlayersByGameId(game.id);
      return { game, players };
    } catch (err) {
      app.log.error({ err }, '[GET /games/:joinCode] DB error');
      return reply.status(500).send({ error: 'Internal server error' });
    }
  });

  app.get('/ws', { websocket: true }, (socket, request) => {
    // Register handlers synchronously so messages sent immediately on client
    // onopen aren't silently dropped. Messages arriving before auth + reconnect
    // complete are buffered and replayed afterward.
    const pendingMessages: Buffer[] = [];
    let admitting = false;
    let authComplete = false;

    const refuse = () => {
      socket.send(JSON.stringify({ type: 'error', message: 'Authentication required' }));
      socket.close(SOCKET_CLOSE.unauthenticated, 'Unauthenticated');
    };

    const devSeat = readDevSeat(request.url);
    // 4000 is retryable: a slow ticket is not a rejected one.
    const authTimeout = devSeat ? undefined
      : setTimeout(() => socket.close(4000, 'Authentication timed out'), AUTHENTICATE_TIMEOUT_MS);

    socket.on('message', async (raw: Buffer) => {
      if (authComplete) {
        await handleMessage(socket, raw.toString(), app.log);
        return;
      }
      if (admitting) {
        pendingMessages.push(raw);
        return;
      }
      admitting = true;
      clearTimeout(authTimeout);
      const admission = readAuthentication(raw.toString());
      if (!admission) return refuse();
      if (admission === 'mismatch') {
        socket.close(SOCKET_CLOSE.mismatch, 'Signed in as another player');
        return;
      }
      await admit(admission);
    });

    // #431/#446 — a disconnect arms a deferred leave rather than performing
    // one immediately (see handleDisconnect's doc comment): this session's
    // own reconnects (a reload, a seat switch) must not read as leaving.
    // Reconnect and grace expiry take their place in the same room queue.
    socket.on('close', (code: number) => {
      clearTimeout(authTimeout);
      handleDisconnect(socket, code, app.log);
    });

    socket.on('error', (err: Error) => {
      app.log.error(err, 'WebSocket error');
      clearTimeout(authTimeout);
      handleDisconnect(socket, undefined, app.log);
    });

    if (devSeat) {
      admitting = true;
      void admit(devSeat);
    }

    async function admit(admission: Admission) {
      const { user } = admission;
      try {
        if (!await authenticateProfile(user.profileId, user.name)) return refuse();

        if (socket.readyState !== 1) return;
        setAuthenticatedUser(socket, user);
        const attempt = beginReconnect(reconnectKey(user));
        socket.once('close', attempt.finish);
        socket.once('error', attempt.finish);
        const current = () => attempt.current() && socket.readyState === 1
          && getAuthenticatedUser(socket) === user && mayStillAct(user);
        try {
          const player = await reconnectRead(current, () => findSeat(admission));
          // A page showing a room admits only its own seat there.
          if (!player && admission.joinCode && current()) {
            socket.close(SOCKET_CLOSE.mismatch, 'Not seated in this room');
            return;
          }
          if (player && current()) {
            const reconnecting = hasPendingLeave(player.id);
            await inRoomOrder(player.gameId, async () => {
              // A queued leave may have committed while the upgrade was waiting.
              const game = await reconnectRead(current, async () => {
                const fresh = await gamesDb.getGameById(player.gameId);
                if (!fresh) return null;
                const seated = await playersDb.getPlayerById(player.id);
                return seated?.gameId === fresh.id ? fresh : null;
              });
              if (!game || !current()) return;
              const wasPending = cancelPendingLeave(player.id);
              registerConnection(socket, player.id, game.id);
              app.log.info({ gameId: game.id, playerId: player.id }, '[WS /ws] player reconnected');
              if (wasPending || reconnecting) {
                const reconnectedNotice: ServerMessage = { type: 'player_reconnected', playerId: player.id };
                broadcastToGame(game.id, reconnectedNotice);
              }
              await publishGameState(game.id, game);
            });
          }
          if (!current()) {
            if (socket.readyState === 1) {
              if (mayStillAct(user)) socket.close(1000, 'Superseded connection');
              else refuse();
            }
            return;
          }
        } finally {
          socket.off('close', attempt.finish);
          socket.off('error', attempt.finish);
          attempt.finish();
        }

        // The connection lasts as long as the session, not the ticket.
        if (user.session) {
          const expiry = setTimeout(
            () => socket.close(SOCKET_CLOSE.unauthenticated, 'Session ended'),
            user.session.expiresAt - Date.now(),
          );
          socket.once('close', () => clearTimeout(expiry));
        }

        // Auth and reconnect complete — replay buffered messages in order
        for (const buffered of pendingMessages) {
          await handleMessage(socket, buffered.toString(), app.log);
        }
        pendingMessages.length = 0;
        authComplete = true;
      } catch (err) {
        app.log.error({ err }, '[WS /ws] upgrade error');
        socket.close(4000, 'Internal error');
      }
    }
  });

  if (process.env.ENABLE_DEV_SEED === 'true' && process.env.NODE_ENV !== 'production') {
    registerDevRoutes(app);
  }

  return app;
}
