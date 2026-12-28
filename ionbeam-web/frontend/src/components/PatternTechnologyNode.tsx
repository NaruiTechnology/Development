import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { selectedEquipmentId, selectedEquipmentRegion } from "../lib/adminActivity";
import { subscribeProfileEquipment } from "../lib/profileScope";
import { PROFILE_DELETED_EVENT, PROFILE_SAVED_EVENT } from "../lib/profileAdminApi";
import { scanAuthHeaders } from "../lib/authIdentity";
import { apiUrl } from "../lib/backendUrl";
import { useTranslation } from "../i18n";
import { TECHNICAL_NODES, type TechnicalNode } from "../lib/technicalNodeDefaults";
import { useAppDispatch, useAppSelector } from "../store";
import { profileRunCachesCleared, setProfileExpanded } from "../store/exposureSlice";
import { setPatternTechnicalNode } from "../store/processingSlice";
import { clearSavedProfileCache } from "../lib/savedProfileLoader";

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
  const equipmentId = useSyncExternalStore(subscribeProfileEquipment, selectedEquipmentId, () => null);
  const region = useSyncExternalStore(subscribeProfileEquipment, selectedEquipmentRegion, () => "");
  const scope = equipmentId && region ? new URLSearchParams({equipmentId: String(equipmentId), region}).toString() : "";
  const [profiles, setProfiles] = useState<{scope: string; nodes: Set<string>}>();
  useEffect(() => {
    if (!scope) return;
    let request: AbortController | undefined;
    const refresh = async () => {
      request?.abort();
      const controller = new AbortController();
      request = controller;
      const results = await Promise.allSettled(TECHNICAL_NODES.map(async technologyNode => {
        const query = new URLSearchParams(scope);
        query.set("technologyNode", technologyNode);
        query.set("available", "1");
        const response = await fetch(apiUrl(`/api/processing/profile-history?${query}`), {
          cache: "no-store", headers: scanAuthHeaders(), signal: controller.signal,
        });
        return response.ok && (await response.json()).available === true;
      }));
      if (!controller.signal.aborted) {
        const nodes = new Set(TECHNICAL_NODES.filter((_, index) => {
          const result = results[index];
          return result.status === "fulfilled" && result.value;
        }));
        setProfiles({scope, nodes});
      }
    };
    void refresh();
    const events = ["focus", PROFILE_SAVED_EVENT, PROFILE_DELETED_EVENT];
    events.forEach(event => window.addEventListener(event, refresh));
    return () => {
      request?.abort();
      events.forEach(event => window.removeEventListener(event, refresh));
    };
  }, [scope]);
  const hasProfile = (value: string) => profiles?.scope === scope && profiles.nodes.has(value);
  const label = t("processing.technicalNode.label");

  return <div className="field pattern-technical-node">
    <label htmlFor={id}>{label}</label>
    <select className="select" data-profile={!!node && hasProfile(node)} id={id} value={node ?? ""} disabled={disabled || !node}
      onChange={event => {
        if (!patternKey) return;
        dispatch(profileRunCachesCleared());
        clearSavedProfileCache();
        dispatch(setPatternTechnicalNode({ key: patternKey, nodeName: event.target.value as TechnicalNode }));
        // The chart owns the saved-profile read. Mount it even before an ROI is drawn.
        if (!hasActiveRoi) dispatch(setProfileExpanded(patternKey));
      }}>
      {!node && <option value="">—</option>}
      {TECHNICAL_NODES.map(option => <option key={option} value={option} data-profile={hasProfile(option)}>
        {hasProfile(option) ? `◆ ${option}` : option}
      </option>)}
    </select>
  </div>;
}
