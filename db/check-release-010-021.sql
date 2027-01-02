-- Release 010-021, read-only. Use the migration runner's schema search path.
-- A missing or unreadable _migrations table is a stop condition.
-- Compare full names including the baseline and surface unexpected entries.
WITH expected(name) AS (
  VALUES
    ('001_initial_schema.sql'),
    ('002_mission1_updates.sql'),
    ('003_player_profiles.sql'),
    ('004_multi_color_mission.sql'),
    ('005_player_ready.sql'),
    ('006_setup_done.sql'),
    ('007_wire_interrogation.sql'),
    ('008_duo_cut_pending.sql'),
    ('009_dual_cut.sql'),
    ('010_info_token_dev_created.sql'),
    ('011_mission_outcomes.sql'),
    ('012_game_created_via.sql'),
    ('013_wire_candidates.sql'),
    ('014_game_type.sql'),
    ('015_spades_games.sql'),
    ('016_flip_games.sql'),
    ('017_flip_round_breakdown.sql'),
    ('018_game_max_players.sql'),
    ('019_harden_join_code_and_turn_fk.sql'),
    ('020_turn_wire_refs_set_null.sql'),
    ('021_wire_stand.sql')
)
SELECT coalesce(e.name, m.name) AS migration,
       CASE WHEN e.name IS NULL THEN 'unexpected'
            WHEN m.name IS NULL THEN 'missing'
            ELSE 'applied' END AS ledger_status,
       m.applied_at
FROM expected e FULL JOIN _migrations m ON m.name = e.name
ORDER BY 1;
