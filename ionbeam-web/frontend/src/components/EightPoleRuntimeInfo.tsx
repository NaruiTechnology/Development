import { useTranslation } from "../i18n";
import { useAppSelector } from "../store";

// Worked example from the SMH eight-pole design, in electrode order.
const designTargets = [
  ["−x + ay + Va", -26.796, -16.078],
  ["−ax + y + Vb", -24.522, -14.713],
  ["ax + y − Va", -6.478, -3.887],
  ["x + ay − Vb", 18.204, 10.922],
  ["x − ay + Va", 30.796, 18.478],
  ["ax − y + Vb", 22.522, 13.513],
  ["−ax − y − Va", 2.478, 1.487],
  ["−x − ay − Vb", -16.204, -9.722],
] as const;

/** Shows the service's mode and 8-pole external takeover policy in live messages. */
export function EightPoleRuntimeInfo() {
  const { t } = useTranslation();
  const defaults = useAppSelector(s => s.status.defaults);
  return <span>{t("canvas.meta.isProduction")}: {defaults?.is_production === false
    ? t("canvas.meta.disabled") : t("canvas.meta.enabled")} · {t("canvas.meta.externalTakeover")}: {defaults?.allow_external_takeover
      ? t("canvas.meta.enabled") : t("canvas.meta.disabled")}</span>;
}

export function EightPoleVoltageDetails() {
  const { t, fmt } = useTranslation();
  const voltage = (value: number) => fmt(value, { minimumFractionDigits: 3, maximumFractionDigits: 3 });
  return <details className="eight-pole-voltage">
    <summary>{t("canvas.eightPole.title")}</summary>
    <p>{t("canvas.eightPole.example")}</p>
    <p className="eight-pole-voltage__inputs">
      x = Vx + Vox · y = Vy + Voy · a = 0.414 · k = 0.60<br />
      Vx = 20 V · Vy = −10 V · Vox = 3 V · Voy = −4 V · Va = 2 V · Vb = −1 V
    </p>
    <div className="eight-pole-voltage__table">
      <table>
        <thead><tr>
          <th scope="col">{t("canvas.eightPole.electrode")}</th>
          <th scope="col">{t("canvas.eightPole.formula")}</th>
          <th scope="col">{t("canvas.eightPole.master")}</th>
          <th scope="col">{t("canvas.eightPole.slave")}</th>
        </tr></thead>
        <tbody>{designTargets.map(([formula, master, slave], index) => <tr key={formula}>
          <th scope="row">{fmt(index + 1)}</th>
          <td>{formula}</td>
          <td>{voltage(master)}</td>
          <td>{voltage(slave)}</td>
        </tr>)}</tbody>
      </table>
    </div>
  </details>;
}
