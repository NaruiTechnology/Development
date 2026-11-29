import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const profile = new URL("../../../GlasgowDataIO/Json/streamData.json", import.meta.url);
const { actionData } = JSON.parse(readFileSync(profile, "utf8")).Actions[0].streamData;

test("shipped config uses the upstream OBI timing profile", () => {
  assert.deepEqual(
    [actionData.adcHalfPeriod, actionData.adcSettleCycles, actionData.adcLatchCycles,
     actionData.busTurnaroundCycles, actionData.dacDataSetupCycles, actionData.dacLatchCycles],
    [3, 1, 1, 0, 1, 1]);
});
