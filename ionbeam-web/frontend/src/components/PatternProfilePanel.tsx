import {useState, type ReactNode} from "react";
import { useTranslation } from "../i18n";
import { useAppDispatch, useAppSelector } from "../store";
import { exposureBusy, setProfileCaptureInterval, setProfileCreation } from "../store/exposureSlice";
import { HelpPopover } from "./HelpPopover";
import { NumberStepperInput } from "./NumberStepperField";
import { PatternTechnologyNode } from "./PatternTechnologyNode";

export function PatternProfilePanel({ children, imageRecognition, imageRecognitionOpen, onImageRecognitionOpenChange }: {
  children: ReactNode; imageRecognition?: ReactNode; imageRecognitionOpen?: boolean;
  onImageRecognitionOpenChange?: (open: boolean) => void;
}) {
  const [recognitionOpen, setRecognitionOpen] = useState(false);
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const { profileCreation, profileCaptureInterval, phase, viewPhase } = useAppSelector(s => s.exposure);
  const selectedPattern = useAppSelector(s => s.processing.specs.find(spec => spec.key === s.processing.activeKey));
  const stairCut = selectedPattern?.model === "StairCutModel";
  const locked = exposureBusy(phase) || viewPhase === "queued" || viewPhase === "scanning";
  const createProfile = profileCreation && !stairCut;
  const intervalLabel = t("processing.profileCreation.interval");

  return <div className="pattern-profile-panel">
    {children}
    <div className="pattern-profile-panel__controls">
      <PatternTechnologyNode patternKey={stairCut ? null : selectedPattern?.key ?? null} disabled={locked} />
      <label className="checkbox vacuum-switch app-switch">
        <input type="checkbox" role="switch" aria-label={t("processing.profileCreation.label")}
          checked={createProfile} disabled={locked || stairCut}
          onChange={event => dispatch(setProfileCreation(event.target.checked))} />
        <span className="vacuum-switch__track"><span className="vacuum-switch__thumb" /></span>
        <span>{t("processing.profileCreation.label")}</span>
      </label>
    </div>
    {imageRecognition && <section className="pattern-profile-panel__recognition">
      <button type="button" className="pattern-profile-panel__recognition-toggle"
        aria-expanded={imageRecognitionOpen ?? recognitionOpen}
        onClick={() => {
          const next = !(imageRecognitionOpen ?? recognitionOpen);
          setRecognitionOpen(next);
          onImageRecognitionOpenChange?.(next);
        }}>
        <span>Image recognition</span><span className="pattern-profile-panel__recognition-chevron" aria-hidden="true" />
      </button>
      {(imageRecognitionOpen ?? recognitionOpen) && <div className="pattern-profile-panel__recognition-body">{imageRecognition}</div>}
    </section>}
    {createProfile && <div className="pattern-profile-panel__interval">
      <span>{intervalLabel}</span>
      <NumberStepperInput value={profileCaptureInterval} min={1} max={10000} inputMode="numeric"
        ariaLabel={intervalLabel} disabled={locked} resetOnBlur
        onValueChange={value => dispatch(setProfileCaptureInterval(Number(value)))} />
      <HelpPopover title={intervalLabel} ariaLabel={t("processing.profileCreation.helpAria")}>
        <p>{t("processing.profileCreation.help")}</p>
      </HelpPopover>
    </div>}
  </div>;
}
