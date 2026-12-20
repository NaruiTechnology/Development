import {open, mkdir} from "node:fs/promises";
import {join} from "node:path";
import {recessPreview} from "./recessPlan";
import type {EndpointEvent, EndpointPlan} from "./profileEndpointCoordinator";

/** Values must come from the leased instrument and a versioned calibration, never HTTP input. */
export interface RecessCalibration {
  equipment: string;
  node: string;
  pattern: string;
  material: string;
  geometry: string;
  target: string;
  calibration: string;
  operator: string;
  percent: number;
  /** Allowed relative measurement error from the instrument calibration. */
  doseTolerance: number;
  currentPA: number;
  sampleUS: number;
  dwell: number;
  minDwell: number;
  maxDwell: number;
  cellUM2: number;
  layerNM: number;
  removalUM3PerNC: number;
}

export function productionRecess(plan: EndpointPlan, c: RecessCalibration) {
  if (![c.equipment,c.node,c.pattern,c.material,c.geometry,c.target,c.calibration,c.operator]
        .every(value => typeof value === "string" && value.trim()) ||
      ![c.currentPA,c.sampleUS,c.cellUM2,c.layerNM,c.removalUM3PerNC].every(x => Number.isFinite(x) && x > 0) ||
      !Number.isFinite(c.doseTolerance) || c.doseTolerance < 0 || c.doseTolerance >= 1 ||
      ![c.minDwell,c.dwell,c.maxDwell].every(Number.isInteger) ||
      c.minDwell < 0 || c.minDwell > c.dwell || c.dwell > c.maxDwell || c.maxDwell > 65535)
    throw new Error("Missing or incompatible recess calibration.");
  const dwellUS = (c.dwell + 1) * c.sampleUS;
  const dosePerPass = c.currentPA * dwellUS * 1e-9 / c.cellUM2;
  const fullPasses = c.layerNM / (1000 * c.removalUM3PerNC * dosePerPass);
  const preview = recessPreview(c.percent, fullPasses, c.dwell, dosePerPass);
  if (!preview || (c.percent > 0 && (!preview.passes || !preview.dose)) ||
      preview.effective > 100 + 1e-9 || dosePerPass > plan.maxPassDose ||
      preview.passes >= plan.maxPasses || preview.dose > plan.hardDoseLimit ||
      (preview.finalDwell !== null && preview.finalDwell < c.minDwell))
    throw new Error("Recess exceeds the available dwell, pass or dose range.");
  return Object.freeze({...preview, dwellUS, dosePerPass,
    finalDwellUS: preview.finalDwell === null ? 0 : (preview.finalDwell + 1) * c.sampleUS});
}

/** One file per run. Exclusive creation prevents automatic replay after a crash. */
export async function createRecessJournal(directory: string, plan: EndpointPlan) {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(plan.runId)) throw new Error("Invalid run ID.");
  await mkdir(directory, {recursive: true, mode: 0o700});
  const handle = await open(join(directory, plan.runId + ".jsonl"), "wx", 0o600);
  async function commit(value: unknown) {
    await handle.writeFile(JSON.stringify({at: new Date().toISOString(), value}) + "\n");
    await handle.sync();
  }
  try {
    await commit({plan, schedule: plan.recess && productionRecess(plan, plan.recess)});
    const parent = await open(directory, "r");
    try { await parent.sync(); } finally { await parent.close(); }
  } catch (error) { await handle.close(); throw error; }
  return {audit: (event: EndpointEvent) => commit(event), close: () => handle.close()};
}
