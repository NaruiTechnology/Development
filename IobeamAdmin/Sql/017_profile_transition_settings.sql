DO $migration$
BEGIN
    ALTER TABLE ionbeam_asset.pattern_gray_profile
        ADD COLUMN IF NOT EXISTS transition_settings jsonb NOT NULL DEFAULT '{}'::jsonb;

    UPDATE ionbeam_asset.pattern_gray_profile
    SET transition_settings = document->'transitionSettings',
        document = document - 'transitionSettings'
    WHERE transition_settings = '{}'::jsonb
      AND jsonb_typeof(document->'transitionSettings') = 'object';

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'pattern_gray_profile_transition_settings_object'
          AND conrelid = 'ionbeam_asset.pattern_gray_profile'::regclass
    ) THEN
        ALTER TABLE ionbeam_asset.pattern_gray_profile
            ADD CONSTRAINT pattern_gray_profile_transition_settings_object
            CHECK (jsonb_typeof(transition_settings) = 'object');
    END IF;
END
$migration$;
