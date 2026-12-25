import { useCallback, useEffect, useMemo, useState } from "react";
import { AgGridReact } from "ag-grid-react";
import type { ColDef, ICellRendererParams } from "ag-grid-community";
import { confirmProfileSave } from "../lib/profileGray";
import { useTranslation } from "../i18n";
import { adminGridTheme } from "../lib/agGridTheme";
import { profileAdminApi, type ProfileRow, type ProfileVersion } from "../lib/profileAdminApi";
import { TECHNICAL_NODES } from "../lib/technicalNodeDefaults";
import { Icon } from "./Icon";

interface Editor {
  original?: ProfileVersion;
  equipmentId: number | null;
  technologyNode: string;
  json: string;
}

interface GridActions {
  edit(row: ProfileRow): void;
  remove(row: ProfileRow): void;
}

function ProfileActions({data, context}: ICellRendererParams<ProfileRow, unknown, GridActions>) {
  const {t} = useTranslation();
  if (!data) return null;
  return <div className="settings-admin-table__actions">
    <button type="button" className="modal__close" onClick={() => context.edit(data)}
      aria-label={t("settings.admin.profileData.edit")} title={t("settings.admin.profileData.edit")}>
      <Icon name="edit" tone="accent" />
    </button>
    <button type="button" className="modal__close" onClick={() => context.remove(data)}
      aria-label={t("settings.admin.profileData.delete")} title={t("settings.admin.profileData.delete")}>
      <Icon name="trash" tone="danger" />
    </button>
  </div>;
}

export function ProfileDataGrid() {
  const {t} = useTranslation();
  const [data, setData] = useState<Awaited<ReturnType<typeof profileAdminApi.list>>>({profiles: [], equipment: []});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [editor, setEditor] = useState<Editor | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ProfileRow | null>(null);
  const equipment = data.equipment.find(item => item.id === editor?.equipmentId);
  const title = t("settings.admin.profileData.title");

  const run = useCallback(async (operation: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try { await operation(); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }, []);
  const reload = useCallback(async () => setData(await profileAdminApi.list()), []);
  useEffect(() => { void run(reload); }, [run, reload]);

  const columns = useMemo<ColDef<ProfileRow>[]>(() => [
    {field: "region", headerName: t("scan.region.label"), minWidth: 130, flex: 1},
    {field: "equipmentName", headerName: t("scan.equipment.label"), minWidth: 150, flex: 1},
    {field: "technologyNode", headerName: t("processing.technicalNode.label"), width: 116},
    {field: "sampleCount", headerName: t("settings.admin.profileData.samples"), width: 100},
    {field: "updatedAt", headerName: t("settings.admin.profileData.updated"), width: 185,
      valueFormatter: ({value}) => value ? new Date(value).toLocaleString() : ""},
    {colId: "actions", headerName: t("settings.admin.customPatterns.actions"), width: 100,
      pinned: "right", sortable: false, filter: false, cellRenderer: ProfileActions},
  ], [t]);

  const actions: GridActions = {
    edit: row => {
      if (busy) return;
      void run(async () => {
        const {document, revision} = await profileAdminApi.detail(row);
        setEditor({original: {...row, revision}, equipmentId: row.equipmentId,
          technologyNode: row.technologyNode, json: JSON.stringify(document, null, 2)});
      });
    },
    remove: row => { if (!busy) { setError(""); setDeleteTarget(row); } },
  };
  const closeEditor = () => { if (!busy) { setEditor(null); setError(""); } };
  const closeDelete = () => { if (!busy) { setDeleteTarget(null); setError(""); } };
  const save = () => {
    if (!editor || !equipment || busy) return;
    void run(async () => {
      let document: unknown;
      try { document = JSON.parse(editor.json); }
      catch { throw new Error(t("settings.admin.profileData.invalidJson")); }
      if (!confirmProfileSave(document, (missing, total) =>
        t("processing.customPatterns.profileMissingConfirm", {missing, total}))) return;
      await profileAdminApi.save({
        region: equipment.region, equipmentId: equipment.id, technologyNode: editor.technologyNode.trim(),
      }, document, editor.original);
      setEditor(null);
      await reload();
    });
  };
  const remove = () => {
    if (!deleteTarget || busy) return;
    const target = deleteTarget;
    void run(async () => {
      try {
        await profileAdminApi.remove(target);
      } catch (error) {
        // A stale grid can submit a revision for a profile that was already
        // deleted in another database session. Refresh before reporting it.
        const latest = await profileAdminApi.list().catch(() => null);
        if (latest) {
          setData(latest);
          const current = latest.profiles.find(profile => profile.region === target.region &&
            profile.equipmentId === target.equipmentId && profile.technologyNode === target.technologyNode);
          if (!current) {
            setDeleteTarget(null);
            return;
          }
          setDeleteTarget(current);
        }
        throw error;
      }
      setDeleteTarget(null);
      await reload();
    });
  };
  const errorMessage = error && <p className="patterns-card__status patterns-card__status--error" role="alert">{error}</p>;

  return <section aria-label={title}>
    <div className="settings-form__group-row">
      <h4 className="settings-form__group">{title}</h4>
      <div className="settings-admin-table__actions">
        <button type="button" className="btn" disabled={busy} onClick={() => void run(reload)}>
          <Icon name="refresh" /> {t("settings.admin.profileData.refresh")}
        </button>
        <button type="button" className="btn btn--primary" disabled={busy || data.equipment.length === 0}
          onClick={() => {
            setError("");
            setEditor({equipmentId: null, technologyNode: "", json: '{\n  "samples": []\n}'});
          }}><Icon name="plus" /> {t("settings.admin.profileData.add")}</button>
      </div>
    </div>
    {!editor && !deleteTarget && errorMessage}
    <div className="settings-admin-table-wrap profile-data-grid" aria-busy={busy}>
      <AgGridReact<ProfileRow> theme={adminGridTheme} columnDefs={columns} rowData={data.profiles} context={actions}
        defaultColDef={{filter: true}} loading={busy} pagination paginationPageSize={25}
        paginationPageSizeSelector={false} overlayNoRowsTemplate={t("settings.admin.profileData.empty")}
        getRowId={({data: row}) => JSON.stringify([row.region, row.equipmentId, row.technologyNode])} />
    </div>

    {editor && <div className="equipment-edit-backdrop" role="presentation" onMouseDown={event => {
      if (event.target === event.currentTarget) closeEditor();
    }}>
      <form className="modal profile-data-editor" role="dialog" aria-modal="true" aria-labelledby="profile-data-editor-title"
        onSubmit={event => { event.preventDefault(); save(); }}>
        <div className="modal__header">
          <div className="modal__title" id="profile-data-editor-title">
            {t(editor.original ? "settings.admin.profileData.edit" : "settings.admin.profileData.add")}
          </div>
          <button type="button" className="modal__close" disabled={busy} onClick={closeEditor} aria-label={t("help.close")}>
            <Icon name="x" />
          </button>
        </div>
        <div className="modal__body profile-data-editor__body">
          {errorMessage}
          <div className="field-row">
            <label className="field">{t("scan.equipment.label")}
              <select className="select" required disabled={busy} value={editor.equipmentId ?? ""}
                onChange={event => setEditor({...editor, equipmentId: Number(event.target.value) || null})}>
                <option value="" />
                {data.equipment.map(item => <option key={item.id} value={item.id}>
                  {item.name} · {item.region} (#{item.id})
                </option>)}
              </select>
            </label>
            <label className="field">{t("processing.technicalNode.label")}
              <input className="input" list="profile-data-node-options" required maxLength={2000} disabled={busy}
                value={editor.technologyNode} onChange={event => setEditor({...editor, technologyNode: event.target.value})} />
              <datalist id="profile-data-node-options">
                {TECHNICAL_NODES.map(node => <option key={node} value={node} />)}
              </datalist>
            </label>
          </div>
          <label className="field">{t("settings.admin.profileData.import")}
            <input type="file" accept=".json,application/json" disabled={busy} onChange={event => {
              const file = event.target.files?.[0];
              if (file) void run(async () => {
                const json = await file.text();
                setEditor({...editor, json});
              });
            }} />
          </label>
          <label className="field">{t("settings.admin.profileData.document")}
            <textarea className="input profile-data-editor__json" spellCheck={false} required disabled={busy}
              value={editor.json} onChange={event => setEditor({...editor, json: event.target.value})} />
          </label>
        </div>
        <div className="modal__footer">
          <button type="button" className="btn btn--cancel" disabled={busy} onClick={closeEditor}>
            <Icon name="x" /> {t("settings.admin.customPatterns.cancel")}
          </button>
          <button type="submit" className="btn btn--primary" disabled={busy || !equipment || !editor.technologyNode.trim()}>
            <Icon name="save" /> {t("settings.admin.customPatterns.save")}
          </button>
        </div>
      </form>
    </div>}

    {deleteTarget && <div className="equipment-edit-backdrop" role="presentation">
      <div className="modal custom-pattern-delete-dialog profile-data-delete-dialog" role="alertdialog" aria-modal="true" aria-labelledby="profile-data-delete-title">
        <div className="modal__header"><div className="modal__title" id="profile-data-delete-title">
          {t("settings.admin.profileData.delete")}
        </div></div>
        <div className="modal__body">
          {errorMessage}
          {t("settings.admin.profileData.deleteConfirm", {
            region: deleteTarget.region, equipment: deleteTarget.equipmentName, node: deleteTarget.technologyNode,
          })}
        </div>
        <div className="modal__footer profile-data-delete-dialog__footer">
          <button type="button" className="btn profile-data-delete-dialog__cancel" disabled={busy} onClick={closeDelete}>
            <Icon name="x" /> {t("settings.admin.customPatterns.cancel")}
          </button>
          <button type="button" className="btn profile-data-delete-dialog__confirm" disabled={busy} onClick={remove}>
            <Icon name="trash" /> {t("settings.admin.customPatterns.delete")}
          </button>
        </div>
      </div>
    </div>}
  </section>;
}
