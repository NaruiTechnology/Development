-- Equipment-specific SMH measurements only. Never copy the Glasgow pin plan or secrets.
CREATE TABLE IF NOT EXISTS ionbeam_asset.smh_calibration (
    equipment_id integer PRIMARY KEY REFERENCES ionbeam_asset.equipment(id) ON DELETE CASCADE,
    calibration jsonb NOT NULL CHECK (
        jsonb_typeof(calibration) = 'object'
        AND calibration ?& ARRAY['mixCoefficient','generatorDacRanges','voltageEnvelope']
        AND jsonb_typeof(calibration->'mixCoefficient') = 'number'
        AND jsonb_typeof(calibration->'generatorDacRanges') = 'object'
        AND jsonb_typeof(calibration->'voltageEnvelope') = 'object'
    ),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION ionbeam_asset.fn_save_smh_calibration(payload jsonb)
RETURNS jsonb LANGUAGE sql AS $$
    INSERT INTO ionbeam_asset.smh_calibration(equipment_id, calibration)
    VALUES ((payload->>'equipment_id')::integer, payload->'calibration')
    ON CONFLICT (equipment_id) DO UPDATE
        SET calibration = excluded.calibration, updated_at = now()
    RETURNING calibration;
$$;

CREATE OR REPLACE FUNCTION ionbeam_asset.fn_get_smh_calibration(payload jsonb)
RETURNS jsonb LANGUAGE sql STABLE AS $$
    SELECT calibration FROM ionbeam_asset.smh_calibration
    WHERE equipment_id = (payload->>'equipment_id')::integer;
$$;
