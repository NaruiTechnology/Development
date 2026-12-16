CREATE TABLE IF NOT EXISTS ionbeam_asset.layer_type (
    position smallint PRIMARY KEY,
    name text UNIQUE NOT NULL,
    CHECK ((position, name) IN ((1, 'Oxide'), (2, 'DummyM'), (3, 'Metal')))
);
INSERT INTO ionbeam_asset.layer_type(position, name)
VALUES (1, 'Oxide'), (2, 'DummyM'), (3, 'Metal')
ON CONFLICT (position) DO NOTHING;
