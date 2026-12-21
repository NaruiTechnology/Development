import {useEffect, useId, useRef} from "react";
import {createPortal} from "react-dom";
import {useTranslation} from "../i18n";
import {useAppDispatch, useAppSelector} from "../store";
import {profileFailureDismissed} from "../store/exposureSlice";
import {Icon} from "./Icon";

/** Modal explaining why a production Create profile run was stopped. */
export function ProfileFailureDialog() {
  const {t} = useTranslation(), dispatch = useAppDispatch();
  const failure = useAppSelector(s => s.exposure.profileFailure);
  const close = useRef<HTMLButtonElement>(null);
  const titleId = useId(), messageId = useId();
  useEffect(() => {
    if (failure) close.current?.focus();
  }, [failure]);
  if (!failure) return null;
  const dismiss = () => dispatch(profileFailureDismissed());
  const dialog = <div className="modal-backdrop profile-failure__backdrop" role="presentation"
    onKeyDown={event => { if (event.key === "Escape") dismiss(); }}>
    <div className="modal profile-failure" role="alertdialog" aria-modal="true"
      aria-labelledby={titleId} aria-describedby={messageId}>
      <div className="modal__header">
        <div id={titleId} className="modal__title">{t("processing.profileFailure.title")}</div>
        <button type="button" className="modal__close" onClick={dismiss} aria-label={t("help.close")}>
          <Icon name="x" />
        </button>
      </div>
      <div className="modal__body">
        <p id={messageId} className="profile-failure__summary">{failure.kind === "write"
          ? t("processing.profileFailure.writeSummary", {pass: failure.pass})
          : t("processing.profileFailure.missSummary", {count: failure.misses.length})}</p>
        {failure.kind === "write"
          ? <pre className="profile-failure__detail">{failure.detail}</pre>
          : <ul className="profile-failure__list">{failure.misses.map(miss => <li key={miss.pass}>
            <strong>{t("processing.profileFailure.pass", {pass: miss.pass})}</strong>
            <span>{t(`processing.profileFailure.reason.${miss.reason}`)}</span>
            {miss.detail && <small>{miss.detail}</small>}
          </li>)}</ul>}
        <p className="profile-failure__run">{t("processing.profileFailure.runId")} <code>{failure.runId}</code></p>
        <div className="profile-failure__actions">
          <button ref={close} type="button" className="btn" onClick={dismiss}>{t("help.close")}</button>
        </div>
      </div>
    </div>
  </div>;
  // A portal keeps the dialog visible when the Processing panel is hidden.
  return typeof document !== "undefined" && document.body?.nodeType === 1 ? createPortal(dialog, document.body) : dialog;
}
