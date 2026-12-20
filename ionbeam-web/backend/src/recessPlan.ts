/** Pure calculation shared by the browser and the backend. Dwell is conversions minus one. */
export function recessSchedule(equivalent: number, dwell: number, dosePerPass: number) {
  const ticks = dwell + 1;
  const total = Math.round(equivalent * ticks);
  if (!(equivalent >= 0) || !Number.isSafeInteger(total) || !Number.isInteger(dwell) ||
      ticks < 1 || ticks > 65536 || !(dosePerPass > 0) || !Number.isFinite(dosePerPass)) return null;
  const passes = Math.ceil(total / ticks);
  const dose = dosePerPass * (total / ticks);
  if (!Number.isFinite(dose)) return null;
  return {passes, dose, finalDwell: total ? (total - 1) % ticks : null};
}

export function recessPreview(percent: number, fullPasses: number, dwell: number, dosePerPass: number) {
  if (!Number.isFinite(fullPasses) || fullPasses <= 0 || !Number.isFinite(percent) || percent < 0 || percent > 100)
    return null;
  const equivalent = Number((fullPasses * percent / 100).toPrecision(12));
  const schedule = recessSchedule(equivalent, dwell, dosePerPass);
  if (!schedule) return null;
  const effective = schedule.finalDwell === null ? 0 :
    100 * (schedule.passes - 1 + (schedule.finalDwell + 1) / (dwell + 1)) / fullPasses;
  return {...schedule, effective, equivalent};
}
