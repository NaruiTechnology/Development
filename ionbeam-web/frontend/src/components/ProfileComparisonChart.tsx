import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { apiUrl } from "../lib/backendUrl";
import { selectedEquipmentId, selectedEquipmentRegion } from "../lib/adminActivity";
import { scanAuthHeaders } from "../lib/authIdentity";
import { useTranslation } from "../i18n";
import { nominalDepthPerPassNM } from "../lib/patternExposure";
import { firstOxideLayerDefaultNM } from "../lib/technicalNodeDefaults";
import { profileRegionalTransition, profileStepResponse, profileTransitionEvidence,
  type ProfileSample, type ProfileTransitionEvidence, type ProfileTransitionKind } from "../lib/profileGray";
import { profileSeriesKey, subscribeProfileEquipment } from "../lib/profileScope";
import { useAppSelector } from "../store";
import { buildProfileSeries, exposureBusy, type ProfileDocument } from "../store/exposureSlice";
import { Icon } from "./Icon";
import { NumberStepperInput } from "./NumberStepperField";

const PLOT_WINDOW = 120;
const NO_SAMPLES: ProfileSample[] = [];

export function ProfileComparisonChart({patternKey}: {patternKey: string}) {
  const equipmentId = useSyncExternalStore(subscribeProfileEquipment, selectedEquipmentId);
  const region = useSyncExternalStore(subscribeProfileEquipment, selectedEquipmentRegion);
  const scopeKey = profileSeriesKey(patternKey, region, equipmentId);
  return <ProfileChart key={scopeKey} {...{patternKey, equipmentId, region, scopeKey}} />;
}

function ProfileChart({patternKey, equipmentId, region, scopeKey}: {
  patternKey: string; equipmentId: number | null; region: string; scopeKey: string;
}) {
  const {t, fmt} = useTranslation();
  const liveSeries = useAppSelector(s => s.exposure.profileSeries[scopeKey]);
  const latestLiveFrame = useAppSelector(s => s.image.exposureViewFrames.find(frame => frame.key === patternKey));
  const busy = useAppSelector(s => exposureBusy(s.exposure.phase));
  const [savedSeries, setSavedSeries] = useState<ReturnType<typeof buildProfileSeries> | null>(null);
  const [savedAvailable, setSavedAvailable] = useState(false);
  const liveSamples = liveSeries?.samples ?? NO_SAMPLES;
  const liveImageCanvas = useRef<HTMLCanvasElement | null>(null);
  const savedSamples = savedSeries?.samples ?? NO_SAMPLES;
  const hasLiveSamples = liveSamples.length > 0;
  const series = savedSeries ?? liveSeries;
  const allSamples = series?.samples ?? NO_SAMPLES;
  const candidates = series?.candidates;
  const candidatesByPass = useMemo(() => new Map(candidates?.map(candidate => [candidate.pass, candidate])), [candidates]);
  const {instances, materials, lensLookup} = useAppSelector(s => s.processing);
  const [enteredFirstDepth, setFirstDepth] = useState<string | null>(series?.replayDepth?.first ?? null);
  const [enteredDepthStep, setDepthStep] = useState<string | null>(series?.replayDepth?.step ?? null);
  const [windowEnd, setWindowEnd] = useState<number | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{text: string; error?: true} | null>(null);
  const hasScope = equipmentId !== null && region !== "";
  useEffect(() => {
    const canvas = liveImageCanvas.current;
    const frame = latestLiveFrame;
    if (!canvas || !frame) return;
    canvas.width = frame.resolution;
    canvas.height = frame.resolution;
    const context = canvas.getContext("2d");
    if (!context) return;
    const image = context.createImageData(frame.resolution, frame.resolution);
    for (let index = 0; index < frame.pixels.length; index++) {
      const gray = frame.pixels[index] >>> 8;
      const offset = index * 4;
      image.data[offset] = image.data[offset + 1] = image.data[offset + 2] = gray;
      image.data[offset + 3] = 255;
    }
    context.putImageData(image, 0, 0);
  }, [latestLiveFrame]);
  const query = new URLSearchParams({equipmentId: String(equipmentId), region, patternKey});
  const endpoint = apiUrl(`/api/processing/profile-history?${query}`);
  useEffect(() => {
    if (!hasScope) return;
    let activeRequest: AbortController | undefined;
    const loadSavedProfile = async () => {
      activeRequest?.abort();
      const controller = new AbortController();
      activeRequest = controller;
      try {
        const response = await fetch(endpoint, {
          cache: "no-store", headers: scanAuthHeaders(), signal: controller.signal,
        });
        if (!response.ok) {
          const body = await response.json().catch(() => null);
          throw new Error(body?.error || response.statusText || `HTTP ${response.status}`);
        }
        const {document: saved} = await response.json() as {document: ProfileDocument | null};
        if (controller.signal.aborted) return;
        const available = Array.isArray(saved?.samples) && saved.samples.length > 0;
        setSavedAvailable(available);
        if (available && saved) {
          setSavedSeries(buildProfileSeries(saved));
          setFirstDepth(saved.replayDepth?.first ?? null);
          setDepthStep(saved.replayDepth?.step ?? null);
        }
      } catch (error) {
        if (!controller.signal.aborted) setMessage({text: t("processing.customPatterns.profileDbError", {
          error: error instanceof Error ? error.message : String(error),
        }), error: true});
      }
    };
    const checkSavedAvailability = async () => {
      try {
        const response = await fetch(`${endpoint}&available=1`, {
          cache: "no-store", headers: scanAuthHeaders(),
        });
        const available = response.ok && (await response.json()).available === true;
        setSavedAvailable(available);
      } catch {
        setSavedAvailable(false);
      }
    };
    void loadSavedProfile();
    window.addEventListener("focus", checkSavedAvailability);
    return () => {
      window.removeEventListener("focus", checkSavedAvailability);
      activeRequest?.abort();
    };
  }, [endpoint, hasScope, t]);
  useEffect(() => {
    if (allSamples.length === 0) setWindowEnd(null);
  }, [allSamples.length]);
  const end = Math.min(windowEnd ?? allSamples.length, allSamples.length);
  const start = Math.max(0, end - PLOT_WINDOW);
  const samples = allSamples.slice(start, end);
  const savedWindowEnd = windowEnd === null || !allSamples.length ? savedSamples.length :
    Math.min(savedSamples.length, Math.round(end / allSamples.length * savedSamples.length));
  const savedPlotSamples = savedSamples.slice(Math.max(0, savedWindowEnd - PLOT_WINDOW), savedWindowEnd);
  const livePlotStart = savedSeries ? Math.max(0, liveSamples.length - PLOT_WINDOW) : start;
  const livePlotEnd = savedSeries ? liveSamples.length : end;
  const livePlotSamples = liveSamples.slice(livePlotStart, livePlotEnd);
  const liveCandidatesByPass = useMemo(() => new Map(liveSeries?.candidates?.map(candidate =>
    [candidate.pass, candidate])), [liveSeries?.candidates]);
  const replay = allSamples.length > 0 && "image" in allSamples[0];
  const profile = instances[patternKey];
  const technicalNode = profile?.typeKey === "stairCut" ? profile.stairRecipeNode : profile?.technicalNode;
  const firstDepth = enteredFirstDepth ?? String(firstOxideLayerDefaultNM(technicalNode));
  const startDepth = firstDepth.trim() && Number.isFinite(Number(firstDepth)) && Number(firstDepth) >= 0
    ? Number(firstDepth) : null;
  const rate = materials.find(material => material.name === profile?.material)?.removalRateUM3PerNC;
  const recipeStep = replay && profile && lensLookup ?
    nominalDepthPerPassNM(profile.parameters, lensLookup, Number(rate ?? profile.parameters.removalRate)) : null;
  const usingRecipe = startDepth !== null && enteredDepthStep === null && recipeStep !== null;
  const depthStep = enteredDepthStep ?? (usingRecipe ? String(recipeStep) : "");
  const depthNM = (sample?: ProfileSample) => {
    if (!sample) return null;
    if ("pass" in sample) return sample.estimatedDepthNM ?? null;
    if (sample.recordedDepthNM != null) return sample.recordedDepthNM;
    if (startDepth === null || sample.replayIndex === 0) return startDepth;
    if (!depthStep.trim()) return null;
    const estimated = startDepth + sample.replayIndex * Number(depthStep);
    return Number.isFinite(estimated) && estimated >= 0 ? estimated : null;
  };
  const label = (sample: {image: string} | {pass: number}) => "image" in sample ? sample.image :
    t("processing.customPatterns.profilePass", {pass: sample.pass});
  const sampleId = (sample: {replayIndex: number} | {pass: number}) =>
    fmt("replayIndex" in sample ? sample.replayIndex + 1 : sample.pass, {useGrouping: false});
  const plottedRows = samples.map((sample, plotIndex) => {
    const index = start + plotIndex;
    const candidate = "pass" in sample ? candidatesByPass.get(sample.pass) : undefined;
    const previous = allSamples[index - 1];
    return {
      ...sample,
      transition: "image" in sample ? profileTransitionEvidence(allSamples, index) : candidate?.transition ?? null,
      previousGrayLevel: candidate?.previousGrayLevel ?? previous?.grayLevel ?? null,
      previousContrastJump: candidate?.previousContrastJump ?? previous?.contrastJump ?? null,
      previousDepthNM: candidate?.previousDepthNM ?? depthNM(previous),
      depth: depthNM(sample),
    };
  });
  const markerIndices = plottedRows.flatMap((row, index) => row.transition ? [index] : []);
  const transitionRows = replay ? plottedRows.filter(row => row.transition) :
    candidates?.map(row => ({...row, depth: row.estimatedDepthNM})) ?? [];
  const markerGap = Math.min(Infinity, ...markerIndices.slice(1).map((index, i) => index - markerIndices[i]));
  // Give adjacent labels enough space at production pass counts.
  const plotWidth = Math.max(320, 84 + 46 * (samples.length - 1) / markerGap);
  const plotEnd = plotWidth - 42;
  const range = Math.max(1, ...samples.map(sample =>
    Math.max(Math.abs(sample.contrastJump ?? 0), sample.referenceThreshold ?? 0)),
  ...savedPlotSamples.map(sample => Math.max(Math.abs(sample.contrastJump ?? 0), sample.referenceThreshold ?? 0)),
  ...livePlotSamples.map(sample => Math.max(Math.abs(sample.contrastJump ?? 0), sample.referenceThreshold ?? 0)));
  const x = (index: number) => samples.length === 1 ? 177 : 42 + (plotEnd - 42) * index / (samples.length - 1);
  const y = (counts: number) => 58 - 46 * counts / range;
  const tickCount = Math.min(samples.length, 11);
  const frameTicks = Array.from({length: tickCount}, (_, index) =>
    Math.round(index * (samples.length - 1) / Math.max(1, tickCount - 1)));
  const trace = (read: (sample: ProfileSample) => number | null, position = y) => {
    let continuous = false;
    return samples.map((sample, index) => {
      const value = read(sample);
      const command = continuous ? "L" : "M";
      continuous = value !== null;
      return value === null ? "" : `${command}${x(index)} ${position(value)}`;
    }).join(" ");
  };
  const savedTrace = (read: (sample: ProfileSample) => number | null, position = y) => {
    let continuous = false;
    return savedPlotSamples.map((sample, index) => {
      const value = read(sample);
      const command = continuous ? "L" : "M";
      continuous = value !== null;
      const sampleX = savedPlotSamples.length === 1 ? 177 :
        42 + (plotEnd - 42) * index / (savedPlotSamples.length - 1);
      return value === null ? "" : `${command}${sampleX} ${position(value)}`;
    }).join(" ");
  };
  const liveTrace = (read: (sample: ProfileSample) => number | null, position = y) => {
    let continuous = false;
    return livePlotSamples.map((sample, index) => {
      const value = read(sample);
      const command = continuous ? "L" : "M";
      continuous = value !== null;
      // The current run can be shorter than the saved reference. Overlay each
      // series' latest window across the same chart width so live data remains
      // visible while the saved plot is loaded.
      const plotIndex = livePlotSamples.length <= 1 || samples.length <= 1 ? 0 :
        index * (samples.length - 1) / (livePlotSamples.length - 1);
      return value === null ? "" : `${command}${x(plotIndex)} ${position(value)}`;
    }).join(" ");
  };
  const number = (value: number | null) => value === null ? "—" :
    fmt(Math.abs(value) < 0.05 ? 0 : value, {maximumFractionDigits: 1});
  const formatDepth = (value: number | null) => value === null ? "—" : fmt(value, {maximumFractionDigits: 3});
  const depthInterval = (first: number, second: number) => ({
    start: formatDepth(Math.min(first, second)), end: formatDepth(Math.max(first, second)),
  });
  const lastTransition = markerIndices.at(-1);
  const latest = lastTransition === undefined ? undefined : plottedRows[lastTransition];
  const beforeDepth = latest?.previousDepthNM ?? null;
  const afterDepth = latest?.depth ?? null;
  const regional = lastTransition !== undefined && latest?.transition?.kind === "regional"
    ? profileRegionalTransition(allSamples, start + lastTransition) : null;
  const step = regional || lastTransition === undefined ? null : profileStepResponse(allSamples, start + lastTransition);
  const markerLabel = (transition: ProfileTransitionKind) => {
    switch (transition) {
      case "regional": return t("processing.customPatterns.profileRegionalBoundary");
      case "persistent": return t("processing.customPatterns.profilePersistentJump");
      default: return t("processing.customPatterns.profileTransition");
    }
  };
  const markerClass = (transition: ProfileTransitionKind) => transition === "regional"
    ? "profile-gray__marker profile-gray__marker--regional" : "profile-gray__marker";
  const evidenceLabel = ({confirmed, score}: ProfileTransitionEvidence) => t(confirmed
    ? "processing.customPatterns.profileConfirmedScore" : "processing.customPatterns.profileProvisionalScore",
    {score: number(score)});
  const transitionMarkers = plottedRows.map((row, index) => {
    const {transition, contrastJump} = row;
    if (!transition || contrastJump === null) return null;
    const pointY = y(contrastJump);
    return <g key={label(row)} className={`${markerClass(transition.kind)}${savedSeries ? " profile-gray__saved-marker" : ""}`}
      data-confirmed={transition.confirmed}>
      <title>{`${label(row)} · ${markerLabel(transition.kind)} · ${evidenceLabel(transition)}\n${t(
        "processing.customPatterns.profileMarkerMeasurements",
        {grayBefore: number(row.previousGrayLevel), grayAfter: number(row.grayLevel),
          jumpBefore: number(row.previousContrastJump), jumpAfter: number(row.contrastJump),
          depthBefore: formatDepth(row.previousDepthNM), depthAfter: formatDepth(row.depth)},
      )}`}</title>
      <path d={`M${x(index)} 12V104`} />
      <circle cx={x(index)} cy={pointY} r={3} />
      <text className="profile-gray__marker-values" x={x(index)} y={pointY < 27 ? pointY + 14 : pointY - 8}
        textAnchor="middle">{number(row.previousGrayLevel)} → {number(row.grayLevel)}</text>
    </g>;
  });
  const liveTransitionMarkers = livePlotSamples.flatMap((sample, index) => {
    const absoluteIndex = livePlotStart + index;
    const candidate = "pass" in sample ? liveCandidatesByPass.get(sample.pass) : undefined;
    const transition = "image" in sample
      ? profileTransitionEvidence(liveSamples, absoluteIndex) : candidate?.transition ?? null;
    if (!transition || sample.contrastJump === null) return [];
    const plotIndex = livePlotSamples.length <= 1 || samples.length <= 1 ? 0 :
      index * (samples.length - 1) / (livePlotSamples.length - 1);
    const pointX = x(plotIndex);
    const pointY = y(sample.contrastJump);
    return [<g key={`live-${label(sample)}`} className={markerClass(transition.kind)}
      data-confirmed={transition.confirmed}>
      <title>{`${label(sample)} · ${markerLabel(transition.kind)} · ${evidenceLabel(transition)}`}</title>
      <path d={`M${pointX} 12V104`} />
      <circle cx={pointX} cy={pointY} r={3.5} />
    </g>];
  });
  async function databaseProfile(save: boolean) {
    if (!hasScope || pending) return;
    if (save ? busy || savedSeries || !allSamples.length : !savedSeries && !savedAvailable) return;
    if (!save && savedSeries) {
      setSavedSeries(null);
      setFirstDepth(liveSeries?.replayDepth?.first ?? null);
      setDepthStep(liveSeries?.replayDepth?.step ?? null);
      setWindowEnd(null);
      setMessage(null);
      return;
    }
    setPending(true);
    setMessage(null);
    try {
      const document: ProfileDocument = {samples: allSamples, ...(replay ? {
        replayDepth: {first: startDepth === null ? "" : String(startDepth),
          step: depthStep.trim() && Number.isFinite(Number(depthStep)) ? String(Number(depthStep)) : ""},
      } : {})};
      const response = await fetch(endpoint, {
        method: save ? "PUT" : "GET", cache: "no-store",
        headers: save ? {"Content-Type": "application/json", ...scanAuthHeaders()} : scanAuthHeaders(),
        body: save ? JSON.stringify(document) : undefined,
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error || response.statusText);
      }
      if (save) {
        setSavedAvailable(true);
        setMessage({text: t("processing.customPatterns.profileSaved")});
        return;
      }
      const {document: saved} = await response.json() as {document: ProfileDocument | null};
      if (!Array.isArray(saved?.samples) || saved.samples.length === 0) {
        setSavedAvailable(false);
        setMessage({text: t("processing.customPatterns.profileNoSaved")});
        return;
      }
      setSavedSeries(buildProfileSeries(saved));
      setFirstDepth(saved.replayDepth?.first ?? null);
      setDepthStep(saved.replayDepth?.step ?? null);
      setWindowEnd(null);
      setMessage({text: t("processing.customPatterns.profileLoaded")});
    } catch (error) {
      setMessage({text: t("processing.customPatterns.profileDbError", {
        error: error instanceof Error ? error.message : String(error),
      }), error: true});
    } finally {
      setPending(false);
    }
  }
  return <>
    <div className="profile-gray__actions">
      <button type="button" className="btn btn--primary" disabled={!hasScope || busy || pending || !!savedSeries || !allSamples.length}
        onClick={() => void databaseProfile(true)}><Icon name="database" />{t("processing.customPatterns.profileSave")}</button>
      <button type="button" className="btn btn--primary" disabled={!hasScope || pending || (!savedSeries && !savedAvailable)}
        aria-pressed={!!savedSeries} onClick={() => void databaseProfile(false)}>
        <Icon name={savedSeries ? "x" : "download"} />
        {t(savedSeries ? "processing.customPatterns.profileUnload" : "processing.customPatterns.profileLoad")}
      </button>
    </div>
    {!hasScope && <small className="profile-gray__depth-note">{t("processing.customPatterns.profileSelectScope")}</small>}
    {message && <p className="profile-gray__empty" role={message.error ? "alert" : "status"}>{message.text}</p>}
    {!samples.length && !savedPlotSamples.length ? <p className="profile-gray__empty">{t("processing.customPatterns.profileNoFrames")}</p> :
    <figure className="profile-gray">
    <figcaption>
      {savedSeries && <span className="profile-gray__saved-label">{t("processing.customPatterns.profileSavedPlot")}</span>}
      {savedSeries && livePlotSamples.length > 0 &&
        <span className="profile-gray__live-label">{t("processing.customPatterns.profileLivePlot")}</span>}
      <span>{label(samples[samples.length - 1])}</span>
    </figcaption>
    <div className="profile-gray__plot">
    <svg viewBox={`0 0 ${plotWidth} 138`} style={{minWidth: plotWidth > 320 ? plotWidth : undefined}}
      role="img" aria-label={t("processing.customPatterns.profileGrayAxes")}>
      <path className="profile-gray__grid" d={`M42 12H${plotEnd}M42 58H${plotEnd}M42 104H${plotEnd}M42 12V104`} />
      <g className="profile-gray__ticks">
        <text x="38" y="15" textAnchor="end">{number(range)}</text>
        <text x="38" y="61" textAnchor="end">0</text>
        <text x="38" y="107" textAnchor="end">{number(-range)}</text>
        <g className="profile-gray__level-ticks">
          <text x={plotEnd + 4} y="15">255</text>
          <text x={plotEnd + 4} y="107">0</text>
        </g>
        <text x={(42 + plotEnd) / 2} y="133" textAnchor="middle">{t(replay
          ? "processing.customPatterns.profileFrameOrder" : "processing.customPatterns.profilePassOrder")}</text>
      </g>
      <g className="profile-gray__ticks profile-gray__frame-ticks">
        {frameTicks.map(index => {
          const sample = samples[index];
          const position = x(index);
          return <g key={index}>
            <line x1={position} x2={position} y1={104} y2={108} />
            <text x={position} y={119} textAnchor={index === samples.length - 1 && tickCount > 1 ? "end" : "middle"}>
              {sampleId(sample)}
            </text>
          </g>;
        })}
      </g>
      <path className="profile-gray__limit" d={trace(sample => sample.referenceThreshold)} />
      <path className="profile-gray__limit" d={trace(sample =>
        sample.referenceThreshold === null ? null : -sample.referenceThreshold)} />
      {savedSeries && <g className="profile-gray__watermark-layer" style={{zIndex: 0}}>
        <path className="profile-gray__saved-level-line" d={savedTrace(sample => sample.grayLevel, gray => 104 - 92 * gray / 255)} />
        <path className="profile-gray__saved-line" d={savedTrace(sample => sample.contrastJump)} />
        {transitionMarkers}
      </g>}
      {!savedSeries && transitionMarkers}
      {hasLiveSamples && <g className="profile-gray__live-layer" style={{zIndex: 2}}>
        <path className="profile-gray__level-line" d={savedSeries
          ? liveTrace(sample => sample.grayLevel, gray => 104 - 92 * gray / 255)
          : trace(sample => sample.grayLevel, gray => 104 - 92 * gray / 255)} />
        <path className="profile-gray__line" d={savedSeries
          ? liveTrace(sample => sample.contrastJump) : trace(sample => sample.contrastJump)} />
        {savedSeries && liveTransitionMarkers}
      </g>}
    </svg>
    </div>
    {allSamples.length > PLOT_WINDOW && <div className="profile-gray__actions">
      <button type="button" className="btn" disabled={start === 0}
        onClick={() => setWindowEnd(start)}>{t("processing.customPatterns.profileEarlier")}</button>
      <button type="button" className="btn" disabled={end >= allSamples.length}
        onClick={() => setWindowEnd(end + PLOT_WINDOW >= allSamples.length ? null : end + PLOT_WINDOW)}>
        {t("processing.customPatterns.profileLater")}
      </button>
    </div>}
    <div className="profile-gray__legend">
      {savedSeries && <span className="profile-gray__saved-legend">━ {t("processing.customPatterns.profileSavedPlot")}</span>}
      <span className="profile-gray__level-legend">━ {savedSeries && livePlotSamples.length
        ? t("processing.customPatterns.profileLivePlot") : t("processing.customPatterns.profileGrayLevel")}</span>
      <span>{savedSeries && livePlotSamples.length ? "━ " : ""}{t("processing.customPatterns.profileContrastJump")}</span>
      <span>┄ {t("processing.customPatterns.profileAdaptiveLimit")}</span>
      <span className="profile-gray__marker">┆ {t("processing.customPatterns.profileTransition")}</span>
      <span className="profile-gray__marker profile-gray__marker--regional"
        title={t("processing.customPatterns.profileRegionalBoundaryHelp")}>
        <span aria-hidden="true">○</span> {t("processing.customPatterns.profileRegionalBoundary")}</span>
    </div>
    {latestLiveFrame && <div className="profile-gray__image-preview">
      <div className="profile-gray__image-caption">
        <span>{t("processing.customPatterns.profileLatestLiveImage")}</span>
        {latestLiveFrame.pass !== undefined && <span>{t("processing.customPatterns.profilePass", {pass: latestLiveFrame.pass})}</span>}
      </div>
      <canvas ref={liveImageCanvas} aria-label={t("processing.customPatterns.profileLatestLiveImage")} />
    </div>}
    {latest && <p className="profile-gray__transition">
      <strong>{label(latest)}</strong>
      {beforeDepth !== null && afterDepth !== null && <span>{t("processing.customPatterns.profileDepthInterval",
        depthInterval(beforeDepth, afterDepth))}</span>}
      {latest.transition?.kind === "persistent" && <span>{markerLabel("persistent")}</span>}
      {regional && <span>{t("processing.customPatterns.profileRegionalStep",
        {value: number(regional.step), tiles: regional.tiles})}</span>}
      {step !== null && <span>{t("processing.customPatterns.profileFourFrameStep", {value: number(step)})}</span>}
    </p>}
    {samples.some(sample => sample.alignmentUnavailable) && <p className="profile-gray__transition" role="status">
      {t("processing.customPatterns.profileAlignmentGap")}
    </p>}
    <details className="profile-gray__help">
      <summary>{t("processing.customPatterns.profileTable")}</summary>
      {transitionRows.length ? <div className="profile-gray__table-wrap">
        <table className="profile-gray__table">
          <thead><tr>
            <th scope="col">{t("processing.customPatterns.profileId")}</th>
            <th scope="col">{t("processing.customPatterns.profileMeasurement")}</th>
            <th scope="col">{t("processing.customPatterns.profileGrayLevel")}</th>
            <th scope="col">{t("processing.customPatterns.profileContrastJump")}</th>
            <th scope="col">{t("processing.customPatterns.profileDepth")}</th>
          </tr></thead>
          {transitionRows.map(row => <tbody key={label(row)}>
            <tr>
              <th scope="rowgroup" rowSpan={2}>{sampleId(row)}</th>
              <th scope="row">{t("processing.customPatterns.profileBefore")}</th>
              <td>{number(row.previousGrayLevel)}</td>
              <td>{number(row.previousContrastJump)}</td>
              <td>{formatDepth(row.previousDepthNM)}</td>
            </tr>
            <tr>
              <th scope="row">{t("processing.customPatterns.profileAfter")}</th>
              <td>{number(row.grayLevel)}</td>
              <td>{number(row.contrastJump)}</td>
              <td>{formatDepth(row.depth)}</td>
            </tr>
          </tbody>)}
        </table>
      </div> : <p>{t("processing.customPatterns.profileNoCandidates")}</p>}
    </details>
    <details className="profile-gray__help">
      <summary><Icon name="help" tone="accent" /> {t("processing.customPatterns.profileDetails")}</summary>
      <ul>
        <li>{t("processing.customPatterns.profileDetailsAlignment")}</li>
        <li>{t("processing.customPatterns.profileDetailsEvidence")}</li>
        <li>{t("processing.customPatterns.profileDetailsDepth")}</li>
        <li>{t("processing.customPatterns.profileDetailsTechnicalNode")}</li>
      </ul>
      <p>{t("processing.customPatterns.profileDetailsSources")}</p>
      <ul>
        <li><a href="https://www.ee.iitb.ac.in/student/~manikandan/share/J%20Plummer%20VLSI/CH6.pdf" target="_blank" rel="noreferrer">
          Plummer et al., <i>Silicon VLSI Technology</i>, chapter 6 (native and chemical oxide thickness)
        </a></li>
        <li><a href="https://tud.qucosa.de/api/qucosa%3A22160/attachment/ATT-0/#page=39" target="_blank" rel="noreferrer">
          Native silicon oxide study, section 4.1 (about 2 nm under ambient conditions)
        </a></li>
        <li><a href="https://www.eetimes.com/intel-tsmc-tout-process-technology-advances-at-iedm/" target="_blank" rel="noreferrer">
          Intel 45 nm gate dielectric report (1.0 nm equivalent oxide thickness)
        </a></li>
      </ul>
    </details>
    {replay && <details className="profile-gray__replay-depth"
      open={samples.some(sample => "image" in sample && sample.recordedDepthNM == null)}>
      <summary>{t("processing.customPatterns.profileSetReplayDepth")}</summary>
      {(startDepth === null || enteredDepthStep !== null) && <button type="button" className="btn profile-gray__recipe-depth" disabled={recipeStep === null}
        title={recipeStep === null ? t("processing.customPatterns.profileRecipeDepthUnavailable") : undefined}
        onClick={() => {
          if (recipeStep === null) return;
          if (startDepth === null) setFirstDepth(null);
          setDepthStep(null);
        }}>{t("processing.customPatterns.profileUseRecipeDepth")}</button>}
      <div className="profile-gray__depth-fields">
        <label>{t("processing.customPatterns.profileFirstFrameDepth")}
          <NumberStepperInput min={0} step={0.001} value={firstDepth}
            ariaLabel={t("processing.customPatterns.profileFirstFrameDepth")} onValueChange={setFirstDepth} />
        </label>
        <label onBlur={() => {if (enteredDepthStep?.trim() === "") setDepthStep(null);}}>
          {t("processing.customPatterns.profileFrameDepthStep")}
          <NumberStepperInput step={0.001} fractionDigits={3} value={depthStep}
            ariaLabel={t("processing.customPatterns.profileFrameDepthStep")}
            onValueChange={setDepthStep} />
        </label>
      </div>
      <small>{t("processing.customPatterns.profileDepthStepHelp")}</small>
      {usingRecipe && <small className="profile-gray__depth-note">
        {t("processing.customPatterns.profileRecipeDepthNote")}
      </small>}
    </details>}
    <small className="profile-gray__depth-note">{t(replay
      ? "processing.customPatterns.profileReplayDepthNote" : "processing.customPatterns.profileLiveDepthNote")}</small>
  </figure>}
  </>;
}
