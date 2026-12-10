-- Keep every pattern catalogue entry aligned with the 0.1 ms Dwell minimum.
WITH normalized AS (
    SELECT catalogue.id,
           jsonb_set(
               catalogue.document,
               '{Patterns}',
               (
                   SELECT jsonb_agg(
                       CASE
                           WHEN entry #> ARRAY[pattern_key.key, 'parameters', 'dwell'] IS NOT NULL
                               AND entry #>> ARRAY[pattern_key.key, 'parameters', 'dwell', 'unit'] = 'us'
                           THEN jsonb_set(
                               jsonb_set(
                                   jsonb_set(
                                       entry,
                                       ARRAY[pattern_key.key, 'parameters', 'dwell', 'default'],
                                       '100'::jsonb,
                                       true
                                   ),
                                   ARRAY[pattern_key.key, 'parameters', 'dwell', 'min'],
                                   '100'::jsonb,
                                   true
                               ),
                               ARRAY[pattern_key.key, 'parameters', 'dwell', 'step'],
                               '100'::jsonb,
                               true
                           )
                           ELSE entry
                       END
                       ORDER BY patterns.ordinality
                   )
                   FROM jsonb_array_elements(catalogue.document->'Patterns')
                       WITH ORDINALITY AS patterns(entry, ordinality)
                   CROSS JOIN LATERAL jsonb_object_keys(patterns.entry) AS pattern_key(key)
               ),
               true
           ) AS document
    FROM ionbeam_asset.processing_catalogue AS catalogue
    WHERE catalogue.id = true
)
UPDATE ionbeam_asset.processing_catalogue AS catalogue
SET document = normalized.document,
    updated_at = clock_timestamp()
FROM normalized
WHERE catalogue.id = normalized.id
  AND catalogue.document IS DISTINCT FROM normalized.document;
