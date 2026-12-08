-- Profile arithmetic uses full precision in memory. Stored measurements use two decimal places.
CREATE OR REPLACE FUNCTION ionbeam_asset.round_profile_json(value jsonb, replay_depth boolean DEFAULT false)
RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT
AS $round$
    SELECT CASE jsonb_typeof(value)
        WHEN 'number' THEN to_jsonb(trim_scale(round((value #>> '{}')::numeric, 2)))
        WHEN 'array' THEN (
            SELECT COALESCE(jsonb_agg(ionbeam_asset.round_profile_json(item) ORDER BY position), '[]'::jsonb)
            FROM jsonb_array_elements(value) WITH ORDINALITY AS items(item, position)
        )
        WHEN 'object' THEN (
            SELECT COALESCE(jsonb_object_agg(key, ionbeam_asset.round_profile_json(item,
                key = 'replayDepth' OR (replay_depth AND key IN ('first', 'step')))), '{}'::jsonb)
            FROM jsonb_each(value) AS fields(key, item)
        )
        WHEN 'string' THEN CASE
            -- Replay depth inputs are stored as strings. Keep empty inputs and nonnumeric strings intact.
            WHEN replay_depth AND btrim(value #>> '{}') ~ '^[+-]?([0-9]{1,32}(\.[0-9]{0,32})?|\.[0-9]{1,32})([eE][+-]?[0-9]{1,3})?$'
            THEN (
                SELECT CASE WHEN length(rounded) > 32 THEN value ELSE to_jsonb(rounded) END
                FROM (SELECT trim_scale(round((value #>> '{}')::numeric, 2))::text AS rounded) AS depth
            )
            ELSE value
        END
        ELSE value
    END
$round$;

CREATE OR REPLACE FUNCTION ionbeam_asset.round_profile_document_on_write()
RETURNS trigger
LANGUAGE plpgsql
AS $round$
BEGIN
    NEW.document := ionbeam_asset.round_profile_json(NEW.document);
    RETURN NEW;
END
$round$;

CREATE OR REPLACE TRIGGER pattern_gray_profile_numeric_precision
BEFORE INSERT OR UPDATE OF document ON ionbeam_asset.pattern_gray_profile
FOR EACH ROW EXECUTE FUNCTION ionbeam_asset.round_profile_document_on_write();

UPDATE ionbeam_asset.pattern_gray_profile
SET document = document, updated_at = clock_timestamp()
WHERE document IS DISTINCT FROM ionbeam_asset.round_profile_json(document);
