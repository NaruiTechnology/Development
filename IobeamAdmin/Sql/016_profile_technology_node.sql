DO $migration$
BEGIN
    LOCK TABLE ionbeam_asset.pattern_gray_profile IN ACCESS EXCLUSIVE MODE;
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'ionbeam_asset' AND table_name = 'pattern_gray_profile'
          AND column_name = 'pattern_key'
    ) THEN
        RETURN;
    END IF;

    -- Keep every original document, including live runs with no node metadata
    -- and older plots that compete for the same new key.
    CREATE TABLE IF NOT EXISTS ionbeam_asset.pattern_gray_profile_legacy (
        equipment_id integer NOT NULL,
        region text NOT NULL,
        pattern_key text NOT NULL,
        document jsonb NOT NULL,
        updated_at timestamptz NOT NULL
    );
    INSERT INTO ionbeam_asset.pattern_gray_profile_legacy (equipment_id, region, pattern_key, document, updated_at)
    SELECT equipment_id, region, pattern_key, document, updated_at FROM ionbeam_asset.pattern_gray_profile
    EXCEPT
    SELECT equipment_id, region, pattern_key, document, updated_at FROM ionbeam_asset.pattern_gray_profile_legacy;

    DELETE FROM ionbeam_asset.pattern_gray_profile;
    ALTER TABLE ionbeam_asset.pattern_gray_profile
        DROP COLUMN pattern_key;
    ALTER TABLE ionbeam_asset.pattern_gray_profile
        ADD COLUMN technology_node text NOT NULL CHECK (length(btrim(technology_node)) > 0 AND octet_length(technology_node) <= 2000),
        ADD PRIMARY KEY (region, equipment_id, technology_node);

    -- Replay samples can identify the source node. Older saved profiles do not
    -- carry this metadata; preserve them under the historical default node.
    -- Keep the latest plot per new key.
    WITH candidates AS (
        SELECT profile.region, profile.equipment_id, profile.pattern_key, profile.document, profile.updated_at,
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
    )
    INSERT INTO ionbeam_asset.pattern_gray_profile (region, equipment_id, technology_node, document, updated_at)
    SELECT DISTINCT ON (region, equipment_id, technology_node) region, equipment_id, technology_node, document, updated_at
    FROM candidates
    WHERE octet_length(technology_node) <= 2000
    ORDER BY region, equipment_id, technology_node, updated_at DESC, pattern_key, document;
END
$migration$;
