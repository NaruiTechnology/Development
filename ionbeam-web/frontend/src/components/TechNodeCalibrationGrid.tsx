import { Icon } from "./Icon";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { AgGridReact } from "ag-grid-react";
import type { ColDef, ICellRendererParams } from "ag-grid-community";
import { useTranslation } from "../i18n";
import { adminGridTheme } from "../lib/agGridTheme";
import { calibrations, withCalibrationProgress, type CalibrationRow } from "../lib/techNodeCalibration";
import { LoadingSpinner } from "./LoadingSpinner";

export function TechNodeCalibrationGrid() {
  const {t} = useTranslation();
  const [rows, setRows] = useState<CalibrationRow[]>([]);
  const [editor, setEditor] = useState<{row: CalibrationRow; json: string}>();
  const [pendingDelete, setPendingDelete] = useState<CalibrationRow>();
  const deleteDialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  useEffect(() => {
    const dialog = deleteDialog.current;
    if (!pendingDelete || !dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, [pendingDelete]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const run = useCallback(async (operation?: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      if (operation) {
        await operation();
        setEditor(undefined);
        setPendingDelete(undefined);
      }
      setRows(await calibrations.list());
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }, []);
  useEffect(() => { void run(); }, [run]);
  const columns = useMemo<ColDef<CalibrationRow>[]>(() => [
    {field: "document.node", headerName: t("processing.technicalNode.label"), width: 130},
    {field: "document.corner", headerName: t("techCal.corner"), flex: 1, minWidth: 140},
    {headerName: "Vias", valueGetter: p => Object.keys(p.data?.document.vias ?? {}).length, width: 95},
    {headerName: "DummyM", valueGetter: p => Object.keys(p.data?.document.dummy ?? {}).length, width: 110},
    {field: "updatedAt", headerName: t("settings.admin.profileData.updated"), width: 200,
      valueFormatter: p => new Date(p.value).toLocaleString()},
    {colId: "actions", headerName: t("settings.admin.customPatterns.actions"), pinned: "right",
      width: 225, sortable: false, filter: false, cellRenderer: ({data}: ICellRendererParams<CalibrationRow>) =>
        data && <div className="settings-admin-table__actions">
          <button type="button" className="btn" disabled={busy} onClick={() => {
            setError("");
            setEditor({row: data, json: JSON.stringify(data.document, null, 2)});
          }}><Icon name="edit" />{t("techCal.edit")}</button>
          <button type="button" className="btn btn--warn" disabled={busy} onClick={() => {
            setError("");
            setPendingDelete(data);
          }}><Icon name="trash" />{t("settings.admin.customPatterns.delete")}</button>
        </div>},
  ], [busy, t]);
  const cancelDelete = () => {
    if (busy) return;
    setError("");
    setPendingDelete(undefined);
  };
  const alert = error && <p role="alert" className="profile-integrity__error">{error}</p>;
  return <section aria-label="TechNodeCalibration">
    <div className="settings-form__group-row">
      <h4 className="settings-form__group">TechNodeCalibration</h4>
      <button className="btn" type="button" disabled={busy} onClick={() => void run()}>
        <Icon name="refresh" />{t("settings.admin.profileData.refresh")}
      </button>
    </div>
    {!editor && !pendingDelete && alert}
    <div className="settings-admin-table-wrap profile-data-grid">
      <AgGridReact<CalibrationRow> theme={adminGridTheme} columnDefs={columns} rowData={rows}
        defaultColDef={{filter: true}} loading={busy} pagination paginationPageSize={25}
        paginationPageSizeSelector={false} getRowId={p => p.data.revision} />
    </div>
    {pendingDelete && <dialog className="modal calibration-save" ref={deleteDialog}
      role="alertdialog" aria-labelledby={titleId} aria-describedby={descriptionId}
      onCancel={event => { event.preventDefault(); cancelDelete(); }}>
      <div className="modal__header">
        <div id={titleId} className="modal__title">
          <Icon name="alertTriangle" tone="warn" /> {t("techCal.deleteTitle")}
        </div>
        <button type="button" className="modal__close" aria-label={t("help.close")}
          disabled={busy} onClick={cancelDelete}><Icon name="x" /></button>
      </div>
      <div className="modal__body">
        <strong id={descriptionId}>{t("techCal.delete", {
          node: pendingDelete.document.node, corner: pendingDelete.document.corner,
        })}</strong>
        <span>{t("techCal.irreversible")}</span>
        {alert}
      </div>
      <div className="calibration-save__footer">
        <button type="button" autoFocus className="btn" disabled={busy} onClick={cancelDelete}>
          <Icon name="x" />{t("settings.admin.customPatterns.cancel")}
        </button>
        <button type="button" className="btn btn--danger calibration-submit" disabled={busy}
          aria-busy={busy} onClick={() => {
            if (!busy) void run(() => withCalibrationProgress(() => calibrations.remove(pendingDelete)));
          }}>
          {busy ? <LoadingSpinner inline size={20} ariaLabel={t("techCal.deleting")} /> : <Icon name="trash" />}
          {t(busy ? "techCal.deleting" : "settings.admin.customPatterns.delete")}
        </button>
      </div>
    </dialog>}
    {editor && <div className="equipment-edit-backdrop">
      <form className="modal profile-data-editor" role="dialog" aria-modal="true" aria-label="TechNodeCalibration"
        onSubmit={event => {
          event.preventDefault();
          if (!busy) void run(async () => {
            let document;
            try { document = JSON.parse(editor.json); }
            catch { throw new Error(t("settings.admin.profileData.invalidJson")); }
            await withCalibrationProgress(() => calibrations.save(document, editor.row));
          });
        }}>
        <div className="modal__header"><h3 className="modal__title">
          {t("techCal.edit")} · {editor.row.document.node} / {editor.row.document.corner}
        </h3></div>
        <div className="modal__body profile-data-editor__body">
          {alert}
          <textarea className="input profile-data-editor__json" aria-label="TechNodeCalibration JSON"
            rows={20} required disabled={busy} spellCheck={false} value={editor.json}
            onChange={e => setEditor({...editor, json: e.currentTarget.value})} />
        </div>
        <div className="modal__footer">
          <button type="button" className="btn" disabled={busy} onClick={() => {setEditor(undefined); setError("");}}>
            <Icon name="x" />{t("settings.admin.customPatterns.cancel")}
          </button>
          <button type="submit" className="btn btn--primary calibration-submit" aria-busy={busy} disabled={busy}>
            <span hidden={!busy}><LoadingSpinner inline size={20} ariaLabel={t("settings.admin.customPatterns.saving")} /></span>
            {!busy && <Icon name="save" />}
            {t(busy ? "settings.admin.customPatterns.saving" : "settings.admin.customPatterns.save")}
          </button>
        </div>
      </form>
    </div>}
  </section>;
}
