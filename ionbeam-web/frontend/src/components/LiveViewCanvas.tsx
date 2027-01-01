import {profileReplayPatternKey, profileSeriesKey, profileTechnologyNode} from "../lib/profileScope";
import {patternBounds} from "../lib/processingPatterns";
import { isMillingChangeHighlighted } from "../lib/millingChange";
import { sharpenGrayImage } from "../lib/sharpenGray";
import { CHANGE_ZERO, LIVE_FULL_SCALE, liveAutoLevels, liveChanges, liveStatistics, normalizedLiveGray, retainLiveContrast } from "../lib/liveContrast";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useAppSelector, useAppWorkspace } from "../store";
import { useTranslation } from "../i18n";
import { useLevelSetting } from "../hooks/useLevelSetting";
import { levelGray, type ResolvedLevels } from "../lib/displayLevels";
import { liveViewWindow, defaultLiveViewOffset, circularLiveViewBounds, millingPreviewCoverage, millingDisplaySamples } from "../lib/millingLiveView";
import { imageWorldBounds, viewportBounds, worldToCanvasX, worldToCanvasY } from "../lib/roiGeometry";
import { LevelWedge } from "./LevelWedge";
import { LIVE_VIEW_CAPTURE_EVENT, type LiveViewCaptureRequest, type LiveViewRaster } from "../lib/liveViewCapture";

type Point = {x:number;y:number};
/** Transparent, detector-only preview. Dragging relocates its display, never the milling path. */
export function LiveViewCanvas({contrastHost, toolsHost, pointerWorld}: {contrastHost: HTMLElement|null; toolsHost:HTMLElement|null; pointerWorld:(x:number,y:number)=>Point}) {
  const {t}=useTranslation();
  const workspace=useAppWorkspace();
  const roi=useAppSelector(s=>s.scan.roi),patterns=useAppSelector(s=>s.processing);
  const threshold=useAppSelector(s=>s.exposure.millingChangeThresholdPercent);
  const zoom=useAppSelector(s=>s.exposure.viewZoom),rawFrame=useAppSelector(s=>s.image.millingFrame);
  // Replay supplies a PNG instead of detector samples. Follow acquisition
  // independently of the frame being inspected in FilterHistory.
  const replayKey = useAppSelector(s => ["running", "paused"].includes(s.exposure.phase)
    ? profileReplayPatternKey(s, true) : null);
  const replayRoi = replayKey ? patterns.instances[replayKey]?.roi : null;
  const replayImage = useAppSelector(s => {
    if (!replayKey) return null;
    const key = profileSeriesKey(replayKey, profileTechnologyNode(patterns.instances[replayKey]));
    const sample = s.exposure.profileSeries[key]?.samples.at(-1);
    return sample && "replayIndex" in sample ? sample.imageData : null;
  });
  const frame=!replayKey && rawFrame?.key.startsWith(`${patterns.activeKey}:`)?rawFrame:null;
  const completedPassCount=frame?.completedPassCount??(frame?.passComplete?(frame.pass??0):0);
  const completedImage = useRef<{frame: typeof frame; raster: LiveViewRaster} | null>(null);
  const canvasRef=useRef<HTMLCanvasElement|null>(null);
  const [offset,setOffset]=useState<Point|null>(null);
  const drag=useRef<{start:Point;offset:Point}|null>(null);
  const shapeKey=JSON.stringify([frame?.key,frame?.bounds,frame?.lattice?.shape,replayKey,replayRoi]);
  useEffect(()=>{setOffset(null);},[shapeKey]);
  // Content geometry is frozen with the exposure lattice. The regular image
  // supplies only the coordinate system for placing this movable overlay.
  const source=replayImage && replayRoi ? patternBounds(replayRoi) : frame?.bounds ?? null;
  const field=imageWorldBounds(roi),viewport=viewportBounds(roi);
  const sizing=source && frame?.lattice?.shape.kind==="ellipse" ? circularLiveViewBounds(source,field,viewport,zoom) : source;
  const placement=offset ?? (sizing?defaultLiveViewOffset(sizing,zoom,field):{x:0,y:0});
  const window=sizing?liveViewWindow(sizing,zoom,field,placement):null;
  const [mode,setMode]=useState<"auto"|"change"|"normalize">("auto");
  const deltaEnhancementAvailable=Boolean(frame && frame.pass>1 && threshold>0);
  const effectiveMode=deltaEnhancementAvailable?mode:"auto";
  const [rawSetting,setRawSetting]=useLevelSetting("milling-live");
  const [deltaSetting,setDeltaSetting]=useLevelSetting("milling-change");
  const setting=effectiveMode==="change"?deltaSetting:rawSetting;
  const setSetting=effectiveMode==="change"?setDeltaSetting:setRawSetting;
  const [strength,setStrength]=useState(75);
  const [autoWindowPercent,setAutoWindowPercent]=useState(12);
  const [sharpness,setSharpness]=useState(50);
  const [band,setBand]=useState<[number,number]>([0,16383]),[bandEnabled,setBandEnabled]=useState(true);
  const minimumWindow=Math.round((effectiveMode==="change"?LIVE_FULL_SCALE*2:LIVE_FULL_SCALE)*autoWindowPercent/100);
  const rawStats=useMemo(()=>liveStatistics(frame?.pixels??[],frame?.valid??[]),[frame,completedPassCount]);
  // Use a complete exposure for automatic contrast once it is available.
  // Mixing retained pixels with a partially replaced pass shifts the quantiles
  // during acquisition and can undo the enhancement at the next pass boundary.
  const completedStats=useMemo(()=>frame?.completedMeans&&frame?.completedValid
    ?liveStatistics(frame.completedMeans,frame.completedValid):null,
    [frame?.completedMeans,frame?.completedValid,completedPassCount]);
  const changes=useMemo(()=>liveChanges(frame?.pixels??[],frame?.valid??[],frame?.sums,frame?.counts,frame?.previousMeans,frame?.previousValid,frame?.previousCounts),[frame,completedPassCount]);
  const changeStats=useMemo(()=>liveStatistics(changes.values,changes.valid,[0,LIVE_FULL_SCALE*2],LIVE_FULL_SCALE*2),[changes]);
  const sampleBand: [number,number]=bandEnabled?[band[0]*4,band[1]*4]:[0,LIVE_FULL_SCALE];
  const selectedStats=useMemo(()=>liveStatistics(frame?.pixels??[],frame?.valid??[],sampleBand),[frame,band[0],band[1],bandEnabled]);
  const stats=effectiveMode==="change"?changeStats:rawStats;
  // Keep the wedge spectrum in sync with the white pixels promoted by the
  // Change threshold in the LiveView image. Auto levels still use the
  // unmodified detector statistics so moving the threshold cannot shift them.
  const spectrumStats=useMemo(()=>{
    const sourceValues=effectiveMode==="change"?changes.values:frame?.pixels??[];
    const valid=effectiveMode==="change"?changes.valid:frame?.valid??[];
    const values=new Float64Array(sourceValues.length);
    const fullScale=effectiveMode==="change"?LIVE_FULL_SCALE*2:LIVE_FULL_SCALE;
    
    for(let i=0;i<sourceValues.length;i++)if(valid[i])
      {
        const change=frame?.changePercent[i]??-1;
        if(isMillingChangeHighlighted(change,threshold))values[i]=fullScale;
        else values[i]=sourceValues[i];
      }
    return liveStatistics(values,valid,[0,fullScale],fullScale);
  },[frame,effectiveMode,changes,threshold]);
  const automaticStats=effectiveMode==="change"?changeStats:completedStats??rawStats;
  const retainedContrast=useRef<{key:string;pass:number;completedPass:number;raw:ResolvedLevels|null;change:ResolvedLevels|null}>({key:"",pass:0,completedPass:0,raw:null,change:null});
  // A changed minimum auto window invalidates retained narrower levels. Keep
  // the new floor effective immediately when the operator moves its handle.
  const contrastKey=JSON.stringify([frame?.key,frame?.referenceKey,frame?.bounds,autoWindowPercent]);
  if (retainedContrast.current.key!==contrastKey || !rawStats.count || (frame?.pass??0)<retainedContrast.current.pass)
    retainedContrast.current={key:contrastKey,pass:frame?.pass??0,completedPass:0,raw:null,change:null};
  retainedContrast.current.pass=frame?.pass??0;
  const channel=effectiveMode==="change"?"change":"raw";
  const candidate=liveAutoLevels(automaticStats,minimumWindow,effectiveMode==="change");
  const completedPass=retainedContrast.current.completedPass??0;
  // passComplete is cleared as soon as the next pass begins. Use the
  // monotonic counter so React batching cannot lose the just-completed pass.
  const completedPassAdvanced=completedPassCount>completedPass;
  const passesToStrengthen=completedPassAdvanced
    ?Math.max(1,completedPassCount-completedPass):0;
  const progressiveFactor=setting.mode==="auto"?Math.pow(0.85,passesToStrengthen):1;
  const autoLevels=automaticStats.count?retainLiveContrast(retainedContrast.current[channel],candidate,progressiveFactor,minimumWindow)
    :retainedContrast.current[channel]??candidate;
  if (automaticStats.count && setting.mode==="auto") retainedContrast.current[channel]=autoLevels;
  if(completedPassAdvanced)retainedContrast.current.completedPass=completedPassCount;
  const levels=setting.mode==="auto"?autoLevels:setting;
  const aroundMean=()=>{
    const mean=rawStats.mean/4,radius=Math.max(8,rawStats.deviation/4);
    setBand([Math.max(0,Math.floor(mean-radius)),Math.min(16383,Math.ceil(mean+radius))]);setBandEnabled(true);
  };
  const coverage=useMemo(()=>frame?.lattice&&frame.projection ? millingPreviewCoverage(
    frame.lattices??[frame.lattice],frame.projection,frame.bounds,Math.min(frame.resolution,640))
    :null,[frame?.lattice,frame?.lattices,frame?.projection,frame?.bounds,frame?.resolution]);
  const display=useMemo(()=>frame&&coverage ? millingDisplaySamples(
    effectiveMode==="change"?changes.valid:frame.valid,frame.changePercent,frame.resolution,
    coverage.mask,coverage.resolution,coverage.radius):null,[frame,coverage,effectiveMode,changes]);
  const histogram=spectrumStats.histogram;
  const cx=(x:number)=>worldToCanvasX(x,field,viewport),cy=(y:number)=>worldToCanvasY(y,field,viewport);
  useEffect(()=> {
    const canvas=canvasRef.current,ctx=canvas?.getContext("2d");
    if(!canvas||!ctx)return;
    ctx.clearRect(0,0,640,640);
    if(!frame||!window||!source||!display || !frame.key.startsWith(`${patterns.activeKey}:`))return;
    const edge=display?.resolution??frame.resolution;
    const scratch=document.createElement("canvas");scratch.width=scratch.height=edge;
    const c=scratch.getContext("2d");if(!c)return;
    const image=c.createImageData(edge,edge);
    for(let pIndex=0;pIndex<edge*edge;pIndex++) {
      const i=display?display.owners[pIndex]:((effectiveMode==="change"?changes.valid[pIndex]:frame.valid[pIndex])?pIndex:-1);
      if(i<0)continue;
      const gray=effectiveMode==="change"?levelGray(changes.values[i],levels.low,levels.high):effectiveMode==="normalize"&&bandEnabled?
        normalizedLiveGray(frame.pixels[i],levels,selectedStats,sampleBand,strength,minimumWindow):levelGray(frame.pixels[i],levels.low,levels.high),p=pIndex*4;
      image.data[p]=image.data[p+1]=image.data[p+2]=gray;
      image.data[p+3]=255;
    }
    sharpenGrayImage(image.data,edge,edge,sharpness);
    // Keep the completed grayscale image before drawing colored change markers.
    if (frame.passComplete) {
      const gray = new Uint8Array(edge * edge);
      const valid = new Uint8Array(gray.length);
      for (let i = 0; i < gray.length; i++) {
        gray[i] = image.data[4 * i];
        valid[i] = image.data[4 * i + 3];
      }
      completedImage.current = {frame, raster: {resolution: edge, gray, valid}};
    }
    if(deltaEnhancementAvailable&&threshold>0)for(let pIndex=0;pIndex<edge*edge;pIndex++) {
      const i=display?display.owners[pIndex]:(frame.valid[pIndex]?pIndex:-1);
      if(i<0)continue;
      const changePercent=display?.highlight[pIndex]??frame.changePercent[i];
      if(isMillingChangeHighlighted(changePercent,threshold)) {
        const p=pIndex*4;image.data[p]=124;image.data[p+1]=252;image.data[p+2]=0;
      }
    }
    c.putImageData(image,0,0);
    // The scratch image already spans frame.bounds, including the shared
    // union bounds used by stair-cut steps. Fit that complete image into the
    // display window; mapping through the UI pattern bounds crops calibrated
    // circles when the physical X/Y scales differ.
    ctx.save();
    ctx.beginPath();
    ctx.rect(cx(window.x_start),cy(window.y_start),cx(window.x_end)-cx(window.x_start),cy(window.y_end)-cy(window.y_start));
    ctx.clip();
    ctx.imageSmoothingEnabled=false;
    ctx.drawImage(scratch,cx(window.x_start),cy(window.y_start),cx(window.x_end)-cx(window.x_start),cy(window.y_end)-cy(window.y_start));
    ctx.restore();
  },[frame,completedPassCount,display,threshold,sharpness,levels.low,levels.high,deltaEnhancementAvailable,shapeKey,zoom,offset,roi,effectiveMode,changes,selectedStats,band[0],band[1],bandEnabled,strength,minimumWindow]);
  useEffect(() => {
    const capture = (event: Event) => {
      const request = (event as CustomEvent<LiveViewCaptureRequest>).detail;
      const canvas = canvasRef.current;
      if (!request || request.workspace !== workspace || !canvas || !frame?.passComplete || frame.key !== request.key || frame.revision !== request.revision ||
          !window || !source || !display || !frame.valid.some(Boolean) || !frame.counts.some(count => count > 0)) return;
      if (request.raster && completedImage.current?.frame === frame) {
        request.raster(completedImage.current.raster);
        return;
      }
      const left = Math.floor(cx(window.x_start)), top = Math.floor(cy(window.y_start));
      const right = Math.ceil(cx(window.x_end)), bottom = Math.ceil(cy(window.y_end));
      if (left < 0 || top < 0 || right > canvas.width || bottom > canvas.height || right <= left || bottom <= top) return;
      const copy = document.createElement("canvas");
      copy.width = right - left; copy.height = bottom - top;
      const context = copy.getContext("2d");
      if (!context) return;
      context.drawImage(canvas, left, top, copy.width, copy.height, 0, 0, copy.width, copy.height);
      request.reply({image: copy.toDataURL("image/png"), width: copy.width, height: copy.height,
        bounds: {...source}, displayBounds: {...window}});
    };
    globalThis.window.addEventListener(LIVE_VIEW_CAPTURE_EVENT, capture);
    return () => globalThis.window.removeEventListener(LIVE_VIEW_CAPTURE_EVENT, capture);
  }, [workspace, frame, display, shapeKey, zoom, offset, roi]);
  return <>
    <div className="milling-live-layer" aria-label="LiveViewCanvas"
      data-pass={frame?.pass??0} data-completed-pass={completedPassCount}>
      <canvas ref={canvasRef} width={640} height={640} aria-label="Milling spot feedback image" />
      {window && <div className="milling-live-window" role="group" aria-label="Draggable LiveView rectangle"
        style={{left:`${cx(window.x_start)/6.4}%`,top:`${cy(window.y_start)/6.4}%`,width:`${(cx(window.x_end)-cx(window.x_start))/6.4}%`,height:`${(cy(window.y_end)-cy(window.y_start))/6.4}%`}}
        onPointerDown={e=>{if(e.button!==0)return;e.preventDefault();e.stopPropagation();drag.current={start:pointerWorld(e.clientX,e.clientY),offset:placement};e.currentTarget.setPointerCapture(e.pointerId);}}
        onPointerMove={e=>{if(!drag.current)return;const p=pointerWorld(e.clientX,e.clientY);setOffset({x:drag.current.offset.x+p.x-drag.current.start.x,y:drag.current.offset.y+p.y-drag.current.start.y});}}
        onPointerUp={()=>{drag.current=null;}} onPointerCancel={()=>{drag.current=null;}}>
        {replayImage && <img src={replayImage} alt="" draggable={false}
          style={{width:"100%",height:"100%",display:"block",pointerEvents:"none"}} />}
        <span>LiveView · {zoom}×</span>
      </div>}
    </div>
    {contrastHost && createPortal(<div className="live-contrast-control">
      <label className="live-contrast-mode">
        <select aria-label="LiveView contrast mode" value={effectiveMode} disabled={!deltaEnhancementAvailable} onChange={e=>{
          const next=e.target.value as typeof mode;setMode(next);if(next==="normalize"&&rawStats.count)aroundMean();
        }}>
          <option value="auto">Enhanced Auto</option><option value="change">Change</option><option value="normalize">Normalize range</option>
        </select>
      </label>
      <LevelWedge histogram={histogram} levels={levels}
        fullScale={effectiveMode==="change"?LIVE_FULL_SCALE*2:LIVE_FULL_SCALE} codeOffset={effectiveMode==="change"?CHANGE_ZERO:0}
        autoWindow={setting.mode==="auto"?minimumWindow:undefined}
        sharpness={sharpness} onSharpnessChange={setSharpness}
        onAutoWindowChange={width=>setAutoWindowPercent(Math.max(2,Math.min(50,width/(effectiveMode==="change"?LIVE_FULL_SCALE*2:LIVE_FULL_SCALE)*100)))}
        auto={setting.mode==="auto"} onChange={next=>setSetting({mode:"manual",...next})} onAuto={()=>setSetting({mode:"auto"})}
        disabled={!stats.count||!source}/>
    </div>,contrastHost)}
    {toolsHost&&effectiveMode==="normalize"&&createPortal(<div className="live-normalize-toolbar">
      <label><input type="checkbox" aria-label="Enable LiveView normalization range" checked={bandEnabled} onChange={e=>setBandEnabled(e.target.checked)}/> Brighten range (ADC)</label>
      <div className="live-normalize-range">
        <div className="vector-gray-levels__values"><span>{band[0]}</span><span>{band[1]}</span></div>
        <div className="vector-gray-levels__slider">
          <div className="vector-gray-levels__track"/><div className="vector-gray-levels__selection" style={{left:`${band[0]/16383*100}%`,width:`${(band[1]-band[0])/16383*100}%`}}/>
          <input className="vector-gray-levels__range" type="range" min={0} max={16383} step={1} value={band[0]} disabled={!bandEnabled} aria-label="LiveView normalization minimum ADC" onChange={e=>setBand([Math.min(Number(e.target.value),band[1]),band[1]])}/>
          <input className="vector-gray-levels__range" type="range" min={0} max={16383} step={1} value={band[1]} disabled={!bandEnabled} aria-label="LiveView normalization maximum ADC" onChange={e=>setBand([band[0],Math.max(band[0],Number(e.target.value))])}/>
        </div>
      </div>
      <button type="button" className="btn btn--ghost" disabled={!rawStats.count} onClick={aroundMean}>Around mean</button>
      <label>Brightness <input type="range" min={0} max={100} value={strength} aria-label="LiveView normalization brightness" onChange={e=>setStrength(Number(e.target.value))}/><output>{strength}%</output></label>
      <button type="button" className="btn btn--ghost" onClick={()=>{setBand([0,16383]);setBandEnabled(true);setStrength(75);setSetting({mode:"auto"});}}>Reset</button>
      <span role="status">{!bandEnabled?"Range brightening off":selectedStats.count?`Mean ${(selectedStats.mean/4).toFixed(1)} ADC · ${selectedStats.count.toLocaleString()} preview pixels`:"No acquired pixels in range"}</span>
    </div>,toolsHost)}
  </>;
}
