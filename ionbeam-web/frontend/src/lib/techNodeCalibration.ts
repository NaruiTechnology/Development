import { scanAuthHeaders } from "./authIdentity";
import { apiUrl } from "./backendUrl";
import { readJsonResponse } from "./readJsonResponse";

type Limits = {
  pitch_nm: number | null;
  min_width_nm: number | null;
  min_space_nm: number | null;
  mask_phases: number | null;
  density_window_um: number | null;
  density_bounds: [number | null, number | null];
  max_coupling_cap_ratio: number | null;
};

export interface TechNodeCalibration {
  node: string;
  corner: string;
  vias: Record<string, {upper: number | null; lower: number | null; connected: boolean | null}>;
  dummy: Record<string, {derived: boolean | null; plane: number | null}>;
  keepout_overlap: Record<"analog" | "rf" | "inductor" | "esd" | "seal_ring", boolean | null>;
  pdk_bindings: Limits;
  measured: Limits & {mask_compatible: boolean | null};
}

export interface CalibrationRow {
  document: TechNodeCalibration;
  revision: string;
  updatedAt: string;
}

async function request<T>(method: string, body?: unknown): Promise<T> {
  const response = await fetch(apiUrl("/api/admin/iobeam/tech-node-calibrations"), {
    method, headers: {...scanAuthHeaders(), ...(body ? {"Content-Type": "application/json"} : {})},
    body: JSON.stringify(body),
  });
  const data = await readJsonResponse<T & {error?: string}>(response, "TechNodeCalibration");
  if (!response.ok) throw new Error(data.error ?? "HTTP " + response.status);
  return data;
}

function version(row: CalibrationRow) {
  return {node: row.document.node, corner: row.document.corner, revision: row.revision};
}

type Mode = "remote" | "local";
export interface CalibrationDestination {
  configured_mode: Mode;
  active_mode: Mode;
}

async function destination(): Promise<CalibrationDestination> {
  const response = await fetch(apiUrl("/api/admin/iobeam/db/connection"), {
    headers: scanAuthHeaders(), cache: "no-store",
  });
  const {runtime, error} = await readJsonResponse<{runtime?: CalibrationDestination; error?: string}>(
    response, "Database configuration");
  if (!response.ok || !runtime || ![runtime.configured_mode, runtime.active_mode].every(
    mode => mode === "remote" || mode === "local"))
    throw new Error(error ?? "Database configuration unavailable");
  return {configured_mode: runtime.configured_mode, active_mode: runtime.active_mode};
}

/** Start the request immediately, but keep feedback visible even for a fast response. */
export async function withCalibrationProgress<T>(operation: () => Promise<T>): Promise<T> {
  const visible = new Promise<void>(resolve => setTimeout(resolve, 600));
  try { return await operation(); }
  finally { await visible; }
}

export const calibrations = {
  destination,
  list: () => request<CalibrationRow[]>("GET"),
  async forNode(node: string) {
    return (await calibrations.list()).filter(row => row.document.node === node)
      .sort((a, b) => a.document.corner.localeCompare(b.document.corner));
  },
  save: (document: TechNodeCalibration, row?: CalibrationRow) =>
    request<{revision: string}>(row ? "PUT" : "POST", {document, ...(row && version(row))}),
  remove: (row: CalibrationRow) => request("DELETE", version(row)),
};
