// #382 — the Flip table as it goes over the wire.
//
// These live in @tabletop/shared, not in @tabletop/game-flip, and that is
// forced by the dependency graph rather than chosen: game-flip depends on
// shared (for shuffleCards), and the client depends only on shared. Putting
// them here is the only arrangement that lets both the server and the client
// name the same type without a cycle.
//
// It is also the right boundary independently: this is a transport DTO, not
// engine state. The server maps the engine's FlipGameState onto it, which
// means the engine can change its internals without breaking the wire format —
// and, more importantly, lets the mapping DROP things clients must not see.
// A compile-time compatibility check in the server keeps the two from drifting
// silently (packages/server/test/flip-view-compat.test.ts).

export type FlipNumberValue = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12;
export type FlipModifierValue = '+2' | '+4' | '+6' | '+8' | '+10' | 'x2';
export type FlipActionKind = 'freeze' | 'flip3' | 'second-chance';

export type FlipCardView =
  | { readonly kind: 'number'; readonly value: FlipNumberValue; readonly id: string }
  | { readonly kind: 'modifier'; readonly modifier: FlipModifierValue; readonly id: string }
  | { readonly kind: 'action'; readonly action: FlipActionKind; readonly id: string };

// #434 — 'left' added alongside the engine's own FlipPlayerStatus: a
// departed non-host seat is real wire-visible state now (the client still
// needs to render/gray it out), not something the server-side dispatch work
// can leave off this DTO. The client-side handling of it is #434's deferred
// half, held pending #454 same as #432 — this is just the type carrying the
// value across, not new UI.
export type FlipPlayerStatusView = 'active' | 'frozen' | 'busted' | 'left';

export type FlipPhaseView =
  | 'awaiting-round-start'
  | 'round-in-progress'
  | 'round-over'
  | 'game-over';

export type FlipCardEffectView =
  | 'number-added'
  | 'number-busted'
  | 'number-saved'
  | 'number-flip7'
  | 'modifier-added'
  | 'second-chance-gained'
  | 'second-chance-discarded'
  | 'freeze-drawn'
  | 'flip3-drawn';

/** One step of what the most recent action did, for narrating a Flip 3 (#363). */
export interface FlipResolutionEventView {
  readonly targetId: string;
  readonly card: FlipCardView;
  readonly effect: FlipCardEffectView;
  readonly context: 'deal' | 'hit' | 'flip3';
}

/**
 * #396 — how one round's score was arrived at.
 *
 * These are not decoration: #365 requires a Flip 7's +15 and a `x2` to show as
 * distinct terms rather than folded into a total, and neither is recoverable
 * from the total alone — 30 is both (15 numbers ×2) and (15 numbers + 15
 * bonus). Computed by the engine at scoring time and carried through, never
 * re-derived client-side, so the explanation can never disagree with the
 * score actually awarded.
 */
export interface FlipScoreBreakdownView {
  readonly numbersSum: number;
  readonly plusSum: number;
  readonly hasX2: boolean;
  /** 15 or 0. Added after the multiplier and never doubled (#358). */
  readonly flip7Bonus: number;
  /** The score of record — identical to the row's `score`. */
  readonly total: number;
  /** True ⇒ every field above is 0: a bust scores nothing it held. */
  readonly busted: boolean;
}

/** One completed round for one player. */
export interface FlipRoundScoreView {
  readonly roundNumber: number;
  readonly score: number;
  readonly busted: boolean;
  readonly flip7: boolean;
  /** Null only for rounds scored before migration 017 stored a breakdown. */
  readonly breakdown: FlipScoreBreakdownView | null;
}

export interface FlipPlayerView {
  readonly id: string;
  readonly name: string;
  readonly status: FlipPlayerStatusView;
  /**
   * #396 — completed rounds for this player, ascending. Empty before the
   * first round scores. `totalScore` stays the cumulative figure of record;
   * this is the history behind it, and summing these equals that.
   */
  readonly rounds: readonly FlipRoundScoreView[];
  /**
   * Face up to everyone. Flip has no hidden state (#358) — design contract C1
   * does not apply — so unlike the wire game there is no per-player redaction
   * and every seat receives every hand in full.
   */
  readonly hand: readonly FlipCardView[];
  /** Cumulative across rounds, not this round's score. */
  readonly totalScore: number;
  /** Unique number-card values held: 0 counts, modifiers never do (#358). */
  readonly uniqueNumberCount: number;
}

/**
 * A Freeze or Flip 3 that has been drawn and is waiting on its target choice.
 *
 * `eligibleTargetIds` is resolved server-side from the engine's own eligibility
 * rule (active seats only; a lone eligible flipper must take it themselves) so
 * the targeting UI (#363) renders a list rather than re-implementing the rule.
 */
export interface FlipPendingActionView {
  readonly kind: 'freeze' | 'flip3';
  readonly flipperId: string;
  readonly eligibleTargetIds: readonly string[];
}

export interface FlipThreeLevelView {
  readonly targetId: string;
  readonly remaining: number;
}

export interface FlipRoundResultView {
  readonly roundNumber: number;
  readonly scores: Readonly<Record<string, number>>;
  readonly flip7PlayerId: string | null;
}

export interface FlipTableView {
  /** Echo this ID on decisions so a retry cannot act on a later turn. */
  readonly decisionId?: string;
  readonly phase: FlipPhaseView;
  readonly roundNumber: number;
  /** Resolved from the engine's dealerIndex so the client never does seat math. */
  readonly dealerId: string;
  readonly turnPlayerId: string | null;
  readonly players: readonly FlipPlayerView[];
  /**
   * How many cards are left to draw — NOT the cards themselves. The undrawn
   * shoe is the one genuinely hidden thing in this game; sending it would hand
   * every client the whole future of the round.
   */
  readonly shoeRemaining: number;
  /**
   * A count, not the pile. #358 rules the discard is not browsable — "memory
   * stays a skill" — so the pile is persisted for the reshuffle but never
   * broadcast.
   */
  readonly discardCount: number;
  readonly pendingAction: FlipPendingActionView | null;
  readonly flip3Stack: readonly FlipThreeLevelView[];
  readonly lastRoundResult: FlipRoundResultView | null;
  readonly winnerId: string | null;
  /** What the most recent action did, in order. Reset per action, not a history. */
  readonly resolutionLog: readonly FlipResolutionEventView[];
  /**
   * #394 (Contract C4) — epoch ms this turn or pending-action expires, or
   * `null` while nothing is timed (no live turn, or the round isn't in
   * progress). Server-authoritative and recomputed fresh on every
   * broadcast rather than persisted, so it can't drift out of sync with
   * whatever timer the server is actually holding — see
   * `broadcastFlipGameState` in `packages/server/src/ws/state-broadcaster.ts`.
   * The server guarantees the expiry action fires even with no client
   * watching; this field only lets a connected client show the same
   * countdown, per FlipTable's existing (previously unwired) `turnDeadline`
   * prop.
   */
  readonly turnDeadline: number | null;
}
