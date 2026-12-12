-- Runtime captures are independent of the user-saved profile so acquisition
-- cannot overwrite a profile or a concurrent edit.
CREATE TABLE IF NOT EXISTS ionbeam_asset.profile_runtime_snapshot (
    id uuid PRIMARY KEY,
    equipment_id integer NOT NULL REFERENCES ionbeam_asset.equipment(id) ON DELETE CASCADE,
    region varchar(50) NOT NULL CHECK (length(btrim(region)) > 0),
    technology_node text NOT NULL CHECK (length(btrim(technology_node)) > 0 AND octet_length(technology_node) <= 2000),
    pattern_key text NOT NULL CHECK (length(btrim(pattern_key)) BETWEEN 1 AND 200),
    pass integer NOT NULL CHECK (pass >= 0),
    snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS profile_runtime_snapshot_scope_idx
    ON ionbeam_asset.profile_runtime_snapshot (region, equipment_id, technology_node, created_at DESC);

-- World coordinates are micrometres; dimensions are nanometres. The verified
-- wire width is recorded with the selection, not inferred from a node label.
CREATE TABLE IF NOT EXISTS ionbeam_asset.profile_metal_target (
    snapshot_id uuid PRIMARY KEY REFERENCES ionbeam_asset.profile_runtime_snapshot(id) ON DELETE CASCADE,
    center_x_um double precision NOT NULL,
    center_y_um double precision NOT NULL,
    diameter_nm double precision NOT NULL CHECK (diameter_nm > 0),
    verified_width_nm double precision NOT NULL CHECK (verified_width_nm > 0),
    width_source text NOT NULL CHECK (length(btrim(width_source)) BETWEEN 1 AND 500),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (center_x_um > '-Infinity'::float8 AND center_x_um < 'Infinity'::float8),
    CHECK (center_y_um > '-Infinity'::float8 AND center_y_um < 'Infinity'::float8),
    CHECK (verified_width_nm < 'Infinity'::float8 AND diameter_nm < 'Infinity'::float8),
    CHECK (diameter_nm < 0.3 * verified_width_nm)
);
