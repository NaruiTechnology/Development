import { execFile } from "node:child_process";
import path from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { queryAdminStoredStrict } from "./adminDbRepository";
import { ConfigError } from "./configManager";

type Query = (sql: string, payload: unknown) => Promise<string>;
type Json = Record<string, any>;

function action(data: any): Json | undefined {
  return Array.isArray(data?.Actions)
    ? data.Actions.find((entry: any) => entry?.streamData)?.streamData.actionData
    : undefined;
}

function measurements(smh: Json) {
  return {
    mixCoefficient: smh.mixCoefficient,
    generatorDacRanges: smh.generatorDacRanges,
    voltageEnvelope: smh.voltageEnvelope,
  };
}

function checkEquipment(id: unknown, data: unknown): asserts id is number {
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || id > 2147483647)
    throw new ConfigError("SMH calibration requires a positive smhDeflection.equipment_id");
  const geometry = action(data)?.scanGeometry;
  if (geometry?.equipment_type === "FIB" && geometry.equipment_id != null && geometry.equipment_id !== id)
    throw new ConfigError("SMH calibration and FIB scan geometry belong to different equipment", 409);
}

// Share the FPGA validator, including combined electrode headroom limits.
async function validate(smh: Json) {
  const script = `
import json, sys
from GlasgowDataIO.IobeamControl.smhDeflection import validate_smh_config, generator_dac_limits, validate_voltage_envelope
s = json.loads(sys.argv[1])
try:
    validate_smh_config(s)
    validate_voltage_envelope(s, generator_dac_limits(s), required=True)
except (ValueError, TypeError, OverflowError) as error:
    print(str(error))
`;
  const { stdout } = await promisify(execFile)("python3", ["-c", script, JSON.stringify(measurements(smh))],
    { cwd: path.resolve(__dirname, "../../.."), timeout: 10000 });
  if (stdout.trim()) throw new ConfigError(stdout.trim());
}

export async function persistSmh(
  current: unknown, next: unknown, authorize: () => Promise<unknown>,
  writeLocal: (data: unknown) => Promise<unknown>, query: Query = queryAdminStoredStrict,
) {
  const old = action(current)?.smhDeflection;
  const smh = action(next)?.smhDeflection;
  if (!isDeepStrictEqual(old, smh)) await authorize();
  if (smh && (smh.generatorDacRanges !== undefined || smh.voltageEnvelope !== undefined)) {
    checkEquipment(smh.equipment_id, next);
    if (!isDeepStrictEqual(old, smh)) {
      await validate(smh);
      const calibration = measurements(smh);
      const saved = await query("SELECT ionbeam_asset.fn_save_smh_calibration($$payload$$);",
        { equipment_id: smh.equipment_id, calibration });
      if (!isDeepStrictEqual(JSON.parse(saved || "null"), calibration))
        throw new ConfigError("Database did not confirm SMH calibration", 503);
      try {
        return await writeLocal(next);
      } catch {
        throw new ConfigError("SMH calibration saved in database only. Retry Update or restore from database.", 500);
      }
    }
  }
  return writeLocal(next);
}

export async function restoreSmh(data: unknown, id: number, query: Query = queryAdminStoredStrict) {
  const next = structuredClone(data);
  const smh = action(next)?.smhDeflection;
  if (!smh) throw new ConfigError("No local SMH configuration");
  checkEquipment(id, next);
  if (smh.equipment_id != null && smh.equipment_id !== id)
    throw new ConfigError("SMH equipment ID mismatch", 409);
  const raw = await query("SELECT ionbeam_asset.fn_get_smh_calibration($$payload$$);", { equipment_id: id });
  const saved = JSON.parse(raw || "null");
  if (!saved) throw new ConfigError("No saved SMH calibration for this equipment", 404);
  await validate(saved);
  Object.assign(smh, measurements(saved), { equipment_id: id });
  return next;
}

// Explicit import of a pre-existing local calibration, including profiles predating equipment_id.
export async function saveSmhForEquipment(
  data: unknown, id: number, writeLocal: (data: unknown) => Promise<unknown>,
  query: Query = queryAdminStoredStrict,
) {
  const next = structuredClone(data);
  const smh = action(next)?.smhDeflection;
  checkEquipment(id, next);
  if (!smh?.generatorDacRanges || !smh.voltageEnvelope)
    throw new ConfigError("Local SMH calibration is incomplete");
  if (smh.equipment_id != null && smh.equipment_id !== id)
    throw new ConfigError("SMH equipment ID mismatch", 409);
  smh.equipment_id = id;
  return persistSmh(undefined, next, async () => {}, writeLocal, query);
}
