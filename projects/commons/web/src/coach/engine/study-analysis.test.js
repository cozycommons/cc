// @vitest-environment node
import assert from "node:assert/strict";
import { test } from "vitest";
import { flashPerspectives, analyze, correction, measure, sightOffset, timeline } from "./study-analysis.js";

const fight = { me:"me", enemy:"them", kind:"death", t:11, enemy_saw:{ you_t:10 } };
const row = (t,x,y,yaw,speed) => [t,x,y,100,yaw,0,0,speed];
const round = {
  start:-3, end:80, flashes:[{ player:"me", t:7, pop:[8,1,2,3] }],
  tracks:{ me:[row(10,0,0,4,150),row(10.4,0,0,2,0)], them:[row(10,1000,0,180,200),row(10.4,1000,20,180,0)] },
  shots:[[10.4,"me",0,0,0,8,8,2,0], [10.5,"me"], [10.6,"me"]],
};
round.shots[1][12]=[{victim:"other",damage:30}];
round.shots[2][12]=[{victim:"them",damage:30}];

test("separates moving bearing, shooter turn, recorded speed and victim-specific damage",()=>{
  const clip=analyze(round,fight);
  assert.equal(clip.at.speed,1.5);
  assert.equal(clip.fire.speed,0);
  assert.equal(clip.hit,2);
  const d=correction(clip.at,clip.fire);
  assert.equal(d.turn,-2);
  assert.ok(d.shift>1 && d.shift<1.2);
  assert.match(d.result,/Still short/);
  assert.deepEqual(clip.marks.map(m=>m.label),["Throw","Pop","Contact","Shot","Hit","Death"]);
});

test("unknown visibility and missing samples never invent an aim grade",()=>{
  for(const enemy_saw of [{you_t:10,smoked:true},{you_t:2},null]) {
    assert.equal(analyze(round,{...fight,enemy_saw}).at,null);
  }
  assert.equal(measure(round,"me","them",17),null);
  assert.equal(correction(null,{}),null);
});

test("horizontal turn crosses the wrap boundary by the short route",()=>{
  const d=correction({yaw:359,bearing:0,x:-1},{yaw:1,bearing:0,x:1});
  assert.equal(d.turn,2);
  assert.match(d.result,/Crossed/);
});

test("the expanded event scrubber round-trips short intervals and clip boundaries",()=>{
  const clip=analyze(round,fight);
  const ruler=timeline(clip);
  for(const t of [clip.from,7,8,9.5,10,10.4,10.45,10.6,11,clip.to])
    assert.ok(Math.abs(ruler.time(ruler.position(t))-t)<1e-8);
  assert.ok(ruler.position(10.6)-ruler.position(10.4)>.1);
});

test("flash POV retains unblinded opponents, excludes allies, dead and missing tracks", () => {
  const players={},tracks={};
  for (const id of ["me","ally","miss","dead","near","hit"]) {
    players[id]={agent:id, team:["me","ally"].includes(id)?"red":"blue"};
    tracks[id]=[[id==="miss"?7:8,0,0,0]];
  }
  const flash={player:"me",pop:[8,1,1,1],hits:[{player:"ally",seconds:1},{player:"hit",seconds:1.8}]};
  const options=flashPerspectives({players,tracks,kills:[{victim:"dead",t:7.9}]},flash);
  assert.deepEqual(options.map(p=>p.id),["hit","near"]);
  assert.equal(options[0].hit.seconds,1.8);
  assert.equal(options[1].hit,undefined);
  assert.deepEqual(flashPerspectives({},undefined),[]);
});


test("a measured first sight takes precedence over the estimated exchange", () => {
  const clip = {metrics_json:{sight_in_round_ms:10000}};
  const duel = analyze(round, {...fight, enemy_saw:{you_t:10.4}}, clip);
  assert.equal(duel.contact, 10);
  assert.equal(sightOffset(clip, {y:-3.6,elevation:0.2}), "3.6° low");
  assert.equal(sightOffset(clip, {y:-14,elevation:12}), "above you");
  assert.equal(sightOffset(clip, {y:11,elevation:-9}), "below you");
  assert.equal(sightOffset(clip, {y:11,elevation:9}), "11.0° high");
});

test("the recorded elevation label wins over an apparent low crosshair", () => {
  const clip = {metrics_json:{height_difference:"above you", sight_v_deg:-14}};
  assert.equal(sightOffset(clip), "above you");
  assert.equal(sightOffset(clip, {y:-14,elevation:0}), "above you");
  assert.equal(sightOffset({}), "");
});
