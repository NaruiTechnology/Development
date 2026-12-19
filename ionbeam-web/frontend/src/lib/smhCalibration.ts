export type SmhOperation = { id: number; operation: "save" | "restore" };
export const smhPath = ["Actions", 0, "streamData", "actionData", "smhDeflection"] as const;

export function smhIssue(value: unknown): "equipment" | "incomplete" | "range" | "voltage" | null {
  const s = value as {
    equipment_id?: number; mixCoefficient?: number;
    generatorDacRanges?: Record<string, number[]>;
    voltageEnvelope?: {
      generatorVoltsAtDacLimits?: Record<string, number[]>;
      offsetLimitsVolts?: Record<string, number>;
      masterPlateLimitVolts?: number; slavePlateLimitVolts?: number; slaveScale?: number;
    };
  };
  if (!Number.isSafeInteger(s?.equipment_id) || !(s?.equipment_id! > 0)) return "equipment";
  const e = s.voltageEnvelope;
  const coefficient = s.mixCoefficient;
  const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  if (!e || !finite(coefficient) || !finite(e.slaveScale) || !finite(e.masterPlateLimitVolts)
      || !finite(e.slavePlateLimitVolts)) return "incomplete";
  if (coefficient <= 0 || coefficient >= 1 || e.slaveScale === 0) return "range";
  const peak: number[] = [];
  for (const axis of ["x", "y"]) {
    const codes = s.generatorDacRanges?.[axis];
    const volts = e.generatorVoltsAtDacLimits?.[axis];
    if (!Array.isArray(codes) || !Array.isArray(volts) || codes.length !== 2 || volts.length !== 2
        || ![codes[0], codes[1], volts[0], volts[1]].every(finite)) return "incomplete";
    if (!codes.every(Number.isInteger) || codes[0] < 0 || codes[1] > 16383 || codes[0] >= codes[1]
        || volts[0] === volts[1] || volts.some(v => Math.abs(v) > 200)) return "range";
    peak.push(Math.max(Math.abs(volts[0]), Math.abs(volts[1])));
  }
  const offsets = ["vox", "voy", "va", "vb"].map(k => e.offsetLimitsVolts?.[k]);
  if (!offsets.every(finite)) return "incomplete";
  if (offsets.some(v => v < 0 || v >= 150) ||
      [e.masterPlateLimitVolts, e.slavePlateLimitVolts].some(v => v <= 0 || v >= 150)) return "range";
  const x = peak[0] + offsets[0], y = peak[1] + offsets[1];
  const master = Math.max(x + coefficient*y, coefficient*x + y) + Math.max(offsets[2], offsets[3]);
  return master > e.masterPlateLimitVolts || Math.abs(e.slaveScale)*master > e.slavePlateLimitVolts
    ? "voltage" : null;
}
