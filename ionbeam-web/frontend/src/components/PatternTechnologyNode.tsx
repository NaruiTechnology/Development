import { useId } from "react";
import { useTranslation } from "../i18n";
import { TECHNICAL_NODES, type TechnicalNode } from "../lib/technicalNodeDefaults";
import { useAppDispatch, useAppSelector } from "../store";
import { setProfileExpanded } from "../store/exposureSlice";
import { setPatternTechnicalNode } from "../store/processingSlice";

export function PatternTechnologyNode({ patternKey, disabled }: {
  patternKey: string | null;
  disabled: boolean;
}) {
  const id = useId();
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const node = useAppSelector(s => patternKey ? s.processing.instances[patternKey]?.technicalNode : undefined);
  const hasActiveRoi = useAppSelector(s => !!patternKey && s.processing.activeKey === patternKey &&
    !!s.processing.instances[patternKey]?.roi);
  const label = t("processing.technicalNode.label");

  return <div className="field pattern-technical-node">
    <label htmlFor={id}>{label}</label>
    <select className="select" id={id} value={node ?? ""} disabled={disabled || !node}
      onChange={event => {
        if (!patternKey) return;
        dispatch(setPatternTechnicalNode({ key: patternKey, nodeName: event.target.value as TechnicalNode }));
        // The chart owns the saved-profile read. Mount it even before an ROI is drawn.
        if (!hasActiveRoi) dispatch(setProfileExpanded(patternKey));
      }}>
      {!node && <option value="">—</option>}
      {TECHNICAL_NODES.map(option => <option key={option} value={option}>{option}</option>)}
    </select>
  </div>;
}
