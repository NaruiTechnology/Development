ALTER TABLE ionbeam_asset.layer_type DROP CONSTRAINT IF EXISTS layer_type_check;
ALTER TABLE ionbeam_asset.layer_type ADD CONSTRAINT layer_type_check
    CHECK ((position, name) IN ((1, 'Oxide'), (2, 'DummyM'), (3, 'Metal'), (4, 'Via')));
INSERT INTO ionbeam_asset.layer_type(position, name)
VALUES (4, 'Via') ON CONFLICT (position) DO NOTHING;
