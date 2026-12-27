import { scanAuthHeaders } from "./authIdentity";
import { apiUrl } from "./backendUrl";
import { readJsonResponse } from "./readJsonResponse";

export interface ProfileScope {
  region: string;
  equipmentId: number;
  technologyNode: string;
}

export interface ProfileVersion extends ProfileScope {
  revision: string;
}

export interface ProfileRow extends ProfileVersion {
  equipmentName: string;
  sampleCount: number;
  updatedAt: string;
}

interface ProfileEquipment {
  id: number;
  name: string;
  region: string;
}

export const PROFILE_SAVED_EVENT = "ionbeam:profile-saved";
export const PROFILE_DELETED_EVENT = "ionbeam:profile-deleted";
export const PROFILE_SAVE_REQUEST_EVENT = "ionbeam:profile-save-request";

const base = "/api/admin/iobeam/profile-data";

function search(scope: ProfileScope) {
  return new URLSearchParams({
    region: scope.region,
    equipmentId: String(scope.equipmentId),
    technologyNode: scope.technologyNode,
  });
}

async function request<T>(path = "", method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(apiUrl(base + path), {
    method,
    headers: { ...scanAuthHeaders(), ...(body === undefined ? {} : {"Content-Type": "application/json"}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.ok && method !== "GET") return undefined as T;
  const result = await readJsonResponse<T & {error?: string}>(response, "profile data");
  if (!response.ok) throw new Error(result.error ?? `Profile data: HTTP ${response.status}`);
  return result;
}

export const profileAdminApi = {
  list: () => request<{profiles: ProfileRow[]; equipment: ProfileEquipment[]}>(),
  detail: (scope: ProfileScope) => request<{document: unknown; revision: string}>(`/document?${search(scope)}`),
  save: async (scope: ProfileScope, document: unknown, original?: ProfileVersion) => {
    await request<void>("", original ? "PUT" : "POST", {scope, document, original});
    window.dispatchEvent(new Event(PROFILE_SAVED_EVENT));
  },
  remove: async (profile: ProfileVersion) => {
    const query = search(profile);
    query.set("revision", profile.revision);
    await request<void>(`?${query}`, "DELETE");
    window.dispatchEvent(new CustomEvent(PROFILE_DELETED_EVENT, {detail: profile}));
  },
};
