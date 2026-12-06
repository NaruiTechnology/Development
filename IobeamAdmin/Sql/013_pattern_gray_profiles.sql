CREATE TABLE IF NOT EXISTS ionbeam_asset.pattern_gray_profile (
    equipment_id integer NOT NULL REFERENCES ionbeam_asset.equipment(id) ON DELETE CASCADE,
    region varchar(50) NOT NULL CHECK (length(region) > 0),
    technology_node text NOT NULL CHECK (length(btrim(technology_node)) > 0 AND octet_length(technology_node) <= 2000),
    document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object'),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (region, equipment_id, technology_node)
);
