import {useEffect, useRef, useState} from "react";
import {useTranslation} from "../i18n";
import {useAppDispatch, useAppSelector} from "../store";
import {NumberStepperInput} from "./NumberStepperField";
import {guardDecision} from "../store/exposureSlice";
import {guardSettings, guardStorageKey, type GuardConfig, type GuardReport} from "../lib/profileGuard";
import type {ProfileSeries} from "../lib/profileSeries";
import {apiUrl} from "../lib/backendUrl";
import {scanAuthHeaders} from "../lib/authIdentity";

function Thumbnail({data}:{data:string}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(()=>{
    const ctx = ref.current?.getContext("2d");
    if (!ctx) return;
    const image = ctx.createImageData(48,48);
    Array.from(atob(data)).forEach((char,i)=>{
      const v = char.charCodeAt(0);
      image.data.set([v,v,v,255], i*4);
    });
    ctx.putImageData(image,0,0);
  },[data]);
  return <canvas ref={ref} width={48} height={48}/>;
}

type Archive = {createdAt:string; document:{detection:GuardReport; thumbnails:Record<number,string>}};
export function GuardPanel({scope,query,busy,series}:{scope:string;query:string;busy:boolean;series?:ProfileSeries}) {
  const {t} = useTranslation();
  const dispatch = useAppDispatch();
  const frames = useAppSelector(s=>s.exposure.guardFrames);
  const paused = useAppSelector(s=>s.exposure.guardPause === scope);
  const [config,setConfig] = useState(()=>guardSettings(scope));
  const [error,setError] = useState("");
  const [archive,setArchive] = useState<Archive|null>(null);
  const [selected,setSelected] = useState<number>();
  const [action,setAction] = useState<"metal"|"oxide"|"reject"|"">("");
  const live = series?.detection;
  const report = busy || live ? live : archive?.document.detection;
  const thumbnails = live ? frames : archive?.document.thumbnails;
  const candidates = report?.candidates.filter(p=>!report.rejected.includes(p) && p>(report.transitions.at(-1)?.pass ?? 0)) ?? [];
  const pass = selected ?? candidates.at(-1) ?? report?.pass ?? 0;
  useEffect(()=>{setSelected(undefined);setAction("");},[paused,busy]);
  function update(patch:Partial<GuardConfig>) {
    const next = {...config,...patch};
    try {
      window.localStorage.setItem(guardStorageKey(scope),JSON.stringify(next));
      setConfig(next); setError("");
    } catch { setError(t("processing.guard.storage")); }
  }
  async function latest() {
    try {
      const patternKey = JSON.parse(scope)[3];
      const res = await fetch(apiUrl("/api/processing/profile-history/diagnostics?"+query+"&patternKey="+encodeURIComponent(patternKey)),
        {headers:scanAuthHeaders(),cache:"no-store"});
      if (!res.ok) throw new Error();
      const data = await res.json();
      setArchive(data); setError(data ? "" : t("processing.guard.none"));
    } catch { setError(t("processing.guard.read")); }
  }
  const warning = report && report.since >= report.warning;
  const labels = {enabled:t("processing.guard.enabled"),adaptive:t("processing.guard.adaptive"),manual:t("processing.guard.manual"),
    baseline:t("processing.guard.baseline"),warning:t("processing.guard.warning"),flat:t("processing.guard.flat"),
    changing:t("processing.guard.changing"),extension:t("processing.guard.extension")};
  return <section className="profile-guard" data-warn={!!warning || paused}>
    <details>
      <summary>{t("processing.guard.title")} · {config.enabled ? t("processing.guard.enabled") : t("processing.guard.off")}</summary>
      <fieldset disabled={busy}>
        {(["enabled","adaptive","manual"] as const).map(k=><label key={k}>{labels[k]}
          <input type="checkbox" checked={config[k]} onChange={e=>update({[k]:e.target.checked})}/></label>)}
        {(["baseline","warning","flat","changing","extension"] as const).map(k=><div className="profile-guard__setting" key={k}>
          <span>{labels[k]}</span>
          <NumberStepperInput className="profile-gray__endpoint-spinner" ariaLabel={labels[k]}
            inputMode="numeric" min={1} max={10000} value={config[k]} disabled={busy} resetOnBlur
            onValueChange={value=>{
              const v = Number(value);
              if (Number.isInteger(v) && v>=1 && v<=10000) update({[k]:v});
            }} />
        </div>)}
        <small>{t("processing.guard.scope")}</small>
        {!live && <button type="button" className="btn" onClick={latest}>{t("processing.guard.latest")}</button>}
      </fieldset>
    </details>
    {error && <p role="alert">{error}</p>}
    {report && <>
      {archive && !live && <small>{new Date(archive.createdAt).toLocaleString()}</small>}
      <strong role={paused ? "alert" : "status"}>{report.quality ? t(`processing.guard.${report.quality}`) :
        paused || warning ? t(report.changing ? "processing.guard.NO_VALID_TRANSITION" : "processing.guard.NO_STRUCTURE_DETECTED")
        : t("processing.guard.observing")}</strong>
      <div>{t("processing.guard.counts",{valid:report.valid, since:report.since, limit:report.limit,
        transitions:report.transitions.length, candidates:candidates.length})}</div>
      <div>ΔGray {report.variation.toFixed(2)} · {t("processing.customPatterns.profileCorrected")} {report.corrected.toFixed(2)} · ±{report.threshold.toFixed(2)}</div>
      {report.repeated >= 3 && <small>{t("processing.guard.repeated")}</small>}
      {report.transitions.length>0 && <div>{report.transitions.map(d=><span key={d.pass}>#{d.pass} {d.direction} ({d.source}) </span>)}</div>}
      {(paused || warning || report.quality) && <details open={paused}>
        <summary>{t("processing.guard.review")}</summary>
        <select aria-label={t("processing.guard.review")} className="select" value={pass}
          onChange={e=>{setSelected(Number(e.target.value));setAction("");}}>
          {Array.from({length:report.pass+1},(_,i)=><option value={i} key={i}>#{i} {candidates.includes(i) ? "◆" : ""}</option>)}
        </select>
        <div className="profile-guard-frames">{[pass-1,pass,pass+1].filter(p=>p>=0 && p<=report.pass).map(p=>{
          const s = series?.samples[p];
          const image = s?.fixtureImage?.data ?? (s && "image" in s ? s.imageData : undefined);
          return <div key={p}>{thumbnails?.[p] ? <Thumbnail data={thumbnails[p]}/> : image ? <img src={image} alt=""/> : "—"}
            <small>#{p} {s?.grayLevel?.toFixed(1)}</small></div>;
        })}</div>
        {paused && report.config.manual && candidates.includes(pass) && <select className="select" value={action}
          aria-label={t("processing.guard.manual")} onChange={e=>setAction(e.target.value as typeof action)}>
          <option value="">{t("processing.guard.unresolved")}</option>
          <option value="reject">{t("processing.guard.reject")}</option>
          <option value="metal">Oxide → Metal</option><option value="oxide">Metal → Oxide</option>
        </select>}
      </details>}
      {paused && <>
        <p>{t("processing.guard.advice")}</p>
        <button className="btn btn--primary profile-guard-continue" type="button" onClick={()=>{
          if ((action === "metal" || action === "oxide") && !window.confirm(t("processing.guard.mark",{pass}))) return;
          dispatch(guardDecision(action ? {action,pass} : undefined));
        }}>{t("processing.guard.continue",{count:report.config.extension})}</button>
      </>}
    </>}
  </section>;
}
