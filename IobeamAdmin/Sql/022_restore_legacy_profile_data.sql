-- Recover older profile plots archived by 016_profile_technology_node.sql
-- when their documents did not include a consistent technologyNodeNM.
DO $migration$
BEGIN
    IF to_regclass('ionbeam_asset.pattern_gray_profile_legacy') IS NULL THEN
        RETURN;
    END IF;

    -- Setup runs on backend startup. Claim recovery in the same transaction
    -- so later admin deletes and moves survive setup, and failures can retry.
    INSERT INTO ionbeam_asset.schema_migration (migration_key)
    VALUES ('022_restore_legacy_profile_data')
    ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN
        RETURN;
    END IF;

    WITH candidates AS (
        SELECT profile.region, profile.equipment_id, profile.document, profile.updated_at,
            CASE WHEN node.samples = node.named_samples AND node.minimum_nm > 0
                       AND node.minimum_nm = node.maximum_nm
                THEN trim_scale(node.minimum_nm)::text || 'nm'
                ELSE '45nm'
            END AS technology_node
        FROM ionbeam_asset.pattern_gray_profile_legacy AS profile
        JOIN ionbeam_asset.equipment AS equipment ON equipment.id = profile.equipment_id
            AND equipment.site = profile.region
        CROSS JOIN LATERAL (
            SELECT count(*) AS samples, count(nm) AS named_samples, min(nm) AS minimum_nm, max(nm) AS maximum_nm
            FROM (
                SELECT CASE WHEN jsonb_typeof(sample->'technologyNodeNM') = 'number'
                    THEN (sample->>'technologyNodeNM')::numeric END AS nm
                FROM jsonb_array_elements(CASE WHEN jsonb_typeof(profile.document->'samples') = 'array'
                    THEN profile.document->'samples' ELSE '[]'::jsonb END) AS sample
            ) AS depths
        ) AS node
    ), latest AS (
        SELECT DISTINCT ON (region, equipment_id, technology_node)
            region, equipment_id, technology_node, document, updated_at
        FROM candidates
        WHERE octet_length(technology_node) <= 2000
        ORDER BY region, equipment_id, technology_node, updated_at DESC
    )
    INSERT INTO ionbeam_asset.pattern_gray_profile AS current
        (region, equipment_id, technology_node, document, updated_at)
    SELECT region, equipment_id, technology_node, document, updated_at FROM latest
    ON CONFLICT (region, equipment_id, technology_node) DO UPDATE
        SET document = EXCLUDED.document, updated_at = EXCLUDED.updated_at
        WHERE current.updated_at < EXCLUDED.updated_at;
END
$migration$;
