import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createServer} from "vite";
import React from "react";
import {renderToStaticMarkup} from "react-dom/server";

test("shared blanking contract, dwell saturation, erosion and shadow replay", async t => {
  const vite = await createServer({configFile:false,server:{middlewareMode:true,watch:null,ws:false},
    optimizeDeps:{noDiscovery:true,include:[]},appType:"custom"});
  t.after(()=>vite.close());
  const load = name => vite.ssrLoadModule("/src/lib/"+name+".ts");
  const {createGrayLevelFilm}=await load("grayLevelFilter/film");
  const film=createGrayLevelFilm(1.5);
  const preview={replay:"previous",mask:btoa("\x01\x02"),protectedFraction:0.5};
  const completed=film({kind:"completed",preview,image:"current",guarded:true},17);
  assert.equal(completed.pass,17);
  assert.equal(completed.completedImage,"current");
  assert.equal(completed.replay,undefined);
  assert.equal(completed.mask,preview.mask);
  assert.equal(completed.protectedFraction,0.5);
  assert.equal(film({kind:"completed",preview,guarded:true},18).completedImage,undefined);
  const data = JSON.parse(readFileSync(new URL("../../../glasgow_service/tests/blanking.json",import.meta.url)));
  const {scaleScanSample} = await load("scanSamples");
  for (const [adc,gray] of data.gray) assert.equal(scaleScanSample(adc*4),gray);
  const {profileBlankLookup} = await load("grayLevelFilter/filter");
  const blank = profileBlankLookup({profile_gray_mask:data.mask,gray_level_range:[255,255],gray_level_skipped:true});
  for (const [x,y,b] of data.points) assert.equal(blank(x+y*16384),b);
  const {millingSpotPositions,millingSpots} = await load("millingLiveView");
  assert.deepEqual([...millingSpotPositions(data.lattice)],[[0,0],[0,0]]);
  assert.deepEqual([...millingSpots(data.lattice)],[[0,0,65535],[0,0,34]]);
  const {erode,advise,guarded} = await load("millingShadow");
  for(const r of [0,.5,1,2]) {
    const mask = erode(btoa("\x01".repeat(49)),7,r,r);
    assert.equal(atob(mask.mask).split("\x01").length-1,(7-2*Math.ceil(r))**2);
  }
  const {decorateSimulationBitmap,rasterRequestWithBitmapSelection} = await load("bitmapVector");
  for (const skip of [true,false]) {
    const bitmap = {pixels:[{value:255,transparent:true,blank:true}]};
    assert.equal(decorateSimulationBitmap(bitmap,[250,255],skip).pixels[0].blank,true);
    await assert.rejects(rasterRequestWithBitmapSelection({}, {}, {isProduction:true,
      grayScaleSelection:[20,50],grayScaleSkipped:skip}),/raster/);
  }
  const mask = btoa("\x01".repeat(25));
  const decision = {action:{mode:"open"}, preview:{resolution:5,mask,
    bounds:{x_start:0,x_end:49,y_start:0,y_end:49}}};
  const g = guarded(decision,5,5);
  assert.equal(g.preview.protectedFraction,16/25);
  assert.equal(profileBlankLookup(g.request)(0),true);
  assert.equal(profileBlankLookup(g.request)(20+20*16384),false);
  assert.throws(()=>guarded(decision,30,30),/no millable/);
  const prior = [{pass:3,direction:1},{pass:9,direction:-1}];
  const {ProfileComparison}=await load("profileGray");
  const compare = new ProfileComparison(scaleScanSample);
  let a;
  for(const [pass,v] of [0,0,12,12].entries()) {
    const frame=Uint16Array.from({length:64*64},(_,i)=>256*(50+(i%64>=8 && i%64<56 ? v : 0)));
    const measurement=compare.measure(frame,64,64,{left:.125,right:.875});
    a=advise(prior,measurement,pass,a);
    assert.equal(a.tiles[0].layer,pass===3?1:0);
  }
  assert.equal(a.tiles[0].rate,1.5);
  const gap = advise(prior,{grayLevel:null,regions:[]},4,a);
  assert.equal(gap.step,0);
  assert.deepEqual(gap.tiles.map(t=>t.layer),a.tiles.map(t=>t.layer));
  // A boundary that arrives on time is due for one pass, then the notice clears.
  const sample = v => ({grayLevel:60,regions:Array.from({length:8},()=>({referenceRelativeGray:v,referenceThreshold:1}))});
  const seen = [0,0,0,0,9000,9000].reduce((log,v,pass)=>
    [...log,advise([{pass:4,direction:1},{pass:10,direction:-1}],sample(v),pass,log.at(-1))],[]);
  assert.equal(seen[4].reason,"Boundary due for review");
  assert.equal(seen[5].reason,"");
  assert.equal(seen[5].tiles[0].layer,1);
  assert.ok(seen[5].step>0);
  const {ShadowPanel}=await vite.ssrLoadModule("/src/components/GrayLevelFilterCard.tsx");
  const {Provider}=await import("react-redux");
  const {configureStore}=await import("@reduxjs/toolkit");
  const store=configureStore({reducer:()=>({locale:{locale:"en"},scan:{phase:"idle"}})});
  const html=renderToStaticMarkup(React.createElement(Provider,{store},
    React.createElement(ShadowPanel,{log:[{...a,reason:"Current warning"},{...a,reason:"Old warning"}]})));
  assert.match(html,/Current warning/);
  assert.match(html,/help-btn/);
  assert.doesNotMatch(html,/Old warning|pass equivalents|shadow__tile/);
});
