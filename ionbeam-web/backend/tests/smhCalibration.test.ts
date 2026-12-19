import test from "node:test";
import assert from "node:assert/strict";
import { persistSmh, restoreSmh, saveSmhForEquipment } from "../src/smhCalibration";

const local = { mixCoefficient: 0.414, correctionDacPinPlan: { clock: "B0" } };
const measured = {
  ...local, equipment_id: 17,
  generatorDacRanges: { x: [4100, 11200], y: [4000, 11000] },
  voltageEnvelope: {
    generatorVoltsAtDacLimits: { x: [-50, 50], y: [55, -55] },
    offsetLimitsVolts: { vox: 1, voy: 2, va: 3, vb: 2 },
    masterPlateLimitVolts: 115, slavePlateLimitVolts: 95, slaveScale: -0.5,
  },
};
const config = (smhDeflection: unknown) => ({
  Actions: [{ streamData: { actionData: { smhDeflection, enableIbeam: true } } }],
});
const ok = async () => {};
const fail = async () => { throw Error("unexpected call"); };

test("SMH measurements round-trip without overwriting wiring or unrelated settings", async () => {
  let db = "";
  let disk: unknown;
  const save = async (_sql: string, payload: any) => {
    assert.equal(payload.equipment_id, 17);
    assert.equal(payload.calibration.correctionDacPinPlan, undefined);
    db = JSON.stringify(payload.calibration);
    return db;
  };
  await persistSmh(config(local), config(measured), ok, async d => { disk = d; }, save);
  assert.deepEqual(disk, config(measured));
  assert.deepEqual(await restoreSmh(config(local), 17, async () => db), disk);
  await saveSmhForEquipment(config({ ...measured, equipment_id: undefined }), 17, ok, save);
  await persistSmh(disk, disk, fail, ok, fail);
});

test("reject mismatched equipment, missing calibration, invalid voltage and unauthorized updates", async () => {
  await assert.rejects(restoreSmh(config(measured), 2, fail), /mismatch/);
  await assert.rejects(restoreSmh(config(local), 2, async () => ""), /No saved/);
  await assert.rejects(saveSmhForEquipment(config(local), 17, fail, fail), /incomplete/);
  await assert.rejects(persistSmh(config(local), config(measured), fail, ok, async () => ""), /unexpected call/);
  const bad = structuredClone(measured);
  bad.voltageEnvelope.masterPlateLimitVolts = 5;
  await assert.rejects(persistSmh(config(local), config(bad), ok, fail, fail), /exceeds/);
  await assert.rejects(restoreSmh(config(local), 17, async () => JSON.stringify(bad)), /exceeds/);
});

test("failures identify which store needs recovery", async () => {
  await assert.rejects(persistSmh(config(local), config(measured), ok, fail, async () => "null"), /did not confirm/);
  await assert.rejects(persistSmh(config(local), config(measured), ok, fail,
    async (_, p: any) => JSON.stringify(p.calibration)), /database only/);
});
