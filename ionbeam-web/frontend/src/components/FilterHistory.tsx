import {useEffect, useRef, useState} from "react";
import {useTranslation} from "../i18n";
import {ProfileImageZoom} from "./ProfileImageZoom";
import {FilterMask, ProfileGrayPreview} from "./ProfileGrayPreview";
import type {ProfileFilterPreview} from "../lib/grayLevelFilter";

/** Filter preview plus a selectable strip of every preview produced this run. */
export function FilterHistory({items, selectedPass, onSelect}: {
  items: ProfileFilterPreview[];
  selectedPass: number | undefined;
  onSelect: (pass: number) => void;
}) {
  const {t} = useTranslation();
  const [zoom, setZoom] = useState(1);
  const selected = items.find(item => item.pass === selectedPass) ?? items.at(-1);
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = strip.current;
    const button = list?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!list || !button) return;
    const frame = button.getBoundingClientRect();
    const viewport = list.getBoundingClientRect();
    if (frame.right > viewport.right) list.scrollLeft += frame.right - viewport.right;
    else if (frame.left < viewport.left) list.scrollLeft += frame.left - viewport.left;
  }, [selected]);
  if (!selected) return null;
  return <section className="profile-filter-history" aria-label={t("processing.profileCreation.history")}>
    <div ref={strip} className="profile-filter-history__strip" role="listbox" aria-label={t("processing.profileCreation.historyFrames")}>
      {items.map((item, index) => <button key={`${item.pass}-${index}`} type="button" role="option"
        aria-selected={item.pass === selected.pass} className="profile-filter-history__frame"
        title={t("processing.profileCreation.historyFrame", {pass: item.pass})} onClick={() => onSelect(item.pass)}>
        <span className="profile-filter-history__thumb" aria-hidden="true">
          {item.completedImage || item.replay
            ? <img src={item.completedImage ?? item.replay} alt="" />
            : <FilterMask preview={item} />}
        </span>
        <span>{item.pass}</span>
      </button>)}
    </div>
    <p className="profile-filter-history__note">{selected.completedImage ? "LiveView · " + selected.pass :
      selected.replay ? t("processing.profileCreation.replayFrame", {pass: selected.pass}) : t("processing.profileCreation.maskOnly")}</p>
    <ProfileImageZoom zoom={zoom} onZoomChange={setZoom} />
    <ProfileGrayPreview preview={selected} zoom={zoom} />
  </section>;
}
