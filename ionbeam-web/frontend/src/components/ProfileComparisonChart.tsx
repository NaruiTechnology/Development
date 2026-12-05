import { useMemo, useState } from "react";
import { useTranslation } from "../i18n";
import { nominalDepthPerPassNM } from "../lib/patternExposure";
import { profileRegionalTransition, profileStepResponse, profileTransitionEvidence,
  type ProfileSample, type ProfileTransitionEvidence, type ProfileTransitionKind } from "../lib/profileGray";
import { useAppSelector } from "../store";
import { Icon } from "./Icon";
import { NumberStepperInput } from "./NumberStepperField";

const DEFAULT_REPLAY_START_DEPTH_NM = "3";

export function ProfileComparisonChart({patternKey}: {patternKey: string}) {
  const {t, fmt} = useTranslation();
  const samples = useAppSelector(s => s.exposure.profileSamples);
  const candidates = useAppSelector(s => s.exposure.profileCandidates);
  const candidatesByPass = useMemo(() => new Map(candidates.map(candidate => [candidate.pass, candidate.transition])), [candidates]);
  const {instances, materials, lensLookup} = useAppSelector(s => s.processing);
  const [enteredFirstDepth, setFirstDepth] = useState<string | null>(null);
  const [enteredDepthStep, setDepthStep] = useState<string | null>(null);
  if (!samples.length) return <p className="profile-gray__empty">{t("processing.customPatterns.profileNoFrames")}</p>;
  const replay = "image" in samples[0];
  const firstDepth = enteredFirstDepth ?? DEFAULT_REPLAY_START_DEPTH_NM;
  const startDepth = firstDepth.trim() && Number.isFinite(Number(firstDepth)) && Number(firstDepth) >= 0
    ? Number(firstDepth) : null;
  const profile = instances[patternKey];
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
  const transitions = samples.map((sample, index) => "image" in sample
    ? profileTransitionEvidence(samples, index) : candidatesByPass.get(sample.pass) ?? null);
  const rows = replay
    ? samples.map((sample, index) => ({...sample, transition: transitions[index],
      previousDepthNM: depthNM(samples[index - 1]), depth: depthNM(sample)}))
    : candidates.map(candidate => ({...candidate, depth: candidate.estimatedDepthNM}));
  const range = Math.max(1, ...samples.map(sample =>
    Math.max(Math.abs(sample.contrastJump ?? 0), sample.referenceThreshold ?? 0)));
  const x = (index: number) => samples.length === 1 ? 177 : 42 + 270 * index / (samples.length - 1);
  const y = (counts: number) => 58 - 46 * counts / range;
  const tickCount = Math.min(samples.length, 11);
  const frameTicks = Array.from({length: tickCount}, (_, index) =>
    Math.round(index * (samples.length - 1) / Math.max(1, tickCount - 1)));
  const trace = (read: (sample: ProfileSample) => number | null) => {
    let continuous = false;
    return samples.map((sample, index) => {
      const value = read(sample);
      const command = continuous ? "L" : "M";
      continuous = value !== null;
      return value === null ? "" : `${command}${x(index)} ${y(value)}`;
    }).join(" ");
  };
  const number = (value: number | null) => value === null ? "—" : fmt(value, {maximumFractionDigits: 1});
  const formatDepth = (value: number | null) => value === null ? "—" : fmt(value, {maximumFractionDigits: 3});
  const depthInterval = (first: number, second: number) => ({
    start: formatDepth(Math.min(first, second)), end: formatDepth(Math.max(first, second)),
  });
  const lastTransition = transitions.reduce((latest, transition, index) => transition ? index : latest, -1);
  const beforeDepth = depthNM(samples[lastTransition - 1]);
  const afterDepth = depthNM(samples[lastTransition]);
  const regional = transitions[lastTransition]?.kind === "regional" ? profileRegionalTransition(samples, lastTransition) : null;
  const step = regional ? null : profileStepResponse(samples, lastTransition);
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
  return <figure className="profile-gray">
    <figcaption>
      {label(samples[samples.length - 1])}
    </figcaption>
    <svg viewBox="0 0 320 138" role="img" aria-label={t("processing.customPatterns.profileGrayAxes")}>
      <path className="profile-gray__grid" d="M42 12H312M42 58H312M42 104H312M42 12V104" />
      <g className="profile-gray__ticks">
        <text x="38" y="15" textAnchor="end">{number(range)}</text>
        <text x="38" y="61" textAnchor="end">0</text>
        <text x="38" y="107" textAnchor="end">{number(-range)}</text>
        <text x="177" y="133" textAnchor="middle">{t(replay
          ? "processing.customPatterns.profileFrameOrder" : "processing.customPatterns.profilePassOrder")}</text>
      </g>
      <g className="profile-gray__ticks profile-gray__frame-ticks">
        {frameTicks.map(index => {
          const sample = samples[index];
          const position = x(index);
          return <g key={index}>
            <line x1={position} x2={position} y1={104} y2={108} />
            <text x={position} y={119} textAnchor={index === samples.length - 1 && tickCount > 1 ? "end" : "middle"}>
              {fmt("image" in sample ? sample.replayIndex + 1 : sample.pass, {useGrouping: false})}
            </text>
          </g>;
        })}
      </g>
      <path className="profile-gray__limit" d={trace(sample => sample.referenceThreshold)} />
      <path className="profile-gray__limit" d={trace(sample =>
        sample.referenceThreshold === null ? null : -sample.referenceThreshold)} />
      <path className="profile-gray__line" d={trace(sample => sample.contrastJump)} />
      {transitions.map((transition, index) => transition &&
        <g key={label(samples[index])} className={markerClass(transition.kind)} data-confirmed={transition.confirmed}>
          <title>{`${label(samples[index])} · ${markerLabel(transition.kind)} · ${evidenceLabel(transition)}`}</title>
          <path d={`M${x(index)} 12V104`} />
          <circle cx={x(index)} cy={y(samples[index].contrastJump!)} r={3} />
        </g>)}
    </svg>
    <div className="profile-gray__legend">
      <span>━ {t("processing.customPatterns.profileContrastJump")}</span>
      <span>┄ {t("processing.customPatterns.profileAdaptiveLimit")}</span>
      <span className="profile-gray__marker">┆ {t("processing.customPatterns.profileTransition")}</span>
      <span className="profile-gray__marker profile-gray__marker--regional"
        title={t("processing.customPatterns.profileRegionalBoundaryHelp")}>
        <span aria-hidden="true">○</span> {t("processing.customPatterns.profileRegionalBoundary")}</span>
    </div>
    {lastTransition >= 0 && <p className="profile-gray__transition">
      <strong>{label(samples[lastTransition])}</strong>
      {beforeDepth !== null && afterDepth !== null && <span>{t("processing.customPatterns.profileDepthInterval",
        depthInterval(beforeDepth, afterDepth))}</span>}
      {transitions[lastTransition]?.kind === "persistent" && <span>{markerLabel("persistent")}</span>}
      {regional && <span>{t("processing.customPatterns.profileRegionalStep",
        {value: number(regional.step), tiles: regional.tiles})}</span>}
      {step !== null && <span>{t("processing.customPatterns.profileFourFrameStep", {value: number(step)})}</span>}
    </p>}
    {samples.some(sample => sample.alignmentUnavailable) && <p className="profile-gray__transition" role="status">
      {t("processing.customPatterns.profileAlignmentGap")}
    </p>}
    <div className="profile-gray__table-wrap">
      <table className="profile-gray__table">
        <thead><tr>
          <th scope="col">{t(replay ? "processing.customPatterns.profileFrame" : "processing.customPatterns.profilePassOrder")}</th>
          <th scope="col">{t("processing.customPatterns.profileGrayLevel")}</th>
          <th scope="col">{t("processing.customPatterns.profileContrastJump")}</th>
          <th scope="col">{t("processing.customPatterns.profileDepth")}</th>
        </tr></thead>
        <tbody>
          {rows.map(row => {
            const interval = row.transition && row.previousDepthNM != null && row.depth != null
              ? depthInterval(row.previousDepthNM, row.depth) : null;
            return <tr key={label(row)}>
              <th scope="row">{label(row)}</th>
              <td>{number(row.grayLevel)}</td>
              <td className={row.transition ? markerClass(row.transition.kind) : undefined}
                title={row.referenceThreshold === null ? undefined :
                  t("processing.customPatterns.profileLimitValue", {value: number(row.referenceThreshold)})}>
                {number(row.contrastJump)}
                {row.transition && <>
                  <span title={markerLabel(row.transition.kind)} aria-label={markerLabel(row.transition.kind)}>
                    {row.transition.kind === "regional" ? " ○" : " ◆"}</span>
                  <small className="profile-gray__evidence">{evidenceLabel(row.transition)}</small>
                </>}
              </td>
              <td title={interval ? t("processing.customPatterns.profileDepthInterval", interval) : undefined}>
                {interval && !replay ? t("processing.customPatterns.profileDepthRange", interval) : formatDepth(row.depth)}
              </td>
            </tr>;
          })}
          {!rows.length && <tr><td colSpan={4}>{t("processing.customPatterns.profileNoCandidates")}</td></tr>}
        </tbody>
      </table>
    </div>
    <details className="profile-gray__help">
      <summary><Icon name="help" tone="accent" /> {t("processing.customPatterns.profileDetails")}</summary>
      <ul>
        <li>{t("processing.customPatterns.profileDetailsAlignment")}</li>
        <li>{t("processing.customPatterns.profileDetailsEvidence")}</li>
        <li>{t("processing.customPatterns.profileDetailsDepth")}</li>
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
  </figure>;
}
