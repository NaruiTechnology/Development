import {useTranslation} from "../i18n";

export function ProfileImageZoom({zoom, onZoomChange, disabled = false}: {
  zoom: number;
  onZoomChange: (zoom: number) => void;
  disabled?: boolean;
}) {
  const {t} = useTranslation();
  return <label className="layer-control__zoom">
      {t("processing.profileImageZoom")} <input aria-label={t("processing.profileImageZoom")} type="range" min={1} max={8} step={0.25}
        disabled={disabled} value={zoom} onChange={event => onZoomChange(Number(event.target.value))} /> <output>{zoom}×</output>
    </label>;
}
