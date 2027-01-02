-- #554 — which of a player's stands a wire sits on. Two players have two
-- stands each, and so does the captain with three players; each stand is
-- sorted on its own. rack_position keeps counting across all of a player's
-- stands, so it stays unique per player.
--
-- Wires dealt before this stay on stand 1: one sorted row, as they were dealt.
ALTER TABLE wires ADD COLUMN IF NOT EXISTS stand INTEGER NOT NULL DEFAULT 1;
