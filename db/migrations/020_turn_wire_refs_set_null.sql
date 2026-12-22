-- #520 — a player could not leave a Wire Game once another player had
-- guessed at one of their wires. Deleting a player cascades to their wires,
-- but turns.target_wire_id (001) and target_wire_id_2 (002) referenced
-- wires(id) with no delete action, so the whole delete was refused.
--
-- SET NULL, not CASCADE: the turn belongs to the player who made it and
-- should outlive the wire. Both columns are already nullable. In play only
-- target_wire_id can point at another player's wire; target_wire_id_2 gets
-- the same rule so the two cannot drift apart.

-- Give up, roll back and fail this boot rather than wait without limit while
-- every query on these tables queues behind the lock. Same limit as 019.
SET LOCAL lock_timeout = '10s';

-- Dropping a foreign key needs this lock on both tables. Taking both up
-- front, turns first as INSERT INTO turns does, avoids upgrading a weaker
-- lock halfway through.
LOCK TABLE turns IN ACCESS EXCLUSIVE MODE;
LOCK TABLE wires IN ACCESS EXCLUSIVE MODE;

-- Postgres cannot change a foreign key's delete action in place.
ALTER TABLE turns DROP CONSTRAINT IF EXISTS turns_target_wire_id_fkey;
ALTER TABLE turns DROP CONSTRAINT IF EXISTS turns_target_wire_id_2_fkey;

-- The old keys should have prevented dangling ids. Clear any that got in
-- while a key was missing or disabled, because re-adding the key would abort
-- on them and a failed migration stops the server from booting.
UPDATE turns SET target_wire_id = NULL
WHERE target_wire_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM wires WHERE wires.id = turns.target_wire_id);
UPDATE turns SET target_wire_id_2 = NULL
WHERE target_wire_id_2 IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM wires WHERE wires.id = turns.target_wire_id_2);

ALTER TABLE turns ADD CONSTRAINT turns_target_wire_id_fkey
  FOREIGN KEY (target_wire_id) REFERENCES wires(id) ON DELETE SET NULL;
ALTER TABLE turns ADD CONSTRAINT turns_target_wire_id_2_fkey
  FOREIGN KEY (target_wire_id_2) REFERENCES wires(id) ON DELETE SET NULL;
