import { GAME_REGISTRY, getGameById, type GameId } from '@tabletop/shared';
import { startFlipGame, startRound } from '@tabletop/game-flip';
import { FLIP_SCENARIOS, isFlipScenarioName } from './flip-scenarios.js';
import { buildFlipScenarioState } from './flip-scenario-states.js';
import * as flipGamesDb from '../db/flip-games.js';
import * as gamesDb from '../db/games.js';
import * as playersDb from '../db/players.js';
import * as profilesDb from '../db/profiles.js';
import * as tokensDb from '../db/tokens.js';
import * as wiresDb from '../db/wires.js';
import { getMigrationsStatus } from '../db/migrations.js';
import * as engine from '../engine/game-engine.js';
import { broadcastGameState } from '../ws/state-broadcaster.js';
import type { FastifyInstance } from 'fastify';

// Seeding and inspection tooling. Registers unconditionally: buildApp() is
// responsible for only calling this when ENABLE_DEV_SEED is on outside production.
export function registerDevRoutes(app: FastifyInstance) {
  app.post('/dev/advance-turn', async (request, reply) => {
    try {
      const { joinCode } = request.body as { joinCode?: string };
      if (!joinCode) return reply.status(400).send({ error: 'joinCode is required' });

      const game = await gamesDb.getGameByJoinCode(joinCode);
      if (!game) return reply.status(404).send({ error: 'Game not found' });
      if (game.status !== 'active') return reply.status(400).send({ error: 'Game is not active' });

      const updatedGame = await engine.advanceTurn(game.id);
      const players = await playersDb.getPlayersByGameId(game.id);
      await broadcastGameState(game.id, updatedGame);

      const currentPlayer = players.find(p => p.id === updatedGame.currentTurnPlayerId);
      return { currentTurnPlayerId: updatedGame.currentTurnPlayerId, playerName: currentPlayer?.name ?? '' };
    } catch (err) {
      app.log.error({ err }, '[POST /dev/advance-turn] error');
      return reply.status(500).send({ error: 'Failed to advance turn' });
    }
  });

  const parseMissionParam = (body: unknown, defaultMission = 1): number | { error: string } => {
    const rawMission = (body as Record<string, unknown> | null ?? {}).mission;
    if (rawMission === undefined) return defaultMission;
    if (typeof rawMission !== 'number' || !Number.isInteger(rawMission) || rawMission < 1 || rawMission > 8) {
      return { error: 'mission must be an integer between 1 and 8' };
    }
    return rawMission;
  };

  // #256 — explicit colour targeting for the near-win / solo-cut-legal dev
  // seeds. 'yellow' is the only other colour they ever need to target
  // (red is never a solo-cut path); every mission below 3 has no yellow
  // wires, so a caller asking for yellow without naming a mission gets
  // mission 3 (the first one that has any) rather than a confusing error.
  type DevSoloCutColor = 'blue' | 'yellow';
  const parseColorParam = (body: unknown): DevSoloCutColor | undefined | { error: string } => {
    const raw = (body as Record<string, unknown> | null ?? {}).color;
    if (raw === undefined) return undefined;
    if (raw !== 'blue' && raw !== 'yellow') {
      return { error: "color must be 'blue' or 'yellow'" };
    }
    return raw;
  };

  const getOrCreateProfile = async (name: string) => {
    const existing = await profilesDb.getProfileByName(name);
    return existing ?? await profilesDb.createProfile(name);
  };

  // #270 — Dev is always the captain/creator; the rest of DEV_SEED_NAMES
  // fills in join order, so a playerCount of 2 or 3 seeds Dev+Alice or
  // Dev+Alice+Bob rather than all four. Every per-count rule (stand
  // allocation, detonator max) already reads off the actual seated player
  // count in game-engine.ts/wire-dealer.ts — dealWires' wiresPerPlayer
  // lookup and startGame's `players.length - 1` detonator formula were
  // never hardcoded to 4, so seeding fewer players is the entire fix.
  //
  // #370 — 'Erin' is the fifth seat, added for Flip (max 5). Wire Game's
  // own cap is unchanged: the per-count limit is now read off the registry
  // per game type rather than off this array's length, precisely so adding
  // a seat for one game cannot quietly raise another game's maximum.
  const DEV_SEED_NAMES = ['Dev', 'Alice', 'Bob', 'Carol', 'Erin'] as const;

  // #370 — the dev seed's game type. Validated against the registry, which
  // is the same allowlist create_game uses, but via getGameById rather than
  // isAvailableGameId: dev seeding deliberately reaches games that are
  // registered-but-not-yet-available (flip ships `available: false`), which
  // is the whole point of a dev door. Unknown ids are still refused, so a
  // client-supplied value never reaches the game_type column unchecked.
  // This route is already behind the ENABLE_DEV_SEED + non-production gate.
  const parseGameTypeParam = (body: unknown): GameId | { error: string } => {
    const raw = (body as Record<string, unknown> | null ?? {}).gameType;
    if (raw === undefined) return 'wire-game';
    if (typeof raw !== 'string' || getGameById(raw) === undefined) {
      return { error: `gameType must be one of: ${GAME_REGISTRY.map(g => g.id).join(', ')}` };
    }
    return raw as GameId;
  };

  // Bounds come from the registry entry for the game being seeded, not from
  // DEV_SEED_NAMES.length — wire-game caps at 4 and flip at 5, and a shared
  // constant would be wrong for one of them. `players` is accepted as an
  // alias because #370 names the field that way; `playerCount` stays the
  // canonical name since the existing /dev client already sends it.
  const parsePlayerCountParam = (body: unknown, gameType: GameId): number | { error: string } => {
    const fields = (body as Record<string, unknown> | null ?? {});
    const raw = fields.playerCount ?? fields.players;
    const entry = getGameById(gameType)!;
    const max = Math.min(entry.maxPlayers, DEV_SEED_NAMES.length);
    if (raw === undefined) return Math.min(entry.maxPlayers, 4, DEV_SEED_NAMES.length);
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < entry.minPlayers || raw > max) {
      return { error: `playerCount must be an integer between ${entry.minPlayers} and ${max} for ${gameType}` };
    }
    return raw;
  };

  const seedDevGame = async (mission: number, options: { completeSetup: boolean; playerCount?: number }) => {
    const names = DEV_SEED_NAMES.slice(0, options.playerCount ?? DEV_SEED_NAMES.length);

    const devProfile = await getOrCreateProfile(names[0]);
    // #437 — a dev-seeded room keeps its historical capacity (the
    // registry's own ceiling): dev seeding isn't simulating a host's
    // choice, and options.playerCount already bounds how many are seated.
    const { game, player } = await engine.createGame(
      names[0], 'wire-game', getGameById('wire-game')!.maxPlayers, devProfile.id, 'dev_seed',
    );

    const seatedPlayers = [player];
    const profilesByName = new Map([[names[0], devProfile]]);
    for (const name of names.slice(1)) {
      const profile = await getOrCreateProfile(name);
      profilesByName.set(name, profile);
      const { player: joined } = await engine.joinGame(game.joinCode, name, profile.id);
      seatedPlayers.push(joined);
    }

    // startGame now requires every player to have readied up in the lobby;
    // dev seeding skips the real ready flow, so ready everyone up here.
    for (const p of seatedPlayers) {
      await engine.executePlayerReady(game.id, p.id);
    }

    await engine.startGame(game.id, player.id, mission);
    if (options.completeSetup) {
      await engine.completeSetup(game.id);
      // Auto-generate info tokens for each player's wires so dev games start with full knowledge
      const gamePlayers = await playersDb.getPlayersByGameId(game.id);
      for (const p of gamePlayers) {
        const wires = await wiresDb.getWiresByPlayerId(p.id);
        for (const wire of wires) {
          if (wire.value !== null) {
            await tokensDb.createInfoToken(game.id, wire.id, wire.value, true);
          }
        }
      }
    }
    return {
      joinCode: game.joinCode,
      profileId: devProfile.id,
      playerName: names[0],
      mission,
      // Real profileIds for every dev-seeded player, so a dev-mode client can connect via
      // the standard WS auth (profileId + name) as any seat, not just the creator. Bounded
      // strictly to the names this seed call itself creates/reuses/joins.
      players: names.map(name => ({ name, profileId: profilesByName.get(name)!.id })),
    };
  };

  /**
   * #400 — a genuinely dealt opening round, via the engine's own public
   * path rather than a hand-built state.
   *
   * `startFlipGame` picks the first dealer at random and leaves the game
   * awaiting a round; `startRound` deals one face-up card to each player
   * from the dealer's left and hands the turn to the first of them. Going
   * through these two rather than constructing the state means the dev seed
   * cannot drift from what a real game produces — including the opening
   * deal resolving any action card it happens to turn up.
   */
  const dealOpeningRound = (seats: { id: string; name: string }[]) => {
    // Retried because the opening deal legitimately PAUSES when it turns up
    // a Freeze or Flip 3: the flipper owes a target choice before the
    // remaining seats are dealt in. If that lands on the very first card,
    // the seeded table has no cards on it at all — which is the exact
    // symptom #400 is about, just arriving a different way. Live seeding hit
    // it roughly one time in ten.
    //
    // A dev seed exists to produce a good starting table, and the eight
    // named scenarios cover the interrupted cases deliberately, so retrying
    // for a cleanly dealt round is the right trade here. Bounded, and the
    // last attempt is used regardless so this can never spin.
    const deal = () => {
      const fresh = startFlipGame({ players: seats });
      return startRound(fresh, seats[fresh.dealerIndex]!.id);
    };

    let attempt = deal();
    for (let i = 0; i < 10 && !isFullyDealt(attempt); i += 1) {
      attempt = deal();
    }
    return attempt;
  };

  const isFullyDealt = (state: ReturnType<typeof startRound>): boolean =>
    state.dealQueue === null &&
    state.pendingAction === null &&
    state.phase === 'round-in-progress';

  // #370 — a Flip table Caroline can drive immediately: seats filled, a
  // round already dealt and in progress, and (optionally) the shoe stacked
  // for one of the eight scenarios.
  //
  // The state itself is built by the ENGINE, never assembled here: it
  // validates deck conservation and rejects impossible hands, and keeping
  // that knowledge in the engine is what stops the server layer growing
  // rules of its own.
  const seedDevFlipGame = async (playerCount: number, scenario: unknown) => {
    const names = DEV_SEED_NAMES.slice(0, playerCount);

    const devProfile = await getOrCreateProfile(names[0]);
    // #437 — same as the wire-game seed above: the registry's own ceiling,
    // not a host's choice this path doesn't simulate.
    const { game, player } = await engine.createGame(
      names[0], 'flip', getGameById('flip')!.maxPlayers, devProfile.id, 'dev_seed',
    );

    const seats = [{ id: player.id, name: names[0] }];
    const profilesByName = new Map([[names[0], devProfile]]);
    for (const name of names.slice(1)) {
      const profile = await getOrCreateProfile(name);
      profilesByName.set(name, profile);
      const { player: joined } = await engine.joinGame(game.joinCode, name, profile.id);
      seats.push({ id: joined.id, name });
    }

    // #400 — a plain seed goes through the REAL opening path: startFlipGame
    // then startRound, so every player is dealt their face-up card and play
    // begins to the dealer's left, exactly as a live game does.
    //
    // This previously called buildFlipGameState directly, whose default is
    // `round-in-progress` with the deal already complete — which, with no
    // hands supplied, produced a live round where nobody had cards. That is
    // a state normal play cannot reach, and clicking seed without choosing a
    // scenario is the most obvious action on /dev, so it read as the game
    // being broken.
    //
    // The eight scenarios keep using buildFlipScenarioState: each supplies
    // its own exact hands and shoe by design, and must not be re-dealt.
    const state = isFlipScenarioName(scenario)
      ? buildFlipScenarioState(scenario, seats)
      : dealOpeningRound(seats);

    await flipGamesDb.saveFlipGameState(game.id, state);
    // The room is 'active' rather than 'setup': Flip's seed lands mid-round
    // with the deal already done, so there is something to drive at once.
    await gamesDb.updateGameStatus(game.id, 'active');

    return {
      joinCode: game.joinCode,
      profileId: devProfile.id,
      playerName: names[0],
      gameType: 'flip' as const,
      scenario: isFlipScenarioName(scenario) ? scenario : null,
      turnPlayerId: state.turnPlayerId,
      // #416 — who is dealing, reported rather than inferable.
      //
      // A plain seed used to build state directly, which left the dealer at
      // seat 0, and callers relied on that. #400 routed the plain seed
      // through the real path (startFlipGame -> startRound), and
      // startFlipGame picks the first dealer AT RANDOM — correctly, since
      // that is what a real game does. That silently broke the assumption
      // and made an E2E 50% flaky.
      //
      // Reporting the dealer is the right fix: the seed should not fake
      // determinism the real game doesn't have, and a caller that needs to
      // know who deals should be told rather than guess.
      dealerId: state.players[state.dealerIndex]?.id ?? null,
      dealerName: state.players[state.dealerIndex]?.name ?? null,
      // Real profileIds for every seat, so a dev client can connect as any
      // player through the standard WS auth — the seat switcher depends on
      // this shape (#370 reuses it rather than rebuilding it).
      players: names.map(name => ({ name, profileId: profilesByName.get(name)!.id })),
    };
  };

  // Lands the seeded game at the START of the real opening flow (lobby
  // readied + started, captain's turn, no tokens placed) — drivable
  // seat-by-seat through the seat switcher, same as a real game would be.
  // Use POST /dev/reveal-all-tokens to fast-forward an existing seeded
  // game to the old all-tokens/active state on demand.
  app.post('/dev/seed', async (request, reply) => {
    try {
      // #370 — the endpoint generalises rather than forks: gameType is
      // parsed first because it sets the valid player-count range, and an
      // absent gameType still means wire-game, so every existing caller
      // sending only { mission } is unaffected.
      const gameType = parseGameTypeParam(request.body);
      if (typeof gameType === 'object') return reply.status(400).send(gameType);
      const playerCount = parsePlayerCountParam(request.body, gameType);
      if (typeof playerCount === 'object') return reply.status(400).send(playerCount);

      if (gameType === 'flip') {
        const scenario = (request.body as Record<string, unknown> | null ?? {}).scenario;
        if (scenario !== undefined && !isFlipScenarioName(scenario)) {
          return reply.status(400).send({
            error: `scenario must be one of: ${FLIP_SCENARIOS.map(s => s.name).join(', ')}`,
          });
        }
        return await seedDevFlipGame(playerCount, scenario);
      }

      const mission = parseMissionParam(request.body);
      if (typeof mission === 'object') return reply.status(400).send(mission);

      const result = await seedDevGame(mission, { completeSetup: false, playerCount });
      return result;
    } catch (err) {
      app.log.error({ err }, '[POST /dev/seed] error');
      return reply.status(500).send({ error: 'Seed failed' });
    }
  });

  // #370 — lets the /dev UI render and validate the stacked-deck buttons
  // before the engine constructor exists. Catalogue only; no game state.
  app.get('/dev/flip-scenarios', async () => ({ scenarios: FLIP_SCENARIOS }));

  // #256 — colour-scoped (yellow, #190 Phase B) vs value-scoped (every
  // other non-red colour) hidden-wire selection, shared by positionNearWin
  // and positionSoloCutLegal below. Previously both grouped by
  // (color, value) and picked the alphabetically-first non-red key, which
  // is always a blue group since every mission includes blue — no caller
  // could ever reach the yellow path this way. Selection is explicit now:
  // pass 'yellow' to target it; leave targetColor unset for the
  // longstanding blue-preferred default every existing caller relies on.
  const selectHiddenScope = (
    wires: Awaited<ReturnType<typeof wiresDb.getWiresByGameId>>,
    targetColor?: DevSoloCutColor,
  ): { color: string; value: string; wires: typeof wires } | null => {
    if (targetColor === 'yellow') {
      // Colour-scoped: any hidden yellow wires, any values — solo-cut
      // legality for yellow is "holds every remaining hidden yellow wire
      // in the game," not a per-value match. Works whether yellow's count
      // is today's placeholder of 1 or #216's eventual higher count.
      const yellowWires = wires.filter(w => w.status === 'hidden' && w.color === 'yellow');
      return yellowWires.length > 0 ? { color: 'yellow', value: 'YELLOW', wires: yellowWires } : null;
    }

    // Only 'blue' reaches here — 'yellow' is handled above (colour-scoped)
    // and 'red' is never a solo-cut/near-win path, and those are the only
    // three wire colours (WireColor in packages/shared/src/types.ts), so
    // there's no other colour left to prefer between.
    const hiddenByValue = new Map<string, typeof wires>();
    for (const w of wires) {
      if (w.status !== 'hidden' || w.color !== 'blue') continue;
      const group = hiddenByValue.get(w.value!) ?? [];
      group.push(w);
      hiddenByValue.set(w.value!, group);
    }
    if (hiddenByValue.size === 0) return null;

    // Explicit, not an artifact of key ordering: numeric value ascending,
    // never a string/alphabetical sort (which is what let a decimal like
    // "4.1" jump ahead of "5" under the old code).
    const [pickedValue, group] = [...hiddenByValue.entries()]
      .sort(([a], [b]) => Number(a) - Number(b))[0];
    return { color: 'blue', value: pickedValue, wires: group };
  };

  // Positions a freshly-seeded active game one correct solo cut from
  // victory: finds a hidden-wire pair in scope (value-matched for blue and
  // every other non-red/non-yellow colour; any two hidden yellows for the
  // colour-scoped #190 Phase B path), reassigns them to the Dev player,
  // cuts every other hidden wire, and hands Dev the turn. Lets E2E/manual
  // testing exercise the win flow (checklist item 7) via a single real
  // solo_cut instead of an unverified multi-identity turn-ordered solver.
  const positionNearWin = async (gameId: string, devPlayerId: string, targetColor?: DevSoloCutColor): Promise<{ value: string; color: string }> => {
    const wires = await wiresDb.getWiresByGameId(gameId);
    const scope = selectHiddenScope(wires, targetColor);
    if (!scope || (targetColor !== 'yellow' && scope.wires.length < 2)) {
      throw new Error(
        targetColor === 'yellow'
          ? 'No hidden yellow wire available to seed a near-win for this mission'
          : 'No matching non-red wire pair available to seed a near-win for this mission'
      );
    }
    // Yellow's "pair" can be a single wire (matches today's placeholder
    // count of 1, still correct once #216 raises it) — every other colour
    // keeps #165's original >= 2 requirement (already enforced above), so
    // the cut-two-at-once demo is unchanged.
    const pair = scope.wires.slice(0, 2);
    const pairIds = new Set(pair.map(w => w.id));

    const devWires = await wiresDb.getWiresByPlayerId(devPlayerId);
    let nextRackPosition = Math.max(0, ...devWires.map(w => w.rackPosition)) + 1;
    for (const w of pair) {
      await wiresDb.updateWirePlayer(w.id, devPlayerId, nextRackPosition);
      nextRackPosition += 1;
    }

    for (const w of wires) {
      if (pairIds.has(w.id)) continue;
      if (w.status === 'hidden') {
        await wiresDb.updateWireStatus(w.id, 'cut');
      }
    }

    await gamesDb.updateCurrentTurn(gameId, devPlayerId);

    return targetColor === 'yellow' ? { value: 'YELLOW', color: 'yellow' } : { value: pair[0].value!, color: pair[0].color! };
  };

  app.post('/dev/seed-near-win', async (request, reply) => {
    try {
      const colorResult = parseColorParam(request.body);
      if (typeof colorResult === 'object') return reply.status(400).send(colorResult);
      const color = colorResult;
      const mission = parseMissionParam(request.body, color === 'yellow' ? 3 : 1);
      if (typeof mission === 'object') return reply.status(400).send(mission);
      const playerCount = parsePlayerCountParam(request.body, 'wire-game');
      if (typeof playerCount === 'object') return reply.status(400).send(playerCount);

      const result = await seedDevGame(mission, { completeSetup: true, playerCount });
      const game = await gamesDb.getGameByJoinCode(result.joinCode);
      if (!game) throw new Error('Seeded game not found');
      const players = await playersDb.getPlayersByGameId(game.id);
      const devPlayer = players.find(p => p.name === 'Dev');
      if (!devPlayer) throw new Error('Dev player not found in seeded game');

      const nearWin = await positionNearWin(game.id, devPlayer.id, color);

      return { ...result, nearWinValue: nearWin.value, nearWinColor: nearWin.color };
    } catch (err) {
      app.log.error({ err }, '[POST /dev/seed-near-win] error');
      return reply.status(500).send({ error: 'Seed failed' });
    }
  });

  // #165 — mission 1 splits each value's 4 copies across 4 players, so a
  // random /dev/seed deal gives one player all 4 copies of a value (the
  // only way a solo cut is legal per #150) with <1% probability. Forces it
  // deterministically: picks a fully-hidden scope (#256 — value group for
  // blue/other colours, every hidden yellow wire for the colour-scoped
  // #190 Phase B path) and reassigns every wire in it to Dev, mirroring
  // positionNearWin's wire-reassignment trick but for solo-cut legality
  // rather than an immediate win.
  const positionSoloCutLegal = async (gameId: string, devPlayerId: string, targetColor?: DevSoloCutColor): Promise<{ value: string; color: string }> => {
    const wires = await wiresDb.getWiresByGameId(gameId);
    const scope = selectHiddenScope(wires, targetColor);
    if (!scope) {
      throw new Error(
        targetColor === 'yellow'
          ? 'No hidden yellow wire available to seed a legal solo cut for this mission'
          : 'No non-red wire group available to seed a legal solo cut for this mission'
      );
    }

    const devWires = await wiresDb.getWiresByPlayerId(devPlayerId);
    let nextRackPosition = Math.max(0, ...devWires.map(w => w.rackPosition)) + 1;
    for (const wire of scope.wires) {
      if (wire.playerId === devPlayerId) continue;
      await wiresDb.updateWirePlayer(wire.id, devPlayerId, nextRackPosition);
      nextRackPosition += 1;
    }

    return { value: scope.value, color: scope.color };
  };

  app.post('/dev/seed-solo-cut-legal', async (request, reply) => {
    try {
      const colorResult = parseColorParam(request.body);
      if (typeof colorResult === 'object') return reply.status(400).send(colorResult);
      const color = colorResult;
      const mission = parseMissionParam(request.body, color === 'yellow' ? 3 : 1);
      if (typeof mission === 'object') return reply.status(400).send(mission);
      const playerCount = parsePlayerCountParam(request.body, 'wire-game');
      if (typeof playerCount === 'object') return reply.status(400).send(playerCount);

      const result = await seedDevGame(mission, { completeSetup: true, playerCount });
      const game = await gamesDb.getGameByJoinCode(result.joinCode);
      if (!game) throw new Error('Seeded game not found');
      const players = await playersDb.getPlayersByGameId(game.id);
      const devPlayer = players.find(p => p.name === 'Dev');
      if (!devPlayer) throw new Error('Dev player not found in seeded game');

      const legal = await positionSoloCutLegal(game.id, devPlayer.id, color);

      return { ...result, soloCutValue: legal.value, soloCutColor: legal.color };
    } catch (err) {
      app.log.error({ err }, '[POST /dev/seed-solo-cut-legal] error');
      return reply.status(500).send({ error: 'Seed failed' });
    }
  });

  app.post('/dev/cleanup', async (request, reply) => {
    try {
      const { joinCode } = request.body as { joinCode?: string };
      if (!joinCode) return reply.status(400).send({ error: 'joinCode is required' });

      const game = await gamesDb.getGameByJoinCode(joinCode);
      if (!game) return reply.status(404).send({ error: 'Game not found' });

      await gamesDb.deleteGame(game.id);
      return { deleted: true, joinCode };
    } catch (err) {
      app.log.error({ err }, '[POST /dev/cleanup] error');
      return reply.status(500).send({ error: 'Cleanup failed' });
    }
  });

  // Fast-forwards an existing dev-seeded game to full-knowledge omniscience
  // on demand: completes any remaining opening-token placement (via the
  // same dev-only completeSetup helper /dev/seed used to run inline) and
  // backfills an info token for every wire that doesn't already have one
  // (skips wires a real action already tokened/revealed, so it's safe to
  // call mid-game too, not just right after seeding).
  app.post('/dev/reveal-all-tokens', async (request, reply) => {
    try {
      const { joinCode } = request.body as { joinCode?: string };
      if (!joinCode) return reply.status(400).send({ error: 'joinCode is required' });

      const game = await gamesDb.getGameByJoinCode(joinCode);
      if (!game) return reply.status(404).send({ error: 'Game not found' });
      if (game.status !== 'setup' && game.status !== 'active') {
        return reply.status(400).send({ error: `Cannot reveal tokens for a game in '${game.status}' status` });
      }

      let updatedGame = game;
      if (game.status === 'setup') {
        updatedGame = await engine.completeSetup(game.id);
      }

      const [wires, existingTokens] = await Promise.all([
        wiresDb.getWiresByGameId(game.id),
        tokensDb.getInfoTokensByGameId(game.id),
      ]);
      const wiresWithTokens = new Set(existingTokens.map(t => t.wireId));

      let created = 0;
      for (const wire of wires) {
        if (wire.value === null || wiresWithTokens.has(wire.id)) continue;
        await tokensDb.createInfoToken(game.id, wire.id, wire.value, true);
        created += 1;
      }

      await broadcastGameState(game.id, updatedGame);

      return { joinCode, tokensCreated: created, game: updatedGame };
    } catch (err) {
      app.log.error({ err }, '[POST /dev/reveal-all-tokens] error');
      return reply.status(500).send({ error: 'Reveal failed' });
    }
  });

  // #172 — the reveal-all undo: removes only dev-created info tokens
  // (dev_created = TRUE), leaving gameplay-placed tokens untouched. Does
  // NOT revert setup completion — if reveal-all completed setup, that
  // transition is one-way and the game stays active.
  app.post('/dev/hide-dev-tokens', async (request, reply) => {
    try {
      const { joinCode } = request.body as { joinCode?: string };
      if (!joinCode) return reply.status(400).send({ error: 'joinCode is required' });

      const game = await gamesDb.getGameByJoinCode(joinCode);
      if (!game) return reply.status(404).send({ error: 'Game not found' });
      if (game.status !== 'setup' && game.status !== 'active') {
        return reply.status(400).send({ error: `Cannot hide tokens for a game in '${game.status}' status` });
      }

      const tokensRemoved = await tokensDb.deleteDevInfoTokensByGameId(game.id);

      await broadcastGameState(game.id, game);

      return { joinCode, tokensRemoved, game };
    } catch (err) {
      app.log.error({ err }, '[POST /dev/hide-dev-tokens] error');
      return reply.status(500).send({ error: 'Hide failed' });
    }
  });

  // Schema-currency check (#141) — reports whether every migration
  // db/migrate.ts knows about has actually been applied to the DB this
  // server instance is talking to. Wired into the post-deploy staging
  // smoke check so drift (like #140's 6-week-stale staging incident) is
  // caught within one scheduled run instead of waiting for a human to
  // hit a missing column live. Dev-gated like every other /dev/* route —
  // prod is exempt per the #122 pattern (this never runs there).
  app.get('/dev/migrations-status', async (_request, reply) => {
    try {
      const status = await getMigrationsStatus();
      return status;
    } catch (err) {
      app.log.error({ err }, '[GET /dev/migrations-status] error');
      return reply.status(500).send({ error: 'Migrations status check failed' });
    }
  });
}
