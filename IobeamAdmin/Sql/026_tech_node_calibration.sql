CREATE TABLE IF NOT EXISTS ionbeam_asset.tech_node_calibration (
    node text NOT NULL CHECK (btrim(node) <> ''),
    corner text NOT NULL CHECK (btrim(corner) <> ''),
    document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object'
        AND document ?& ARRAY['node','corner','vias','dummy','keepout_overlap','pdk_bindings','measured']
        AND document->>'node' = node AND document->>'corner' = corner),
    revision uuid NOT NULL DEFAULT gen_random_uuid(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (node, corner)
);
