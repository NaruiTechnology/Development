-- The deployed profile table used a four-item JSONB region tuple, but the
-- application scopes profiles by the selected SCAN region name. Normalize
-- legacy JSON/JSONB columns to text so profile lookup and equipment.site use
-- the same key. Serialize legacy values as JSON text to preserve their data.
DO $migration$
DECLARE region_type text;
BEGIN
    SELECT data_type INTO region_type
      FROM information_schema.columns
     WHERE table_schema = 'ionbeam_asset'
       AND table_name = 'pattern_gray_profile'
       AND column_name = 'region';

    IF region_type IN ('json', 'jsonb') THEN
        ALTER TABLE ionbeam_asset.pattern_gray_profile
            DROP CONSTRAINT IF EXISTS pattern_gray_profile_region_check;
        ALTER TABLE ionbeam_asset.pattern_gray_profile
            ALTER COLUMN region TYPE text
            USING CASE
                WHEN jsonb_typeof(region::jsonb) = 'string' THEN region::jsonb #>> '{}'
                WHEN jsonb_typeof(region::jsonb) = 'object' THEN
                    COALESCE(region::jsonb->>'region', region::jsonb::text)
                ELSE region::jsonb::text
            END;
    END IF;
END
$migration$;
