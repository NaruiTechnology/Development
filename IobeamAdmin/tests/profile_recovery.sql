-- Run with psql -X -v ON_ERROR_STOP=1 -f in an empty test database.
BEGIN;
CREATE SCHEMA ionbeam_asset;
SET LOCAL search_path = ionbeam_asset;
CREATE TABLE schema_migration (migration_key text PRIMARY KEY);
CREATE TABLE equipment (id integer PRIMARY KEY, site text);
CREATE TABLE pattern_gray_profile (region text, equipment_id integer, technology_node text,
    document jsonb, updated_at timestamptz, PRIMARY KEY(region, equipment_id, technology_node));
CREATE TABLE pattern_gray_profile_legacy (region text, equipment_id integer, document jsonb, updated_at timestamptz);
INSERT INTO equipment VALUES (1, 'Taixin(泰兴)');
INSERT INTO pattern_gray_profile_legacy (region, equipment_id, document, updated_at)
VALUES ('Taixin(泰兴)', 1, '{"samples":[{"technologyNodeNM":48}]}', now());
\ir ../Sql/022_restore_legacy_profile_data.sql
DO $$
BEGIN
    DELETE FROM pattern_gray_profile WHERE equipment_id = 1 AND technology_node = '48nm';
    IF NOT FOUND THEN RAISE EXCEPTION 'Initial recovery failed'; END IF;
END $$;
\ir ../Sql/022_restore_legacy_profile_data.sql
DO $$
BEGIN
    IF EXISTS (SELECT FROM pattern_gray_profile) OR NOT EXISTS (SELECT FROM pattern_gray_profile_legacy)
    THEN RAISE EXCEPTION 'Deleted profile returned or archive lost'; END IF;
END $$;
ROLLBACK;
