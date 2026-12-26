-- Read-only export of the CONFIGURATION > ADMIN > PROFILE DATA rows, without the embedded images.
--   psql "<admin database URL>" -X -At -f export-profiles.sql -o profiles.json
SELECT coalesce(jsonb_agg(jsonb_build_object(
         'equipment_id', p.equipment_id, 'region', p.region, 'technology_node', p.technology_node,
         'document', jsonb_build_object('samples', coalesce((
             SELECT jsonb_agg(t.sample - 'imageData' - 'snapshot' - 'fixtureImage' ORDER BY t.n)
             FROM jsonb_array_elements(p.document->'samples') WITH ORDINALITY AS t(sample, n)), '[]'::jsonb))
       ) ORDER BY p.region, p.equipment_id, p.technology_node), '[]'::jsonb)
FROM ionbeam_asset.pattern_gray_profile AS p;
