-- Ports the security-review hardening that was made on backend/db-migration
-- (35f241f) by editing 002_mission1_updates.sql after 002 had shipped, so it
-- never reached develop or any database. Same three rules, as a forward
-- migration that is safe on tables that already hold games:
--
--   1. join_code has no default: the app must supply a generated code.
--   2. join_code is at least 4 characters.
--   3. Deleting the player whose turn it is clears the turn instead of
--      failing the delete.

-- Give up, roll back and fail this boot rather than wait without limit: every
-- query on these tables queues behind a waiting lock, so one forgotten open
-- transaction would otherwise stall all games. The next boot tries again.
SET LOCAL lock_timeout = '10s';

-- Taken up front so no row can change between the clean-up and the
-- constraint that depends on it. ACCESS EXCLUSIVE on both, because dropping
-- the foreign key needs it on both, and upgrading a weaker lock on players
-- later could deadlock with a query that reads players and then games.
-- Players first, the order those queries and INSERT INTO players use.
LOCK TABLE players IN ACCESS EXCLUSIVE MODE;
LOCK TABLE games IN ACCESS EXCLUSIVE MODE;

-- 1. No default.
ALTER TABLE games ALTER COLUMN join_code DROP DEFAULT;

-- 2. Minimum length. The app has only ever generated 6-character codes, but
-- the old '' default let a hand-written INSERT store a shorter one. Such a
-- row gets a code derived from its own id (unique and unguessable) rather
-- than being deleted. The join form only accepts 6 characters, so the game
-- cannot be joined by typing this code, but it could not be with the short
-- one either. Leaving it in place under a NOT VALID constraint would not
-- be safe: Postgres re-checks a CHECK on every UPDATE of the row, so that
-- game's next status or turn change would fail.
UPDATE games
SET join_code = upper(replace(id::text, '-', ''))
WHERE char_length(join_code) < 4;

ALTER TABLE games DROP CONSTRAINT IF EXISTS games_join_code_length_check;
ALTER TABLE games ADD CONSTRAINT games_join_code_length_check CHECK (char_length(join_code) >= 4);

-- 3. ON DELETE SET NULL. Postgres cannot change a foreign key's delete
-- action in place, so drop and re-add it under the name 002 gave it. The old
-- key should have prevented dangling ids; clear any that got in while it was
-- missing or disabled, because re-adding the key would abort on them and a
-- failed migration stops the server from booting.
ALTER TABLE games DROP CONSTRAINT IF EXISTS games_current_turn_player_id_fkey;

UPDATE games
SET current_turn_player_id = NULL
WHERE current_turn_player_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM players WHERE players.id = games.current_turn_player_id);

ALTER TABLE games ADD CONSTRAINT games_current_turn_player_id_fkey
  FOREIGN KEY (current_turn_player_id) REFERENCES players(id) ON DELETE SET NULL;
