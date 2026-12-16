import { queryAdminStoredStrict } from "./adminDbRepository";
import { ConfigError } from "./configManager";
import { parseProcessingPatterns } from "./processingPatternsConfig";

/** Runtime initialization is database-only; a missing catalogue must never fall back to local JSON. */
export async function getProcessingCatalogueDocument(query = queryAdminStoredStrict): Promise<Record<string, unknown>> {
  const raw = await query(`SELECT document || jsonb_build_object('LayerType',
    (SELECT jsonb_agg(name ORDER BY position) FROM ionbeam_asset.layer_type))
    FROM ionbeam_asset.processing_catalogue WHERE id = true;`);
  if (!raw.trim()) throw new ConfigError("Processing catalogue is missing from the database", 503);
  const document = JSON.parse(raw) as Record<string, unknown>;
  const parsed = parseProcessingPatterns(document);
  if (parsed.errors.length) throw new ConfigError(`Invalid database processing catalogue: ${parsed.errors.join("; ")}`, 500);
  for (const entry of document.Patterns as Record<string, {parameters?: Record<string, {default?: unknown}>}>[]) {
    for (const pattern of Object.values(entry)) {
      const dwell = pattern?.parameters?.dwell;
      if (dwell?.default === 1 || dwell?.default === 500) dwell.default = 100;
    }
  }
  const box = (document.Patterns as {solidBox?: {model: string; parameters?: Record<string, {default?: unknown}>}}[])
    .find(entry => entry.solidBox?.model === "SolidBoxModel")?.solidBox?.parameters;
  if (box) {
    const stockDefaults = [
      {width: 1, height: 1, dwell: 1, beamCurrent: 150, dose: 1},
      {width: 5.70, height: 4.66, dwell: 500, beamCurrent: 1000, dose: 7},
    ];
    // The insert-only seed leaves older stock catalogues in deployed databases.
    if (stockDefaults.some(stock => Object.entries(stock).every(([name, value]) => box[name]?.default === value))) {
      box.dwell.default = 100;
    }
  }
  return document;
}

export async function getProcessingCatalogue() {
  const document = await getProcessingCatalogueDocument();
  return {...parseProcessingPatterns(document), layerTypes: document.LayerType};
}
