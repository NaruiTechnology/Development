import type {ProfileSample} from "./profileGray";
import type {ProfileFilterDecision} from "./grayLevelFilter";
import {dacCodePitch} from "./pixelSize";

type Tile = {layer:number; confidence:number; rate:number; since:number; baseline:number; pending:number};
/** `hold` is an anomaly that stays until the next run. `reason` also carries passing notices. */
export type Advice = {pass:number; tiles:Tile[]; reason:string; step:number; hold?:string};
type Boundary = {pass:number; direction:number};

// Confidence is a similarity score, not a calibrated probability. No command dependency.
export function advise(prior: Boundary[], sample: ProfileSample, pass:number, last?: Advice): Advice {
  const invalid = sample.alignmentUnavailable || sample.grayLevel == null || !(sample.grayLevel > 0 && sample.grayLevel < 255)
    || sample.regions.length !== 8 || sample.regions.some(r => !Number.isFinite(r.referenceRelativeGray));
  // A bad capture gives no advice, but must not forget the layers already confirmed.
  // A change seen only once is dropped, so confirmation needs two consecutive samples.
  if (invalid || !prior.length) return {pass, step:0, hold:last?.hold,
    tiles: (last?.tiles ?? []).map(t => ({...t, pending:0})),
    reason: invalid ? "Check capture and alignment" : "No confirmed reference boundaries"};
  let reason = "";
  let step = Infinity;
  let due = false;
  const tiles = sample.regions.map((r,i) => {
    const value = r.referenceRelativeGray!;
    const old = last?.tiles[i];
    let {layer, rate, since, baseline, pending} = old ??
      {layer:0, rate:1, since:pass, baseline:value, pending:0};
    const next = prior[layer];
    // Regional statistics retain the OBI 16-bit scale even though grayLevel is 8-bit.
    const threshold = Math.max(3 * 65532 / 255, r.referenceThreshold ?? 0);
    const delta = value - baseline;
    const direction = Math.abs(delta) >= threshold ? Math.sign(delta) : 0;
    const duration = (next?.pass ?? 0) - (prior[layer-1]?.pass ?? 0);
    const elapsed = pass - since;
    if (direction && direction === pending && next && direction === next.direction && duration > 0) {
      rate = Math.max(.25, Math.min(4, duration / Math.max(1, elapsed-1)));
      layer++;
      since = pass-1;
      baseline = value;
      pending = 0;
    } else {
      pending = direction;
      if (direction && next && direction !== next.direction) reason = "Unexpected transition";
      if (next && elapsed * rate > duration * 1.5) reason = "Expected boundary missing";
    }
    const remaining = ((prior[layer]?.pass ?? 0) - (prior[layer-1]?.pass ?? 0))/rate - (pass-since);
    if (!prior[layer]) reason = "End of reference";
    if (remaining <= 0) due = true;
    step = Math.min(step, pending ? .25 : Infinity, Math.max(0, remaining/2));
    const confidence = pending ? .25 : (layer ? .9 : .5) / (1 + Math.abs(value-baseline)/threshold);
    return {layer, confidence, rate, since, baseline, pending};
  });
  const levels = tiles.map(t => t.layer);
  if (last?.hold) reason = last.hold;
  if (Math.max(...levels)-Math.min(...levels)>1) reason = "Tiles differ by more than one layer";
  // Being due is normal while a boundary is being confirmed, so it is not held.
  const hold = reason || undefined;
  if (!reason && due) reason = "Boundary due for review";
  return {pass, tiles, reason, hold, step:reason ? 0 : step};
}

// Rectangular erosion using an integral image. Outside and unmeasured cells are unsafe.
export function erode(mask:string, n:number, rx:number, ry:number) {
  const data = atob(mask), stride = n+1;
  if (data.length !== n*n || ![rx,ry].every(r => Number.isFinite(r) && r >= 0))
    throw new Error("Invalid guard geometry");
  const sums = new Uint32Array(stride*stride);
  for(let y=0;y<n;y++) for(let x=0;x<n;x++) {
    const k = y*stride+x;
    sums[k+stride+1] = sums[k+stride]+sums[k+1]-sums[k]+Number(data.charCodeAt(y*n+x)!==1);
  }
  const dx=Math.ceil(rx), dy=Math.ceil(ry);
  let result="", protectedCount=0, count=0;
  for(let y=0;y<n;y++) for(let x=0;x<n;x++) {
    if (!data.charCodeAt(y*n+x)) { result+="\x00"; continue; }
    const a=x-dx,b=x+dx+1,c=y-dy,d=y+dy+1;
    const blank = a<0 || c<0 || b>n || d>n ||
      sums[d*stride+b]-sums[c*stride+b]-sums[d*stride+a]+sums[c*stride+a]>0;
    result+=blank?"\x02":"\x01";
    protectedCount+=Number(blank);
    count++;
  }
  return {mask:btoa(result), protectedFraction:protectedCount/Math.max(1,count)};
}

export function guarded(decision:ProfileFilterDecision, radiusX:number, radiusY:number):ProfileFilterDecision {
  const {bounds:roi,resolution:n,mask} = decision.preview;
  if (!roi) throw new Error("Guard requires calibrated capture bounds");
  const applied = decision.preview.previewOnly ? btoa(atob(mask).replaceAll("\x02","\x01")) : mask;
  const margin = erode(applied,n,radiusX/dacCodePitch(roi.x_start,roi.x_end,n),
    radiusY/dacCodePitch(roi.y_start,roi.y_end,n));
  if (margin.protectedFraction === 1) throw new Error("Guard leaves no millable samples");
  return {...decision, preview:{...decision.preview,action:decision.action,...margin,previewOnly:false},
    request:{feedback_mode:"profile_gray_mask",gray_level_range:[1,1],gray_level_skipped:false,
      profile_gray_mask:{roi,resolution:n,pixels:margin.mask}}};
}
