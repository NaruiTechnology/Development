-- Remove retired row decisions from legacy documents and profiles using the 017 column.
DO $migration$
BEGIN
    UPDATE ionbeam_asset.pattern_gray_profile
    SET document = document - 'transitionSettings', updated_at = clock_timestamp()
    WHERE document ? 'transitionSettings';

    ALTER TABLE ionbeam_asset.pattern_gray_profile
        DROP COLUMN IF EXISTS transition_settings;
END
$migration$;
