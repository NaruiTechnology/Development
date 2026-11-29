import { useTranslation } from "../i18n";
import { useAppSelector } from "../store";

/** Shows the service's mode and 8-pole external takeover policy in live messages. */
export function EightPoleRuntimeInfo() {
  const { t } = useTranslation();
  const defaults = useAppSelector(s => s.status.defaults);
  return <span>{t("canvas.meta.isProduction")}: {defaults?.is_production === false
    ? t("canvas.meta.disabled") : t("canvas.meta.enabled")} · {t("canvas.meta.externalTakeover")}: {defaults?.allow_external_takeover
      ? t("canvas.meta.enabled") : t("canvas.meta.disabled")}</span>;
}
