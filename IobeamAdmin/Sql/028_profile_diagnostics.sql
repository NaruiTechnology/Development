-- Separate run archive. Its contents must never satisfy a technology-node binding.
CREATE TABLE IF NOT EXISTS ionbeam_asset.profile_diagnostic (
    run_id uuid PRIMARY KEY,
    equipment_id integer NOT NULL REFERENCES ionbeam_asset.equipment(id) ON DELETE CASCADE,
    region varchar(50) NOT NULL,
    technology_node text NOT NULL,
    pattern_key text NOT NULL,
    document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object' AND document ? 'detection'),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS profile_diagnostic_equipment_idx
  ON ionbeam_asset.profile_diagnostic (equipment_id, created_at DESC);
