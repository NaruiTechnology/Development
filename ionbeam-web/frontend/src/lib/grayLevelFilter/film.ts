import type {MillingFrame} from "../../store/imageSlice";
import type {LiveViewRaster} from "../liveViewCapture";
import {LIVE_FULL_SCALE} from "../liveContrast";
import {millingDisplaySamples, millingPreviewCoverage} from "../millingLiveView";
import {ProfileComparison} from "../profileGray";
import {scaleScanSample} from "../scanSamples";
import {createProfileGrayFilter, type ProfileFilterPreview} from "./filter";

type FilmSource =
  | {kind: "profile"; preview: Omit<ProfileFilterPreview, "pass">}
  | {kind: "liveView"; frame: MillingFrame; image: LiveViewRaster | null};

/** Reconstruct LiveView coverage from the same spot owners when the canvas is hidden. */
function detectorRaster(frame: MillingFrame): LiveViewRaster | null {
  if (!frame.lattice || !frame.projection) return null;
  const resolution = Math.min(frame.resolution, 640);
  const coverage = millingPreviewCoverage(frame.lattices ?? [frame.lattice], frame.projection, frame.bounds, resolution);
  const {owners} = millingDisplaySamples(frame.valid, frame.changePercent, frame.resolution,
    coverage.mask, resolution, coverage.radius);
  const gray = Uint8Array.from(owners, i => i < 0 ? 0 : scaleScanSample(frame.pixels[i]));
  return {resolution, gray, valid: Uint8Array.from(owners, i => Number(i >= 0))};
}

/** Keep the preview parser's transition history local to this milling run. */
export function createGrayLevelFilm(minimumRatio: number) {
  let comparison = new ProfileComparison();
  let evaluate = createProfileGrayFilter(minimumRatio);
  let geometry = "";
  return (source: FilmSource, pass: number): ProfileFilterPreview | null => {
    // The profile path already evaluated its image. Reuse that exact decision.
    if (source.kind === "profile") return {...source.preview, pass};
    const {frame, image} = source;
    const raster = image ?? detectorRaster(frame);
    if (!raster || !raster.valid.some(Boolean)) return null;
    const {gray, valid, resolution} = raster;
    const key = JSON.stringify([frame.bounds, frame.lattice?.shape, resolution]);
    if (geometry && key !== geometry) {
      comparison = new ProfileComparison();
      evaluate = createProfileGrayFilter(minimumRatio);
    }
    geometry = key;
    const strip = {left: 0, right: 1};
    const sample = {pass, estimatedDepthNM: null, ...comparison.measure(gray, resolution, resolution, strip)};
    const pixels = Uint16Array.from(gray, value => Math.round(value * LIVE_FULL_SCALE / 255));
    const decision = evaluate(sample, pixels, resolution, frame.bounds, strip, null, undefined, valid);
    return decision ? {...decision.preview, pass, liveView: true} : null;
  };
}
