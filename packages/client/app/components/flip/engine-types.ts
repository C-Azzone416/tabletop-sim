/**
 * The table state FlipTable and PendingActionPicker render from. It follows
 * the engine's FlipGameState (seat index for the dealer, card piles rather
 * than counts), and takes every shared field from the wire types in
 * @tabletop/shared so the two cannot drift apart. FlipGameRoot builds it from
 * a FlipTableView.
 */

import type { FlipCardView, FlipPlayerView, FlipResolutionEventView, FlipTableView } from "@tabletop/shared";

export type FlipCardInstance = FlipCardView;

export type FlipPlayerState = Pick<FlipPlayerView, "id" | "name" | "status" | "hand" | "totalScore">;

export interface FlipGameState
  extends Pick<
    FlipTableView,
    "roundNumber" | "phase" | "turnPlayerId" | "flip3Stack" | "lastRoundResult" | "winnerId"
  > {
  players: readonly FlipPlayerState[];
  dealerIndex: number;
  shoe: readonly FlipCardInstance[];
  discard: readonly FlipCardInstance[];
  pendingAction: { kind: "freeze" } | { kind: "flip3" } | null;
  /**
   * Optional — added for #363 after this file was first drafted. The server
   * always provides it; kept optional here so #362's existing fixtures that
   * predate this field still typecheck.
   */
  resolutionLog?: readonly FlipResolutionEventView[];
}
