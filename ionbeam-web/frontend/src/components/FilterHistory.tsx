import {memo, useEffect, useRef} from "react";
import {useTranslation} from "../i18n";
import {ProfileGrayPreview} from "./ProfileGrayPreview";
import type {ProfileFilterPreview} from "../lib/profileGrayFilter";

/** Filter preview plus a selectable strip of every preview produced this run. */
export function FilterHistory({items, selectedPass, onSelect}: {
  items: ProfileFilterPreview[];
  selectedPass: number | undefined;
  onSelect: (pass: number) => void;
}) {
  const {t} = useTranslation();
  const selected = items.find(item => item.pass === selectedPass) ?? items.at(-1);
  if (!selected) return null;
  return <section className="profile-filter-history" aria-label={t("processing.profileCreation.history")}>
    <div className="profile-filter-history__strip" role="listbox" aria-label={t("processing.profileCreation.historyFrames")}>
      {items.map((item, index) => <button key={`${item.pass}-${index}`} type="button" role="option"
        aria-selected={item.pass === selected.pass} className="profile-filter-history__frame"
        title={t("processing.profileCreation.historyFrame", {pass: item.pass})} onClick={() => onSelect(item.pass)}>
        <Thumbnail item={item} />
        <span>{item.pass}</span>
      </button>)}
    </div>
    <ProfileGrayPreview preview={selected} />
  </section>;
}


// Each completed frame is immutable. Draw only newly appended or replaced masks.
const Thumbnail = memo(function Thumbnail({item}: {item: ProfileFilterPreview}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return;
    const bytes = atob(item.mask);
    const image = ctx.createImageData(item.resolution, item.resolution);
    const mill = item.replay ? [153, 0, 51, 255] : [54, 203, 180, 255];
    const protect = [255, 180, 92, 255];
    for (let i = 0; i < bytes.length; i++) {
      const value = bytes.charCodeAt(i);
      if (value) image.data.set(value === 1 ? mill : protect, i * 4);
    }
    ctx.putImageData(image, 0, 0);
  }, [item]);
  return <span className="profile-filter-history__thumb" aria-hidden="true">
    {item.replay && <img src={item.replay} alt="" />}
    <canvas ref={canvas} width={item.resolution} height={item.resolution} />
  </span>;
});
