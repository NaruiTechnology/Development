import { useEffect, useState } from "react";
import { useTranslation } from "../i18n";
import { scanAuthHeaders } from "../lib/authIdentity";
import { apiUrl } from "../lib/backendUrl";
import { smhIssue, smhPath, type SmhOperation } from "../lib/smhCalibration";
import { useAppDispatch } from "../store";
import { readPath, setDraft, writePath } from "../store/settingsSlice";

type Equipment = { id: number; name: string; serial_number?: string };
export function SmhCalibration({draft, source, locked, dirty, confirm}: {
  draft: unknown; source: unknown; locked: boolean; dirty: boolean; confirm: (op: SmhOperation) => void;
}) {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const smh = readPath(draft, smhPath);
  const bound = readPath(smh, ["equipment_id"]);
  const [selected, select] = useState<number>();
  const [rows, setRows] = useState<Equipment[]>();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState(false);
  const id = typeof bound === "number" ? bound : selected;
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setRows(undefined);
    setError(false);
    fetch(apiUrl("/api/admin/iobeam/equipment"), {headers: scanAuthHeaders(), cache: "no-store", signal: controller.signal})
      .then(async r => {
        if (!r.ok) throw Error();
        const data = await r.json();
        setRows(data.equipment.filter((row: Equipment) => Number.isSafeInteger(row.id) && row.id > 0));
      }).catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [open]);
  if (!smh || typeof smh !== "object") return null;
  const changed = readPath(source, smhPath) !== smh;
  const issue = smhIssue({...smh, equipment_id: id});
  const validId = id && rows?.some(row => row.id === id);
  const field = (label: string, ...path: (string | number)[]) => {
    const value = readPath(smh, path);
    return <label key={path.join(".")} className="field">{label}
      <input className="input" type="number" step={path[0] === "generatorDacRanges" ? 1 : "any"}
        value={typeof value === "number" ? value : ""}
        onChange={event => {
          const updated = writePath(smh, path, event.target.value === "" ? null : event.target.valueAsNumber);
          dispatch(setDraft(writePath(draft, smhPath, writePath(updated, ["equipment_id"], id))));
        }} />
    </label>;
  };
  return <details className="smh-panel" open={open} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{t("smh.title")} · {issue ? t("smh.pending") : t("smh.complete")}</summary>
    <p className="settings-form__hint">{t("smh.help")}</p>
    <label className="field">{t("smh.equipment")}
      <select className="select" value={id ?? ""} disabled={locked || typeof bound === "number" || !rows?.length}
        onChange={e => select(Number(e.target.value) || undefined)}>
        <option value="">{t("smh.choose")}</option>
        {id && !validId ? <option value={id}>#{id}</option> : null}
        {rows?.map(row => <option key={row.id} value={row.id}>#{row.id} · {row.name} {row.serial_number}</option>)}
      </select>
    </label>
    {(error || (rows && (!rows.length || (id && !validId)))) && <p role="alert">{t("smh.unavailable")}</p>}
    <fieldset disabled={locked || !validId}>
      <div className="field-row">
        {field(t("smh.mix"), "mixCoefficient")}
        {field(t("smh.scale"), "voltageEnvelope", "slaveScale")}
      </div>
      {["x", "y"].map(axis => <div key={axis} className="smh-grid">
        {["low", "high"].map((key,i) => field(axis.toUpperCase()+" "+t(key === "low" ? "smh.low" : "smh.high"), "generatorDacRanges", axis, i))}
        {[0,1].map(i => field(axis.toUpperCase()+" "+t(i ? "smh.vHigh" : "smh.vLow"), "voltageEnvelope", "generatorVoltsAtDacLimits", axis, i))}
      </div>)}
      <div className="smh-grid">{["vox","voy","va","vb"].map(key =>
        field(key+" "+t("smh.limit"), "voltageEnvelope","offsetLimitsVolts",key))}</div>
      <div className="field-row">
        {field(t("smh.master"), "voltageEnvelope", "masterPlateLimitVolts")}
        {field(t("smh.slave"), "voltageEnvelope", "slavePlateLimitVolts")}
      </div>
    </fieldset>
    <p role="status" className="settings-form__hint">{issue ? t(`smh.${issue}`) : t("smh.ready")}</p>
    <div className="field-row">
      <button type="button" className="btn" disabled={locked || dirty || !validId || !!issue}
        onClick={() => confirm({operation:"save", id:id!})}>{t("smh.save")}</button>
      <button type="button" className="btn" disabled={locked || dirty || !validId}
        onClick={() => confirm({operation:"restore", id:id!})}>{t("smh.restore")}</button>
    </div>
    {changed && <button type="button" disabled={locked} className="btn btn--ghost"
      onClick={() => {
        const reverted = writePath(draft, smhPath, readPath(source, smhPath));
        dispatch(setDraft(JSON.stringify(reverted) === JSON.stringify(source) ? source : reverted));
      }}>{t("smh.discard")}</button>}
  </details>;
}
