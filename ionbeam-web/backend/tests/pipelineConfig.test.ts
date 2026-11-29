import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { config } from "../src/config";
import { writeConfig } from "../src/configManager";

test("pipeline limits persist for both modes and reject values that stall the sender", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pipeline-config-"));
  const original = config.configPath;
  config.configPath = path.join(directory, "streamData.json");
  const data = (name: string, key: string, value: unknown) => ({
    Actions: [{ streamData: { actionData: { [name]: { [key]: value } } } }],
  });
  try {
    for (const name of ["rasterScan", "vectorScan"]) {
      for (const key of ["max_pipeline", "maxPipeline"]) {
        for (const value of [1, 3, 4, 32]) {
          const body = data(name, key, value);
          await writeConfig(body);
          assert.deepEqual(JSON.parse(await fs.readFile(config.configPath, "utf8")), body);
        }
        const before = await fs.readFile(config.configPath, "utf8");
        for (const value of [0, -1, 1.5, "4", null]) {
          await assert.rejects(writeConfig(data(name, key, value)), /positive integer/);
          assert.equal(await fs.readFile(config.configPath, "utf8"), before);
        }
      }
    }
  } finally {
    config.configPath = original;
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("ADC timing accepts valid turnaround bounds and rejects transactions that do not fit", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "adc-timing-"));
  const original = config.configPath;
  config.configPath = path.join(directory, "streamData.json");
  const timing = (adcHalfPeriod: number, busTurnaroundCycles: number) => ({
    Actions: [{ streamData: { actionData: { adcHalfPeriod, busTurnaroundCycles } } }],
  });
  try {
    for (const body of [timing(3, 0), timing(255, 255)]) {
      await writeConfig(body);
      assert.deepEqual(JSON.parse(await fs.readFile(config.configPath, "utf8")), body);
    }
    const before = await fs.readFile(config.configPath, "utf8");
    for (const body of [timing(255, -1), timing(255, 256), timing(3, 1)]) {
      await assert.rejects(writeConfig(body), /invalid ADC timing/);
      assert.equal(await fs.readFile(config.configPath, "utf8"), before);
    }
  } finally {
    config.configPath = original;
    await fs.rm(directory, { recursive: true, force: true });
  }
});
