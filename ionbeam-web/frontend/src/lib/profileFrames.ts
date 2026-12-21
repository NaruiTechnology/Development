/** Production Create profile: the stored dataset and the rules that stop a run. */

export const PROFILE_MISS_LIMIT = 3;

export interface ProfileFrameRef {id: string; runId: string}

/** Why a capture is incomplete. The dialog translates these. */
export type ProfileMissReason = "outsideRange" | "captureFailed" | "analysisFailed" | "noMeasurement";

export interface ProfileMiss {pass: number; reason: ProfileMissReason; detail?: string}

export type ProfileFailure =
  | {kind: "misses"; runId: string; misses: ProfileMiss[]}
  | {kind: "write"; runId: string; pass: number; detail: string};

export class ProfileRunAbort extends Error {
  constructor(message: string, readonly failure: ProfileFailure) {
    super(message);
  }
}

/**
 * Counts consecutive scheduled captures without an image or measurement. Pass 0 (the baseline)
 * neither counts nor resets; skipped and unscheduled passes are never reported here.
 */
export function createProfileMissCounter(limit = PROFILE_MISS_LIMIT) {
  let misses: ProfileMiss[] = [];
  return (pass: number, miss: Omit<ProfileMiss, "pass"> | null): ProfileMiss[] | null => {
    if (pass <= 0) return null;
    misses = miss ? [...misses, {pass, ...miss}] : [];
    return misses.length >= limit ? misses : null;
  };
}

/** randomUUID exists only in secure contexts; the instrument UI can be served over plain HTTP. */
export function profileUuid(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Base64 of the 16-bit samples, little-endian. */
export function encodeProfileRaster(pixels: Uint16Array): string {
  const parts: string[] = [];
  for (let i = 0; i < pixels.length; i += 4096) {
    const bytes = new Uint8Array(Math.min(4096, pixels.length - i) * 2);
    const view = new DataView(bytes.buffer);
    for (let j = 0; j < bytes.length / 2; j++) view.setUint16(j * 2, pixels[i + j], true);
    parts.push(String.fromCharCode(...bytes));
  }
  return btoa(parts.join(""));
}
