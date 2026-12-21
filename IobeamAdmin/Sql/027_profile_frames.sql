-- Every production Create profile capture. Rasters and LiveView images live here so
-- pattern_gray_profile.document only carries {id, runId} references.
CREATE TABLE IF NOT EXISTS ionbeam_asset.profile_frame (
    id uuid PRIMARY KEY,
    run_id uuid NOT NULL,
    equipment_id integer NOT NULL REFERENCES ionbeam_asset.equipment(id) ON DELETE CASCADE,
    region varchar(50) NOT NULL CHECK (length(btrim(region)) > 0),
    technology_node text NOT NULL CHECK (length(btrim(technology_node)) > 0 AND octet_length(technology_node) <= 2000),
    pattern_key text NOT NULL CHECK (length(btrim(pattern_key)) BETWEEN 1 AND 200),
    pass integer NOT NULL CHECK (pass >= 0),
    width integer NOT NULL CHECK (width BETWEEN 1 AND 2048),
    height integer NOT NULL CHECK (height BETWEEN 1 AND 2048),
    -- Unsigned 16-bit little-endian samples, row by row.
    raster bytea NOT NULL,
    bounds jsonb NOT NULL CHECK (jsonb_typeof(bounds) = 'object'),
    liveview jsonb CHECK (jsonb_typeof(liveview) = 'object'),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (run_id, pass),
    CHECK (octet_length(raster) = width * height * 2)
);
CREATE INDEX IF NOT EXISTS profile_frame_scope_idx
    ON ionbeam_asset.profile_frame (region, equipment_id, technology_node, created_at DESC);
