import { test } from "vitest";
import assert from "node:assert/strict";
import {visualFlight, blindOpacity, cueEvents} from "./flash-view.js";
import {createReplayAudio} from "./replay-audio.js";

const flight={t:1,path:[[1,0,0,0],[1.3,500,0,0],[1.4,700,0,0],[1.5,620,0,0]],pop:[2.2,350,0,20]};
const kind="kayo_flash_drive_overhand";
test("infer windup only for shortened fuse with corroborating turn",()=>{
  const view=visualFlight(flight,kind);
  assert.deepEqual(cueEvents(view).map(e=>e[0]),["release","windup","pop"]);
  assert.equal(visualFlight({...flight,pop:[2.6]},kind).bounces.length,0);
  assert.equal(visualFlight({...flight,path:flight.path.slice(0,3)},kind).bounces.length,0);
  assert.equal(visualFlight({...flight,bounces:[[1.65,500,0,20]]},kind).bounces.length,0);
  assert.equal(visualFlight({...flight,bounces:[]},kind).bounces.length,0);
  assert.equal(flight.bounces,undefined);
});
test("recovery is replay-time based and grazes never obscure the whole frame",()=>{
  assert.equal(blindOpacity(1.1,1.89),1);
  assert.equal(blindOpacity(0,1.89),0);
  assert.ok(blindOpacity(.3,1.89)<.5);
  assert.ok(blindOpacity(.06,.06)<.1);
});
test("only the selected flight plays, including at a guided stop",()=>{
  const tones=[], pans=[];
  const param={setValueAtTime(){},exponentialRampToValueAtTime(){}};
  globalThis.addEventListener=()=>{};
  globalThis.window={AudioContext:class {
    sampleRate=4000;currentTime=1;
    createBuffer(){return {getChannelData:()=>new Float32Array(0)};}
    createGain(){return {connect(){},gain:param};}
    createStereoPanner(){return {connect(){},pan:{setValueAtTime(v){pans.push(v);}}};}
    createOscillator(){return {connect(){},start(){},stop(){},frequency:{
      ...param,setValueAtTime(v){tones.push(v);}
    }};}
  }};
  try{
    const audio=createReplayAudio({});
    audio.setRound({flashes:[flight]});
    const alt=visualFlight({...flight,bounces:[[1.4,100,200,0]],pop:[2.2,100,-200,0]},kind);
    const tick=(t,run)=>audio.update(t,run,1,{x:0,y:0,yaw:0},"enemy",flight,alt);
    tick(1,false);
    for(const t of [1.1,1.3,1.45,1.7,2,2.12])tick(t,true);
    tick(2.2,false);
    tick(2.2,false);
    assert.deepEqual(tones,[870,580,1900]);
    assert.ok(pans[1]>0 && pans[2]<0);
    audio.toggle(false);
    tick(1,false);tick(1.05,true);
    assert.equal(tones.length,3);
  } finally {
    delete globalThis.window;
    delete globalThis.addEventListener;
  }
});