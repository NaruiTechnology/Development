CREATE TABLE IF NOT EXISTS ionbeam_asset.pattern_gray_profile (
    equipment_id integer NOT NULL REFERENCES ionbeam_asset.equipment(id) ON DELETE CASCADE,
    region varchar(50) NOT NULL CHECK (length(region) > 0),
    pattern_key text NOT NULL,
    document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object'),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (equipment_id, region, pattern_key)
);
