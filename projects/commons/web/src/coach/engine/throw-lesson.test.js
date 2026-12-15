import { test } from "vitest";
import assert from "node:assert/strict";
import { comparisonTime, practiceAim, practiceTrial } from "./throw-lesson.js";

test("practice keeps movement, turns by the shortest arc and returns to recorded aim",()=>{
  const recorded=Object.freeze([7.1,12,34,56,359,8,0,507]);
  const target=[1,28];
  const mid=practiceAim(recorded,target,-.275);
  assert.equal(mid[4],360);
  const release=practiceAim(recorded,target,0);
  assert.deepEqual(release,[7.1,12,34,56,361,28,0,507]);
  for(const age of [-1,.48,1])assert.equal(practiceAim(recorded,target,age),recorded);
});

test("a trial replaces only the selected flash and starts recovery at its own pop",()=>{
  const original={hits:[{player:"me",seconds:.06}],pop:[8.11,0,0,0]};
  const data={path:[[7.1,1,2,3]],pop:[8.54,1,2,3],pov:{blind:true,reference:{seconds:1.57}}};
  const trial=practiceTrial(original,data,"skye");
  assert.equal(trial.source,original);
  assert.deepEqual(trial.f.hits,[{player:"skye",t:8.54,seconds:1.57}]);
  assert.equal(original.hits[0].player,"me");
  for(const blind of [null,false]){
    data.pov.blind=blind;
    assert.deepEqual(practiceTrial(original,data,"skye").f.hits,[]);
  }
  data.pov={blind:true,reference:{seconds:null}};
  assert.deepEqual(practiceTrial(original,data,"skye").f.hits,[]);
});

test("compare lands between first sightings on the shared clock, before either pop",()=>{
  const flash={t:7.1,pop:[8.11]};
  const pov={recordedWarning:380,warning:250};
  const trial={end:[8.1],f:{pov}};
  assert.ok(Math.abs(comparisonTime(flash,trial)-7.79)<.001);
  trial.end=[8.54];
  pov.warning=1269;
  assert.ok(comparisonTime(flash,trial)<7.73);
  pov.warning=null;
  assert.equal(comparisonTime(flash,trial),null);
});
