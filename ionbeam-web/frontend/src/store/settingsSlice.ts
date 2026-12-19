/**
 * settingsSlice — owns the streamData.json edit-buffer, dialog visibility,
 * and the thunks that hit the new /api/admin/config endpoints.
 *
 * Design notes
 * ------------
 *  - The slice carries TWO copies of the JSON:
 *      `source`  — last value loaded from the server (or saved to it),
 *                  treated as the canonical baseline for diffing.
 *      `draft`   — currently displayed in the dialog tabs, mutated as
 *                  the operator types. `isDirty` is `draft !== source`
 *                  by reference, with deep-equal as a finer check.
 *    Two copies sound wasteful but the file is small (single-digit
 *    KB) and keeping the original lets us implement "discard changes"
 *    without a refetch round-trip.
 *
 *  - The JSON shape is intentionally loose (`unknown` everywhere) on
 *    purpose: the canonical schema lives in the python Pydantic models,
 *    and re-declaring it here in TS would create a maintenance bind
 *    the first time the python schema grows a new field. The dialog
 *    reads fields via the path-based accessors below which apply
 *    defensive `??` chains.
 *
 *  - `dialogOpen` lives here rather than in component state because
 *    opening the dialog must coordinate with the scan WS (stop the
 *    stream first). The orchestration is performed by the gear button
 *    handler in Header.tsx, which closes the active scan stream via
 *    the shared scanActionRegistry before dispatching openDialog().
 */
import {
  createAsyncThunk,
  createSlice,
  type PayloadAction,
} from "@reduxjs/toolkit";
import type { SmhOperation } from "../lib/smhCalibration";
import { scanAuthHeaders } from "../lib/authIdentity";
import { apiUrl } from "../lib/backendUrl";
import { readJsonResponse } from "../lib/readJsonResponse";

export interface SettingsConfigInfo {
  vacuum_enabled?: boolean;
  path: string;
  backup_path: string;
  data: unknown;
  has_backup: boolean;
  /** True only on the call that created the backup as a side effect. */
  backup_created?: boolean;
  /** Admin config only: equipment rows come from the database or not at all. */
  equipment_source?: "database" | "unavailable";
  /** Why the equipment database could not be read (admin config only). */
  equipment_error?: string | null;
}

export interface RestartResult {
  ok: boolean;
  command: string;
  skipped?: boolean;
  reason?: string;
  stdout?: string;
  stderr?: string;
  error?: string;
}

export interface BackendRestartResult {
  ok: boolean;
  scheduled: boolean;
  mode: "disabled" | "exit" | "command";
  command?: string;
  error?: string;
}

export interface SaveResponse {
  ok: boolean;
  restart: RestartResult;
  backend_restart?: BackendRestartResult;
}

function normalizeSettingsDwell(config: unknown): unknown {
  return writePath(
    writePath(config, [...ACTION_DATA_PATH, "rasterScan", "dwell"], 8),
    [...ACTION_DATA_PATH, "vectorScan", "dwell"],
    8,
  );
}

interface SettingsState {
  sourceVacuumEnabled: boolean | null;
  draftVacuumEnabled: boolean | null;
  dialogOpen: boolean;
  /** Active tab inside the dialog. */
  activeTab: SettingsTab;

  loading: boolean;
  saving: boolean;
  restoring: boolean;

  /** Last known canonical data (server-side state at the most recent
   *  successful GET/POST). */
  source: unknown | null;
  /** Editable copy bound to the dialog inputs. */
  draft: unknown | null;

  configPath: string | null;
  backupPath: string | null;
  hasBackup: boolean;

  /** Last error from any of the config thunks. */
  error: string | null;
  /** Last restart-command result, surfaced under the buttons after a save. */
  lastRestart: RestartResult | null;
  /** True while the backend proxy is restarting after a config save. */
  backendRestarting: boolean;
  /** "Backup created on first read" notice; consumed by the dialog once. */
  backupNotice: boolean;
  /**
   * Set by CONFIGURATION > Admin > Calibration's "Go to Dimension Cal" shortcut so App.tsx (which owns the
   * main window's left-nav tab state, outside this dialog's component tree) can switch to Calibrate >
   * DIMENTION CAL once the dialog closes. A counter, not a boolean, so a second click while the first
   * navigation is still being processed isn't swallowed as a no-op change.
   */
  dimensionCalNavigationRequest: number;
}

export type SettingsTab =
  | "general"
  | "raster"
  | "vector"
  | "pins"
  | "simulation"
  | "ftp"
  | "admin";

const initialState: SettingsState = {
  sourceVacuumEnabled: null,
  draftVacuumEnabled: null,
  dialogOpen: false,
  activeTab: "general",
  loading: false,
  saving: false,
  restoring: false,
  source: null,
  draft: null,
  configPath: null,
  backupPath: null,
  hasBackup: false,
  error: null,
  lastRestart: null,
  backendRestarting: false,
  backupNotice: false,
  dimensionCalNavigationRequest: 0,
};

/* -------- async thunks ------------------------------------------------- */

export const fetchSettingsConfig = createAsyncThunk<SettingsConfigInfo>(
  "settings/fetch",
  async () => {
    const r = await fetch(apiUrl("/api/admin/config"), { cache: "no-store" });
    if (!r.ok) {
      const text = await r.text();
      throw new Error(`fetch config: HTTP ${r.status} ${text}`);
    }
    return await readJsonResponse<SettingsConfigInfo>(r, "fetch config");
  }
);

export const saveSettingsConfig = createAsyncThunk<
  SaveResponse,
  unknown,
  { state: { settings: SettingsState } }
>("settings/save", async (data, { getState }) => {
  const normalized = normalizeSettingsDwell(data);
  const r = await fetch(apiUrl("/api/admin/config"), {
    method: "POST",
    headers: { "Content-Type": "application/json", ...scanAuthHeaders() },
    body: JSON.stringify({ data: normalized, vacuum_enabled: getState().settings.draftVacuumEnabled ?? undefined }),
  });
  if (!r.ok) {
    const text = await r.text();
    throw new Error(`save config: HTTP ${r.status} ${text}`);
  }
  return await readJsonResponse<SaveResponse>(r, "save config");
});

export const restoreSettingsConfig = createAsyncThunk<SaveResponse, SmhOperation | void>(
  "settings/restore",
  async (smh) => {
    const endpoint = smh ? `/api/admin/config/smh/${smh.id}/${smh.operation}` : "/api/admin/config/restore";
    const r = await fetch(apiUrl(endpoint), {
      method: "POST",
      headers: scanAuthHeaders(),
    });
    if (!r.ok) {
      const text = await r.text();
      throw new Error(`restore config: HTTP ${r.status} ${text}`);
    }
    return await readJsonResponse<SaveResponse>(r, "restore config");
  }
);

export const restartSettingsServices = createAsyncThunk<SaveResponse>(
  "settings/restartServices",
  async () => {
    const r = await fetch(apiUrl("/api/admin/restart-services"), {
      method: "POST",
      headers: scanAuthHeaders(),
    });
    if (!r.ok) {
      const text = await r.text();
      throw new Error(`restart services: HTTP ${r.status} ${text}`);
    }
    return await readJsonResponse<SaveResponse>(r, "restart services");
  }
);

/* -------- slice -------------------------------------------------------- */

const slice = createSlice({
  name: "settings",
  initialState,
  reducers: {
    openDialog(s) {
      s.dialogOpen = true;
      s.error = null;
      // Lazy load is triggered by the component on mount; we don't pre-
      // clear source/draft here so a quick re-open within the same
      // session can render instantly with stale data while a fresh
      // fetch runs in the background.
    },
    closeDialog(s) {
      s.dialogOpen = false;
      s.draft = s.source; // discard unsaved edits on close
      s.draftVacuumEnabled = s.sourceVacuumEnabled;
      s.error = null;
      s.backupNotice = false;
      s.lastRestart = null;
      s.backendRestarting = false;
    },
    requestDimensionCalNavigation(s) {
      s.dimensionCalNavigationRequest += 1;
    },
    clearDimensionCalNavigationRequest(s) {
      s.dimensionCalNavigationRequest = 0;
    },
    setActiveTab(s, a: PayloadAction<SettingsTab>) {
      s.activeTab = a.payload;
    },
    /**
     * Replace the draft with a new JSON tree. Used by the tab editors
     * when an input changes. We accept the whole tree (not a per-tab
     * diff) so the editor can be the source of truth for the
     * post-edit shape — simpler than trying to compose patches on the
     * way out.
     */
    setDraft(s, a: PayloadAction<unknown>) {
      s.draft = a.payload;
    },
    setDraftVacuumEnabled(s, a: PayloadAction<boolean>) {
      s.draftVacuumEnabled = a.payload;
    },
    /** Reset the draft to the last loaded source — "Discard changes". */
    resetDraft(s) {
      s.draft = s.source;
      s.draftVacuumEnabled = s.sourceVacuumEnabled;
    },
    clearError(s) {
      s.error = null;
    },
    setError(s, a: PayloadAction<string>) {
      s.error = a.payload;
    },
    consumeBackupNotice(s) {
      s.backupNotice = false;
    },
    clearLastRestart(s) {
      s.lastRestart = null;
    },
    setBackendRestarting(s, a: PayloadAction<boolean>) {
      s.backendRestarting = a.payload;
    },
  },
  extraReducers: (b) => {
    /* fetch ------------------------------------------------------------ */
    b.addCase(fetchSettingsConfig.pending, (s) => {
      s.loading = true;
      s.error = null;
    });
    b.addCase(fetchSettingsConfig.fulfilled, (s, a) => {
      s.loading = false;
      s.source = normalizeSettingsDwell(a.payload.data);
      s.draft = s.source;
      s.sourceVacuumEnabled = a.payload.vacuum_enabled ?? null;
      s.draftVacuumEnabled = s.sourceVacuumEnabled;
      s.configPath = a.payload.path;
      s.backupPath = a.payload.backup_path;
      s.hasBackup = a.payload.has_backup;
      if (a.payload.backup_created) {
        s.backupNotice = true;
      }
    });
    b.addCase(fetchSettingsConfig.rejected, (s, a) => {
      s.loading = false;
      s.error = a.error.message ?? "failed to load config";
    });

    /* save ------------------------------------------------------------- */
    b.addCase(saveSettingsConfig.pending, (s) => {
      s.saving = true;
      s.error = null;
      s.lastRestart = null;
    });
    b.addCase(saveSettingsConfig.fulfilled, (s, a) => {
      s.saving = false;
      s.lastRestart = a.payload.restart;
      s.backendRestarting = Boolean(a.payload.backend_restart?.scheduled);
      // The save endpoint doesn't echo the saved JSON back (saves a
      // round-trip on a multi-KB blob); promote the draft to source
      // ourselves so the next "discard changes" / dirty check works.
      s.source = normalizeSettingsDwell(s.draft);
      s.draft = s.source;
      s.sourceVacuumEnabled = s.draftVacuumEnabled;
    });
    b.addCase(saveSettingsConfig.rejected, (s, a) => {
      s.saving = false;
      s.error = a.error.message ?? "failed to save config";
    });

    /* restore ---------------------------------------------------------- */
    b.addCase(restoreSettingsConfig.pending, (s) => {
      s.restoring = true;
      s.error = null;
      s.lastRestart = null;
    });
    b.addCase(restoreSettingsConfig.fulfilled, (s, a) => {
      s.restoring = false;
      s.lastRestart = a.payload.restart;
      s.backendRestarting = Boolean(a.payload.backend_restart?.scheduled);
      // The server overwrote the live file with the backup. The
      // component dispatches fetchSettingsConfig() right after the
      // restore thunk resolves, so source/draft reload to the
      // restored values.
    });
    b.addCase(restoreSettingsConfig.rejected, (s, a) => {
      s.restoring = false;
      s.error = a.error.message ?? "failed to restore config";
    });

    /* restart services ------------------------------------------------- */
    b.addCase(restartSettingsServices.pending, (s) => {
      s.saving = true;
      s.error = null;
      s.lastRestart = null;
    });
    b.addCase(restartSettingsServices.fulfilled, (s, a) => {
      s.saving = false;
      s.lastRestart = a.payload.restart;
      s.backendRestarting = Boolean(a.payload.backend_restart?.scheduled);
    });
    b.addCase(restartSettingsServices.rejected, (s, a) => {
      s.saving = false;
      s.error = a.error.message ?? "failed to restart services";
    });
  },
});

export const {
  openDialog,
  closeDialog,
  requestDimensionCalNavigation,
  clearDimensionCalNavigationRequest,
  setActiveTab,
  setDraft,
  setDraftVacuumEnabled,
  resetDraft,
  clearError,
  setError,
  consumeBackupNotice,
  clearLastRestart,
  setBackendRestarting,
} = slice.actions;

export default slice.reducer;

/* -------- path helpers --------------------------------------------------
 *
 * Defensive accessors for the loosely-typed JSON. The tab editors read
 * subtrees via readPath() and write back with writePath(), which
 * produces a new tree with the relevant ancestor chain shallow-cloned
 * so React keyed renders only invalidate the changed branch.
 * --------------------------------------------------------------------- */

/** Read a path like ["Actions", 0, "streamData"] safely. */
export function readPath(root: unknown, path: ReadonlyArray<string | number>): unknown {
  let cur: any = root;
  for (const k of path) {
    if (cur == null) return undefined;
    cur = cur[k as any];
  }
  return cur;
}

/**
 * Immutably replace `root` at `path` with `value`, returning a fresh
 * tree. Each ancestor along the path is shallow-cloned so the
 * unrelated branches keep their object identity.
 */
export function writePath(
  root: unknown,
  path: ReadonlyArray<string | number>,
  value: unknown
): unknown {
  if (path.length === 0) return value;
  const [head, ...rest] = path;
  const cur: any =
    root && typeof root === "object"
      ? root
      : typeof head === "number"
      ? []
      : {};
  const clone: any = Array.isArray(cur) ? [...cur] : { ...cur };
  clone[head as any] = writePath(cur[head as any], rest, value);
  return clone;
}

/**
 * Conventional locations of each tab's editable subtree within
 * streamData.json. Defined here once so the dialog and the slice
 * agree on what "General"/"Raster"/"Vector" actually map to.
 *
 * The default schema looks like:
 *
 *   {
 *     "Glasgow": {...},
 *     "Actions": [
 *       { "streamData": {
 *           "actionData": {
 *             "voltage": 2.5, "frequency": 1000, ... ,
 *             "rasterScan": {...},
 *             "vectorScan": {...},
 *             "pins": {...}, "simulation": {...}
 *           },
 *           "timeout": 60.0
 *         }
 *       },
 *       { "launchUI": {...} }
 *     ],
 *     "LogName": "...", "Verbose": true, "IsProduction": false, ...
 *   }
 *
 * General edits the top-level scalar flags + the basic actionData
 * fields (voltage, beam enable toggles, etc) that aren't raster- or
 * vector-specific. The Raster and Vector tabs edit their respective
 * subtrees verbatim.
 */
export const ACTION_DATA_PATH: ReadonlyArray<string | number> = [
  "Actions",
  0,
  "streamData",
  "actionData",
];

export const RASTER_PATH: ReadonlyArray<string | number> = [
  ...ACTION_DATA_PATH,
  "rasterScan",
];

export const VECTOR_PATH: ReadonlyArray<string | number> = [
  ...ACTION_DATA_PATH,
  "vectorScan",
];

export const PINS_PATH: ReadonlyArray<string | number> = [
  ...ACTION_DATA_PATH,
  "pins",
];

export const SIMULATION_PATH: ReadonlyArray<string | number> = [
  ...ACTION_DATA_PATH,
  "simulation",
];

export const FTP_PATH: ReadonlyArray<string | number> = [
  ...ACTION_DATA_PATH,
  "ftp",
];
