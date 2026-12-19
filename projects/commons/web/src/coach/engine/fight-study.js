import { coachFetch } from "./coachBridge.js";
import { makeCoverage } from "./coverage.js";
import { throwLesson } from "./throw-lesson.js";
import { comparison as createComparison } from "./what-if.js";
import { flashPerspectives, analyze, correction, fights, nearest, sightOffset, timeline, wrap } from "./study-analysis.js";

const paths = {
  play:"M7 4v16l13-8z", pause:"M8 5v14M16 5v14", prev:"M5 5v14M19 5L9 12l10 7z",
  next:"M19 5v14M5 5l10 7-10 7z", loop:"M20 10V8a3 3 0 0 0-3-3H4m3-3L4 5l3 3M4 14v2a3 3 0 0 0 3 3h13m-3-3 3 3-3 3",
  volume:"M3 9h4l5-4v14l-5-4H3zM16 8q4 4 0 8M19 5q7 7 0 14",
  back:"M20 12H4m7-7-7 7 7 7", forward:"M4 12h16m-7-7 7 7-7 7",
  focus:"M9 4H4v5M15 4h5v5M4 15v5h5M20 15v5h-5M12 9v6m-3-3h6",
};
const icon = id => '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="' + paths[id] + '"/></svg>';
const button = (id, text) => '<button type="button" id="fs-' + id + '" title="' + text + '" aria-label="' + text + '">' + icon(id) + '</button>';
const $ = id => document.getElementById("fs-" + id);
const clock = t => (t < 0 ? "−" : "") + String(Math.floor(Math.abs(t) / 60)).padStart(2,"0") + ":" + (Math.abs(t) % 60).toFixed(2).padStart(5,"0");
const direction = d => Math.abs(d).toFixed(1) + "° " + (d < 0 ? "left" : "right");
function put(id, value) {
  if ($(id).textContent !== value) $(id).textContent = value;
}

export function createStudy(api) {
  let r, duel, ruler, mode = "watch", alt = false, preview = null, speed = 1, looping = false;
  let guide = null, review = null;
  let predicting = false, guess = null, hold = 0.5;
  let compared, comparison, pending = 0, loading = false, notice = "", lastPlaying, lastNote, lastGraph;
  let active = true;
  let currentClip, phase, freezeTimer;
  const playlist = api.playlist;
  function clearFreeze() {
    clearTimeout(freezeTimer);
    phase = null;
  }
  api.signal.addEventListener("abort", clearFreeze);
  const { visual, qs, stage, hostEl, signal } = api;
  const stageHomeParent = stage.parentElement;
  const stageHomeNext = stage.nextSibling;
  const main = document.createElement("div");
  main.id = "fs-shell";
  (hostEl || document.body).append(main);
  main.innerHTML = `
    <div id="fs-subbar">
      <div id="fs-modes">${["Watch","Aim","Movement","Utility","Opponent"].map(m=>'<button type="button" data-mode="'+m.toLowerCase()+'">'+m+'</button>').join("")}</div>
      <div class="fs-fights">${button("back","Previous fight")}<select id="fs-fight" aria-label="Fight"></select>${button("forward","Next fight")}</div>
    </div>
    <div id="fs-unavailable" role="status" hidden></div>
    <div id="fs-style" hidden role="group" aria-label="Flash presentation">
      <button type="button" id="fs-game">Game view</button><button type="button" id="fs-study">Analysis</button>
      <select id="fs-listen" aria-label="Flash audio" hidden><option value="actual">Hear original</option><option value="trial">Hear trial</option></select>
    </div>
    <div id="fs-film"></div>
    <div id="fs-strip">
      <div id="fs-marks"></div>
      <input type="range" id="fs-seek" min="0" max="1" step=".0001" aria-label="Seek between events">
      <div class="fs-controls"><button type="button" id="fs-tools" aria-expanded="false">More</button><time id="fs-clock"></time><nav>${button("prev","Previous event")}${button("play","Play")}${button("next","Next event")}</nav>
        <div>${button("volume","Directional sound")}<button type="button" id="fs-rate" title="Playback speed">1×</button>${button("loop","Loop clip")}${button("focus","Expand viewer")}</div>
      </div>
    </div>
    <div id="fs-lesson"><div class="fs-copy"><small id="fs-tag"></small><h2 id="fs-head"></h2><p id="fs-note"></p></div>
    <button type="button" id="fs-guide" hidden></button><div id="fs-analysis"><div id="fs-chart"></div>
      <label id="fs-hold" hidden>Adjust hold <input id="fs-amount" type="range" min="10" max="100" value="50" step="5"><output id="fs-percent">50%</output></label>
      <div id="fs-adjust" hidden><label>Yaw <input id="fs-yaw" type="range" min="-75" max="75" value="0"><output id="fs-y"></output></label>
      <label>Pitch <input id="fs-pitch" type="range" min="-55" max="55" value="0"><output id="fs-p"></output></label>
      <select id="fs-kind" aria-label="Throw type"><option value="overhand">Overhand</option><option value="underhand">Underhand</option></select></div>
    </div>
    <div class="fs-actions"><button type="button" id="fs-check" hidden>Check coverage</button><button type="button" id="fs-predict">Call the angle</button><button type="button" id="fs-alt"></button><button type="button" hidden id="fs-compare"></button><button type="button" id="fs-replay">Replay approach</button></div></div>`;
  $("film").append(stage);
  stage.insertAdjacentHTML("beforeend", '<div id="fs-view"></div><div id="fs-state"></div><button id="fs-place" aria-label="Mark the expected head position" hidden></button>');
  const pov=document.createElement("select");
  pov.setAttribute("aria-label","Enemy POV");
  pov.id="fs-pov";
  $("modes").append(pov);
  pov.onchange=()=>{
    if (review?.pid && review.pid!==pov.value) {
      review=null;
      lastNote=null;
    }
    switchMode("opponent");
  };
  function selectedOpponent(){
    return duel.perspectives?.find(p=>p.id===pov.value);
  }
  if ($("tools")) {
    $("tools").onclick=()=>{
      $("tools").setAttribute("aria-expanded",main.classList.toggle("show-tools"));
      window.dispatchEvent(new Event("resize"));
    };
  }
  const pair=createComparison(main,api,()=>{
    guide=true;
    switchMode("watch");
    jump(duel.flash.t);
  },()=>{
    pov.value=duel.lastOpponent;
    switchMode("opponent");
    jump(duel.flash.t);
  });
  let original=null;
  const teaching=throwLesson(main,api,(player,pop,repeat,time,play,compareAt)=>{
    api.view(player);
    duel.from=Math.max(r.start,duel.flash.t-.75);
    duel.to=Math.min(r.end,Math.max(duel.flash.t+2.25,pop+.6));
    const marks=original.marks.slice();
    if(compareAt!=null)marks.push({t:compareAt,label:"Compare"});
    duel.marks=marks.map(m=>m.label==="Pop"?{...m,t:pop}:m)
      .filter(m=>m.t<=duel.to).sort((a,b)=>a.t-b.t);
    renderMarks();
    looping=repeat;
    $("loop").setAttribute("aria-pressed",looping);
    jump(time??duel.from,play);
    window.dispatchEvent(new Event("resize"));
  },paired=>{
    const agent=teaching.agent;
    exitTeaching();
    pov.value=agent.id;
    switchMode(paired?"opponent":"watch");
    if(paired){pair.start("recorded");syncStyle();}
    jump(duel.flash.t);
  });
  function exitTeaching(){
    if(!teaching.active)return;
    teaching.reset();
    looping=original.looping;
    $("loop").setAttribute("aria-pressed",looping);
    Object.assign(duel,original.range);
    duel.marks=original.marks;
    original=null;
    renderMarks();
    api.play(false);
  }
  async function teach(chapter=0,time,agent=selectedOpponent() || duel.perspectives[0]){
    const flash=duel.flash;
    if(!agent || !flash)return;
    const kind=$("kind").value,yaw=+$("yaw").value,pitch=+$("pitch").value;
    const id=++pending;
    api.play(false);
    put("teach","Preparing lesson…");
    $("teach").disabled=true;
    try{
      const res=await coachFetch("/api/replays/"+encodeURIComponent(r.match_id)+"/rounds/"+r.round+"/flashes",{
        method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({index:r.flashes.indexOf(flash),observer:agent.id,reaction:"recorded",kind,yaw,pitch})
      });
      const data=await res.json();
      if(signal.aborted || id!==pending || !$("teach") || kind!==$("kind").value || yaw!==+$("yaw").value || pitch!==+$("pitch").value)return;
      if(!res.ok || !data.pov || !data.path?.length)throw Error(data.error||"No flight available");
      guide=review=null;
      switchMode("watch");
      original={range:{from:duel.from,to:duel.to},marks:duel.marks,looping};
      teaching.start(r,flash,agent,data,kind,yaw,pitch,chapter,time);
    }catch(e){
      if(!signal.aborted && id===pending && $("teach")){
        put("teach","Retry lesson");
        put("state",e.message);
        if(!pair.active && mode==="opponent"){pair.start("recorded");syncStyle();}
      }
    }finally{
      if(!signal.aborted && $("teach")){
        $("teach").disabled=false;
        if($("teach").textContent==="Preparing lesson…")put("teach","Teach me this throw");
      }
    }
  }
  $("teach").onclick=()=>teach();
  let useGame=qs.get("style")!=="analysis";
  function syncStyle(){
    const enabled=mode==="opponent" && selectedOpponent() && /kayo_flash/i.test(String(duel.flash?.kind || ""));
    $("style").hidden=!enabled;
    // Hide local-only tucked-hold control (not backed in cloud mode).
    cover.hidden = true;
    $("listen").hidden=!enabled || !useGame || !pair.active;
    main.classList.toggle("game-pov",!!enabled && useGame);
    $("game").setAttribute("aria-pressed",useGame);
    $("study").setAttribute("aria-pressed",!useGame);
    lastNote=null;
    api.invalidate();
  }
  $("game").onclick=()=>{useGame=true;syncStyle();};
  $("study").onclick=()=>{useGame=false;syncStyle();};
  $("listen").onchange=()=>api.invalidate();
  $("pair").addEventListener("click",()=>{clearCover();syncStyle();});
  $("return").addEventListener("click",syncStyle);
  let savedClip=null, savedHold=0;
  const coverage=makeCoverage(main,api,(flash,pop,time,play)=>{
    duel.from=Math.max(r.start,flash.t-.4);
    duel.to=Math.min(r.end,pop+.75);
    duel.marks=[{t:flash.t,label:"Throw"},{t:pop,label:"Pop"}];
    renderMarks();
    jump(time,play);
    window.dispatchEvent(new Event("resize"));
  },adjust=>{
    const previous=savedClip.mode;
    savedHold=coverage.index;
    exitCoverage();
    switchMode(adjust?"utility":previous);
    if(adjust && !alt)$("alt").click();
    jump(duel.flash.t);
    window.dispatchEvent(new Event("resize"));
  });
  function exitCoverage(){
    if(!savedClip)return;
    coverage.clear();
    Object.assign(duel,savedClip.range);
    savedClip=null;
    renderMarks();
    api.play(false);
  }
  async function checkCoverage(trial,index,time){
    if(!duel.flash?.pop || savedClip)return;
    savedClip={mode,range:{from:duel.from,to:duel.to,marks:duel.marks}};
    guide=review=null;
    switchMode("watch");
    await coverage.open(r,duel.flash,trial,index,time);
  }
  const settings=()=>({kind:$("kind").value,yaw:+$("yaw").value,pitch:+$("pitch").value});
  $("check").onclick=()=>checkCoverage(mode==="utility" && alt?settings():null,savedHold);
  $("check-pair").onclick=()=>checkCoverage(settings(),savedHold);
  let tucked=null, holdRequest=null;
  const cover=document.createElement("div");
  cover.id="fs-cover";
  cover.hidden=true;
  cover.innerHTML='<button aria-pressed="false">What if they tucked?</button><span role="status"></span>';
  $("film").before(cover);
  const tuck=cover.querySelector("button"), coverNote=cover.querySelector("span");
  function clearCover(){
    holdRequest?.abort();
    holdRequest=null;
    tucked=null;
    tuck.disabled=false;
    tuck.setAttribute("aria-pressed","false");
    tuck.textContent="What if they tucked?";
    coverNote.textContent="";
    lastNote=null;
    api.invalidate();
  }
  tuck.onclick=async()=>{
    if(tucked){clearCover();sync();return;}
    const enemy=selectedOpponent()?.id || duel.enemy;
    const flash=selectedOpponent()?duel.flash:null;
    const at=flash?.pop?.[0] ?? duel.contact ?? Math.max(duel.from,duel.t-.5);
    const params=new URLSearchParams({observer:enemy,player:duel.me,at});
    if(flash)params.set("flash",r.flashes.indexOf(flash));
    const request=holdRequest=new AbortController();
    tuck.disabled=true;
    coverNote.textContent="Checking nearby cover…";
    api.play(false);
    try{
      const res=await coachFetch("/api/replays/"+encodeURIComponent(r.match_id)+"/rounds/"+r.round+"/hold?"+params,{signal:request.signal});
      const result=await res.json();
      if(holdRequest!==request)return;
      if(!res.ok)throw Error(result.error||"Cover check unavailable.");
      tucked=result;
      tuck.textContent="Back to recording";
      tuck.setAttribute("aria-pressed","true");
      coverNote.textContent="Hypothetical · "+result.distance.toFixed(1)+" m away";
      put("view",r.players[enemy].agent+" / Tucked");
      lastNote=null;
      jump(at);
    }catch(e){
      if(holdRequest===request)coverNote.textContent=e.message;
    }finally{
      if(holdRequest===request)tuck.disabled=false;
    }
  };
  function showCover(t){
    const row=nearest(tucked.views,t);
    const sight=row?.[1];
    const key="cover/"+sight;
    if(lastNote===key)return;
    lastNote=key;
    put("replay","Replay from cover");
    put("tag","Hypothetical hold · static cover");
    put("head",sight==null?"Outside the sampled window":sight?"Your head is in view":"Your head is out of sight");
    const warning=tucked.warning==null?"":" About "+tucked.warning+" ms of visual warning.";
    const pop=tucked.direct==null?"":tucked.direct?"The pop is in view."+warning+" ":"No direct view of the pop. ";
    put("note",pop+"Holding a nearby recorded spot, facing your position at "+(tucked.direct==null?"contact":"the pop")+". Blind effects and reactions are omitted.");
    $("guide").hidden=$("compare").hidden=true;
  }
  function sync() {
    clearCover();
    const { me, flash } = duel;
    const enemy = selectedOpponent()?.id || duel.enemy;
    if (mode==="opponent") duel.lastOpponent=enemy;
    pov.hidden=!duel.perspectives?.length;
    main.classList.toggle("flash-clip",!pov.hidden);
    if (!pov.hidden) {
      if (mode!=="opponent") pov.value="";
      pov.classList.toggle("active",mode==="opponent");
    }
    const free = mode === "movement" || mode === "utility";
    api.view(free ? null : mode === "opponent" ? enemy : me);
    for (const b of $("modes").querySelectorAll("button")) {
      b.hidden=!pov.hidden && !["watch","utility"].includes(b.dataset.mode);
      if (b.dataset.mode==="watch") b.textContent=pov.hidden?"Watch":"My POV";
      b.setAttribute("aria-pressed", b.dataset.mode === mode);
      const unavailable = (b.dataset.mode === "utility" && !(flash?.path?.length || flash?.pop) && !roundThrows().length) ||
        (b.dataset.mode === "opponent" && !enemy) || (b.dataset.mode === "movement" && !duel.at) ||
        (b.dataset.mode === "aim" && !duel.at);
      b.setAttribute("aria-disabled",String(unavailable));
    }
    $("unavailable").hidden=true;
    put("replay",mode==="utility"?"Replay throw":mode==="aim"?"Replay contact":"Replay approach");
    put("view", mode === "opponent" ? (selectedOpponent()?.agent || duel.enemy_agent) + "  /  POV" :
      mode === "movement" ? "Approach  /  3D" : mode === "utility" ? "Flash  /  Follow" :
      (r.players[me]?.agent || "Player") + "  /  POV");
    $("check").hidden = !duel.flash?.pop;
    const canSim = Boolean(flash?.kind && String(flash.kind).toLowerCase().includes("kayo_flash"));
    $("alt").hidden = mode === "opponent" || mode === "watch" || (mode === "aim" && (Math.abs(duel.at.x)>=80 || Math.abs(duel.at.y)>=80)) || (mode === "utility" && !canSim);
    $("predict").hidden = mode!=="watch" || !duel.at;
    $("hold").hidden = mode!=="aim" || !alt;
    $("alt").setAttribute("aria-pressed",alt);
    put("alt", alt ? "Show recorded" : mode === "movement" ? "Try a shorter peek" : mode === "utility" ? "Change throw" : "Try a tighter hold");
    $("adjust").hidden = !(mode === "utility" && alt);
    $("chart").hidden = !$("adjust").hidden;
    main.dataset.mode = mode;
    cover.hidden = !(mode === "opponent" && enemy);
    pair.sync(r, duel.flash, mode === "opponent" ? selectedOpponent() : null);
    syncStyle();
    lastNote = lastGraph = null;
    api.invalidate();
  }
  function resetPrediction() {
    predicting = false;
    guess = null;
    $("place").hidden = true;
    put("predict","Call the angle");
    lastNote = null;
    api.invalidate();
  }
  $("predict").onclick = () => {
    if (predicting || guess) return resetPrediction();
    jump(duel.contact);
    predicting = true;
    $("place").hidden = false;
    put("predict","Reveal");
    lastNote = null;
    api.invalidate();
  };
  $("place").onclick = e => {
    const box = stage.getBoundingClientRect();
    guess = e.detail ? [(e.clientX-box.left)/box.width,(e.clientY-box.top)/box.height] : [.5,.5];
    predicting = false;
    $("place").hidden = true;
    put("predict","Clear mark");
    lastNote = null;
    api.invalidate();
  };
  $("amount").oninput = () => {
    hold = +$("amount").value / 100;
    put("percent",$("amount").value+"%");
    lastNote = null;
    api.invalidate();
  };
  let stopAt=null;
  function cancelStep(){
    if (stopAt==null) return;
    stopAt=null;
    api.rate(speed);
    lastNote=null;
  }
  function watchTo(t){
    stopAt=t;
    api.rate(.5);
    lastNote=null;
    api.play(true);
  }
  function jump(t, play=false) {
    cancelStep();
    resetPrediction();
    api.seek(Math.min(duel.to,Math.max(duel.from,t)));
    api.play(play);
  }
  function switchMode(next) {
    cancelStep();
    resetPrediction();
    pending++;
    alt = false;
    preview = null;
    notice = "";
    mode = next;
    sync();
    if (guide && mode==="utility" && !$("alt").hidden) $("alt").click();
  }
  function select(index, t, preservePlaying = false, clip = null) {
    exitCoverage();savedHold=0;
    exitTeaching();
    guide=null;
    review=null;
    const all = fights(r);
    const f = all[index];
    const me = Object.keys(r.players).find(id=>r.players[id].me && r.tracks[id]?.length) || Object.keys(r.tracks).find(id=>r.tracks[id].length);
    const baseCount = Math.max(1,all.length);
    const isolated = r.flashes.filter(a=>a.player && r.players[a.player]?.me)[index-baseCount];
    if (isolated) {
      const marks = [{ t:isolated.t, label:"Throw" }];
      if (isolated.pop) {
        const pop=isolated.pop[0];
        marks.push({ t:pop, label:"Pop" });
        const shot=r.shots.find(s=>s[1]===isolated.player && s[0]>=pop && s[0]<=pop+2);
        if (shot && shot[0]>pop) marks.push({t:shot[0],label:"Your shot"});
      }
      duel = { me:isolated.player, flash:isolated, from:Math.max(r.start,isolated.t-1),
        to:Math.min(r.end,(isolated.pop?.[0]??isolated.t+2)+(qs.has("book")?2.6:2)), marks,
        trace:[], shots:[], start:isolated.t, t:isolated.t };
    } else if (f) {
      duel = analyze(r, f, clip);
      if (duel.at) duel.offset = sightOffset(clip, duel.at);
    } else {
      const flash = r.flashes.find(a=>a.player===me);
      duel = { me, from:r.start, to:r.end, flash, marks:[],
        trace:[], shots:[], start:r.start, t:r.end };
      if (flash) duel.marks = [{t:flash.t,label:"Throw"},...(flash.pop?[{t:flash.pop[0],label:"Pop"}]:[])];
    }
    duel.perspectives=flashPerspectives(r,isolated);
    const placeholder=new Option("Enemy POV","");
    placeholder.disabled=true;
    pov.replaceChildren(placeholder,...duel.perspectives.map(p=>new Option(p.agent+(p.hit?" · "+p.hit.seconds.toFixed(2)+" s":" · no blind"),p.id)));
    $("fight").selectedIndex = index;
    duel.marks = duel.marks.filter(m=>m.t>=duel.from && m.t<=duel.to).sort((a,b)=>a.t-b.t);
    renderMarks();
    $("yaw").value = $("pitch").value = 0;
    $("kind").value = duel.flash?.kind?.endsWith("underhand") ? "underhand" : "overhand";
    $("back").disabled = !index && !r.round;
    $("forward").disabled = index >= (all.length || $("fight").length)-1 && r.round >= r.rounds.length-1;
    switchMode(isolated && (isolated.path?.length || isolated.pop) ? "utility" : "watch");
    const safeT = t != null && t >= duel.from && t < duel.to - 0.15 ? t : null;
    jump(safeT ?? duel.from, preservePlaying);
  }
  function renderMarks(){
    ruler = timeline(duel);
    $("marks").replaceChildren();
    for (const event of duel.marks) {
      const b = document.createElement("button");
      b.textContent = event.label;
      b.style.left = Math.max(5,Math.min(95,ruler.position(event.t)*100))+"%";
      b.title = clock(event.t) + " · " + event.label;
      b.onclick = () => jump(event.t);
      $("marks").append(b);
    }
  }
  async function open(n, t, last=false, requested=null, fightAt=null, clip=null) {
    if (loading) return;
    loading = true;
    pending++;
    api.play(false);
    main.inert = true;
    try {
      if (!playlist || r?.round !== n) r = await api.load(n);
      if (signal.aborted) return;
      const all = fights(r);
      $("fight").replaceChildren(...all.map((a,i)=>new Option((i+1)+" / "+all.length+" · "+a.enemy_agent,i)));
      if (!all.length) $("fight").add(new Option("Full round",0));
      const mine = r.flashes.filter(a=>a.player && r.players[a.player]?.me);
      for (const flash of mine) $("fight").add(new Option(clock(flash.t)+" · "+flash.label,$("fight").length));
      const targetT = fightAt ?? t;
      const index = targetT != null && all.length ? all.reduce((best,f,i)=>Math.abs(targetT-f.t)<Math.abs(targetT-all[best].t)?i:best,0)
        : last ? (all.length || $("fight").length)-1 : 0;
      if (playlist && (!all[index] || targetT == null || Math.abs(targetT - all[index].t) > .03)) {
        throw Error("No tracked duel at this time. Choose another clip.");
      }
      select(Number.isInteger(requested) && requested>=0 && requested<$("fight").length ? requested : index,t,false,clip);
    } finally {
      main.inert = loading = false;
    }
  }
  async function reviewClip() {
    if (loading || signal.aborted) return;
    while (!signal.aborted && playlist() && playlist() !== currentClip) {
      clearFreeze();
      currentClip = playlist();
      const { clip, onSight, onError } = currentClip;
      try {
        await open(clip.round_num, null, false, null, clip.metrics_json.t_in_round_ms / 1000, clip);
      } catch (error) {
        if (!signal.aborted && currentClip === playlist()) onError(error.message);
        continue;
      }
      if (signal.aborted || currentClip !== playlist()) continue;
      const anchor = duel.contact ?? duel.t;
      duel.from = Math.max(r.start, anchor - 2);
      duel.to = Math.min(r.end, Math.max(duel.t + .25, anchor + 1));
      phase = duel.at ? "approach" : "result";
      onSight(duel.offset || "No clear sight");
      jump(duel.from, true);
    }
  }

  function updatePlaylist(t, playing) {
    if (!phase || currentClip !== playlist()) return;
    if (phase === "approach" && t >= duel.contact) {
      phase = "freeze";
      freezeTimer = setTimeout(() => {
        if (currentClip !== playlist()) return;
        phase = "result";
        api.play(true);
      }, 2000);
    } else if (phase === "result" && !playing && t >= duel.to) {
      phase = "done";
      currentClip.onEnd();
    }
    put("view", phase === "freeze" ? "Frozen at first sight" : phase === "approach" ? "Approach"
      : t >= duel.t ? (duel.kind === "kill" ? "Kill" : "Death") : "Result");
    main.style.setProperty("--clip-progress", String((t - duel.from) / Math.max(.01, duel.to - duel.from)));
  }

  function navigate(step) {
    const i = $("fight").selectedIndex + step;
    const count = fights(r).length || $("fight").length;
    if ($("fight").selectedIndex >= count) return select(0);
    if (i>=0 && i<count) select(i);
    else open(r.round+step,null,step<0).catch(fail);
  }
  function fail(error) { put("state",error.message); }
  $("fight").onchange = () => select(+$("fight").value);
  $("back").onclick = () => navigate(-1);
  $("forward").onclick = () => navigate(1);
  function roundThrows() {
    const own = r.flashes.filter(f => f.player && r.players[f.player]?.me);
    const offset = $("fight").length - own.length;
    return own.map((flash, i) => ({ flash, index: offset + i })).filter(({ flash }) => flash.path?.length || flash.pop);
  }

  function openLens(next){
    if (next === "utility" && !(duel.flash?.path?.length || duel.flash?.pop)) {
      const choices = roundThrows();
      $("unavailable").hidden = false;
      put("unavailable", choices.length ? "No flash near this fight. Pick a throw from this round." : "No recorded flash in this round. Try another round.");
      for (const { flash, index } of choices) {
        const choice = document.createElement("button");
        choice.type = "button";
        choice.textContent = clock(flash.t) + " · " + flash.label;
        choice.onclick = () => select(index);
        $("unavailable").append(choice);
      }
      return;
    }
    const tab=$("modes").querySelector('[data-mode="'+next+'"]');
    if(tab?.getAttribute("aria-disabled")==="true"){
      $("unavailable").hidden=false;
      put("unavailable",next==="opponent"?"No tracked opponent for this clip.":"No reliable first sight for this fight. Use Watch or Opponent to review the exchange.");
      return;
    }
    const contact=duel.contact??duel.t;
    const anchor={watch:duel.from,aim:contact,movement:contact-.65,
      utility:duel.flash?.t,opponent:duel.enemy_saw?.enemy_t};
    if(next==="opponent" && !(anchor.opponent>=duel.from && anchor.opponent<=duel.t))anchor.opponent=contact;
    switchMode(next);
    jump(anchor[next]??duel.from);
  }
  $("modes").onclick = e => { if(e.target.dataset.mode) openLens(e.target.dataset.mode); };
  $("seek").oninput = () => jump(ruler.time(+$("seek").value));
  $("seek").addEventListener("pointerup", () => $("seek")?.blur(), { signal });
  $("seek").addEventListener("change", () => $("seek")?.blur(), { signal });
  function step(dir) {
    const marks = dir>0 ? duel.marks : [...duel.marks].reverse();
    jump(marks.find(m=>(m.t-api.time())*dir>.015)?.t ?? (dir>0?duel.to:duel.from));
  }
  $("prev").onclick = () => step(-1);
  $("next").onclick = () => step(1);
  $("play").onclick = () => {
    cancelStep();
    resetPrediction();
    if (api.time()>=duel.to-.01) jump(duel.from);
    api.play(!api.isPlaying());
  };
  $("rate").onclick = () => {
    cancelStep();
    speed = ({1:.5,.5:.25,.25:1.5,1.5:1})[speed];
    api.rate(speed); put("rate",speed+"×");
  };
  $("loop").onclick = () => $("loop").setAttribute("aria-pressed",looping=!looping);
  $("focus").onclick = () => {
    $("focus").setAttribute("aria-pressed",main.classList.toggle("expanded"));
    window.dispatchEvent(new Event("resize"));
  };
  const audio = document.getElementById("btn-audio");
  $("volume").setAttribute("aria-pressed",audio.getAttribute("aria-pressed") || "false");
  $("volume").onclick = () => { audio.click(); $("volume").setAttribute("aria-pressed",audio.getAttribute("aria-pressed")); };
  $("replay").onclick = () => jump(tucked ? (selectedOpponent()?duel.flash.t-.35:tucked.pose[0]-1) : mode==="utility" ? duel.flash.t-.35 : mode==="movement" ? duel.start-2.5 : mode==="aim" ? duel.start-.5 : duel.from, true);
  document.addEventListener("keydown",e=>{
    if (playlist || !active || !duel || loading || e.altKey || e.ctrlKey || e.metaKey || e.target.matches("input,select,textarea")) return;
    if (e.key === "Escape" && main.classList.contains("expanded")) {
      e.preventDefault();
      main.classList.remove("expanded");
      $("focus")?.setAttribute("aria-pressed", "false");
      window.dispatchEvent(new Event("resize"));
      return;
    }
    if (e.code==="Space" && !e.target.matches("button")) { e.preventDefault(); $("play").click(); }
    if (e.key==="ArrowLeft" || e.key==="ArrowRight") {
      e.preventDefault();
      const d = e.key==="ArrowLeft" ? -1 : 1;
      if (e.shiftKey) jump(api.time()+d*.02);
      else step(d);
    }
  }, { signal });
  let debounce;
  function simulate() {
    const id = ++pending;
    preview = null;
    notice = "Computing the new flight…";
    put("y",$("yaw").value+"°"); put("p",$("pitch").value+"°");
    clearTimeout(debounce);
    api.invalidate();
    debounce = setTimeout(async()=>{
      if (id!==pending) return;
      try {
        const res = await coachFetch("/api/replays/"+encodeURIComponent(r.match_id)+"/rounds/"+r.round+"/flashes",{
          method:"POST",headers:{"Content-Type":"application/json"},
          body:JSON.stringify({index:r.flashes.indexOf(duel.flash),yaw:+$("yaw").value,pitch:+$("pitch").value,kind:$("kind").value})
        });
        const data = await res.json();
        if (id!==pending) return;
        if (!res.ok || !data.path) throw Error(data.error || "No simulation available.");
        preview = data;
        notice = "";
      } catch(e) { if (id===pending) notice = e.message; }
      api.invalidate();
    },160);
  }
  for (const id of ["yaw","pitch","kind"]) $(id).oninput = simulate;
  $("alt").onclick = () => {
    alt = !alt;
    pending++;
    preview = null;
    notice = "";
    sync();
    if (alt && mode==="utility") simulate();
    if (alt && mode!=="utility") jump(duel.contact);
  };
  function guiding(t) {
    return guide && mode==="watch" && Math.abs(t-duel.flash.t)<.03;
  }
  function reviewStep(t) {
    if (!review || mode!=="watch") return "";
    if (review.fire!=null && Math.abs(t-review.fire)<.005) return "shot";
    if (review.peek!=null && Math.abs(t-review.peek)<.005) return "view";
    return "";
  }
  $("compare").onclick=()=>jump(reviewStep(api.time())==="view"?review.fire:review.peek);
  function flashPhase(t) {
    if (mode!=="opponent" || !selectedOpponent()) return "";
    const {id,hit}=selectedOpponent();
    if (!nearest(r.tracks[id],t) || r.kills.some(k=>k.victim===id && k.t<=t)) return "missing";
    if (t<duel.flash.pop[0]) return "before";
    if (!hit) return "clear";
    if (t<hit.t) return "before";
    return t<hit.t+hit.seconds?"blind":"after";
  }
  function nextExample(t) {
    if (pov.hidden || !["opponent","watch"].includes(mode)) return null;
    const pop=duel.flash.pop[0], shot=duel.marks.find(m=>m.label==="Your shot");
    if (stopAt!=null) return ["Pause here",()=>jump(api.time())];
    if (t<pop-.005) return ["Watch to pop · ½×",()=>watchTo(pop)];
    if (shot && t<shot.t-.005) return ["Watch to your shot · ½×",()=>watchTo(shot.t)];
    if (mode==="opponent") return ["Compare my POV",()=>{api.play(false);switchMode("watch");}];
    const victim=duel.perspectives.find(p=>p.id===(duel.lastOpponent || review?.pid)) || duel.perspectives[0];
    return ["Watch again as "+victim.agent,()=>{
      pov.value=victim.id;
      switchMode("opponent");
      jump(duel.flash.t,true);
    }];
  }
  function lesson(t) {
    const phase=flashPhase(t);
    if (phase) {
      const {agent,hit}=selectedOpponent();
      const tag=agent+" · reconstructed POV";
      const shot=duel.marks.find(m=>m.label==="Your shot");
      const atShot=shot && t>=shot.t-.005;
      const window=hit && shot ? hit.t+hit.seconds-shot.t : null;
      if (phase==="missing") return [tag,"No live view at this instant","Jump to Pop to return to the tracked position."];
      if (phase==="before") return ["1 · "+agent+"’s view","Watch the edge of cover",
        "Play the throw and look for the flash before it bursts. Could "+agent+" see it coming?"];
      if (phase==="clear") return ["2 · "+agent+"’s view","No blind recorded",
        "Check whether "+agent+" faced the pop or had cover. Try a different pop point in Utility and compare who it reaches."];
      if (atShot && phase==="blind" && hit && shot.t>=hit.t && window>0) {
        return ["3 · Your shot",agent+" had "+window.toFixed(2)+" s of blind left",
          "Check the wall edge from your side. If this angle closed, hold the exit instead of chasing the blind."];
      }
      if (atShot && hit && window<=0) return ["3 · Your shot",agent+" had already recovered",
        "Try setting up closer to cover before you throw, or have a teammate ready to peek at the pop."];
      if (phase==="blind") return ["2 · The pop",agent+" was blinded for "+hit.seconds.toFixed(2)+" s",
        (useGame && !$("style").hidden?"Analysis reveals the scene under the blind. ":"The tint keeps the scene visible for review. ")+(shot?"Check how much time was left when you fired.":"Try calling the pop so a teammate can swing while the blind lasts.")];
      return [tag,"The recorded blind ended","Switch to My POV to check how much of the angle you could see."];
    }
    const step=reviewStep(t);
    if (step) {
      return ["Follow-up · "+(t-duel.flash.pop[0]).toFixed(2)+" s after pop",
        step==="shot"?"Your first shot":"First estimated sightline",
        review.pid ? "Orange tracks "+r.players[review.pid].agent+" through cover. If the wall blocks the shot, hold the edge where they can reappear." :
          "Check which angle you were covering. A shot alone can’t identify the intended target."];
    }
    if (guiding(t)) {
      const x=+$("yaw").value, y=+$("pitch").value;
      const delta=[x && Math.abs(x)+"° "+(x>0?"right":"left"),y && Math.abs(y)+"° "+(y>0?"up":"down")].filter(Boolean);
      return ["Practice · "+$("kind").value,"Aim "+(delta.join(", ")||"at the same spot"),
        "Green marks the trial at release. Play shows your original. Choose Utility to compare flights."];
    }
    const { at, fire, flash, enemy_agent:name, contact, shots, hit, enemy_saw:sight } = duel;
    if (predicting) return ["Read the opening","Tap where you expect their head","The opponent is hidden at first contact. Place your mark to reveal their recorded position."];
    if (guess) return ["Your prediction","Compare the two marks","Green is your prediction. Orange is the estimated head position. Try holding that edge before you swing."];
    if (mode==="utility") {
      if (alt) {
        if (!preview) return ["Simulation", "Adjust your release", notice];
        const names = ids=>ids.map(id=>id===duel.me?"you":r.players[id].agent).join(", ");
        const enemies = preview.exposed.filter(id=>r.players[id].team!==r.players[duel.me].team);
        const allies = preview.exposed.filter(id=>!enemies.includes(id));
        return ["Estimate · green flight", "Possible blinds · "+(names(enemies)||"no enemies found"),
          "Friendly exposure · "+(names(allies)||"none found")+". Uses recorded positions, facing and static cover. "+
          (preview.missing.length ? preview.missing.length+" tracks missing." : "Reactions and smokes can change this.")];
      }
      const who = flash.hits.map(h=>r.players[h.player]?.agent).filter(Boolean);
      const delay = contact!=null && flash.pop ? contact-flash.pop[0] : null;
      return ["Recorded · amber flight",who.length?"Blind recorded · "+who.join(", "):"No blind recorded",
        (delay!=null && delay>=0 ? "Contact came "+delay.toFixed(2)+" s after the pop. " : "")+
        (flash.path?.length>1?"Replay the throw to follow it.":"Only the pop is located. The flight was not recorded.")];
    }
    if (mode==="movement" && alt) {
      if (!visual.comparison) return ["Movement", "No shorter route to compare", "There isn’t enough continuous movement for a half-metre step back."];
      const change = !comparison ? "Visibility unavailable" : comparison.after
        ? (comparison.before ? "Both sightlines look blocked" : "The earlier stop keeps cover between you")
        : (comparison.before ? "The earlier stop opens the angle" : "The earlier stop still exposes you");
      return ["Alternative · green", change,
        "Green stops 0.5 m back along your path. The dashed line checks eye height against static walls at contact. Other angles can still be open."];
    }
    if (mode==="movement") return ["Recorded approach",fire?.speed!=null?fire.speed.toFixed(1)+" m/s at your first shot":"Approach to contact",
       (at.speed==null?"Speed unavailable. ":"At contact you were moving at "+at.speed.toFixed(1)+" m/s. ")+(fire?.speed===0?"You had stopped by the shot. Check the hold first.":"Watch the turn into the opening.")];
    if (mode==="opponent") return ["Opponent · "+name,
      sight?.enemy_deg!=null && !sight.smoked && Math.abs(sight.enemy_t-duel.t)<5 ?
        name+" was "+sight.enemy_deg+"° off at first sight" : "Watch the angle from the other side",
      "Watch when their view turns toward you. A turn after a flash or footsteps cannot prove what they heard."];
    if (mode==="aim") {
      if (alt) return ["Practice · green crosshair","Shift your starting hold",
        "A "+(at.error*hold).toFixed(1)+"° starting adjustment leaves about "+(at.error*(1-hold)).toFixed(1)+"° to correct at contact. The green mark keeps that offset as you turn. No hit is assumed."];
      if (fire && t>=fire.t-.005) {
        const delta=correction(at,fire);
        if (hit>0 && t>=shots[hit][0]) return ["Recorded damage","Shot "+(hit+1)+" hit "+name,
          "Your first hit on this player came "+(shots[hit][0]-fire.t).toFixed(2)+" s after your first shot in this window."];
        return ["First shot · "+Math.round((fire.t-contact)*1000)+" ms after contact",
          delta?.result || "Check your first shot",delta ?
          "Your view turned "+direction(delta.turn)+". The bearing to "+name+" shifted "+direction(delta.shift)+". Both players affect that angle." :
          "The view changed too much to isolate a small correction."];
      }
      if (duel.offset?.endsWith(" you")) return ["First sight", name + " was " + duel.offset,
        "The change in elevation accounts for the gap. Check the angle before adjusting your aim."];
      return ["Estimated first sight · static map",Math.abs(at.x)<.3 ? "Centered horizontally" : "You held "+direction(at.x),
        "Your aim was "+Math.abs(at.y).toFixed(1)+"° "+(at.y<0?"low":"high")+" relative to "+name+"’s head. Step to Shot to see how the gap changed."];
    }
    if (!pov.hidden && mode==="watch" && !guiding(t)) {
      const shot=duel.marks.find(m=>m.label==="Your shot");
      if (shot && t>=shot.t-.005) return ["Your view · follow-up","Check the angle you could actually see",
        "Look at the edge of cover. If the opponent disappeared, hold where they can reappear. A blind alone doesn’t give you a clear shot."];
      return ["Your view · setup","Pick the angle before you throw","Choose one edge to clear. Compare My POV with the opponent’s view at the pop."];
    }
    if (!duel.enemy) return duel.flash ? ["Recorded","Watch the release","Select Utility to follow the flash. Switch to Full Replay for the round feed."] :
      ["Round review","Explore this round","No tracked duel for your POV. Switch to Full Replay for the round feed and free camera."];
    if (t>=duel.t) return ["Review · "+duel.enemy_agent,duel.kind==="death"?"What could you change?":"What would you repeat?",
      at?"Open Aim at contact, then compare a different hold or a shorter peek.":"No clear first sight for this exchange. Compare both perspectives."];
    return ["Watch · recorded","Where would you hold?", "Follow the approach first. "+(at?"Jump to Contact to compare your crosshair with the opening.":"Switch to Opponent to watch their setup.")];
  }

  function chart(t) {
    const { trace, at, start, flash } = duel;
    const move = mode==="movement";
    const graph = (mode==="aim" || move) && trace.length>1 && (!move || trace.every(p=>p.speed!=null && p.other!=null));
    if (lastGraph!==mode) {
      lastGraph=mode;
      $("chart").replaceChildren();
      if (graph) {
        const series = trace.map(p=>move?[p.speed,p.other]:[wrap(p.yaw-at.yaw),wrap(p.bearing-at.yaw)]);
        const flat = series.flat(), low = Math.min(...flat), high = Math.max(...flat);
        const line = i=>trace.map((p,j)=>(j?"L":"M")+((p.t-start)/(duel.t-start)*300).toFixed(1)+" "+
          (57-52*(series[j][i]-low)/Math.max(.1,high-low)).toFixed(1)).join(" ");
        $("chart").innerHTML = '<div><span>● '+(move?"Your speed":"Your aim")+'</span><span>● '+(move?"Opponent speed":"Target bearing")+'</span></div>'+
          '<svg viewBox="0 0 300 62" preserveAspectRatio="none"><path d="M0 6H300M0 31H300M0 57H300" stroke="#ffffff1c"/>'+
          '<path d="'+line(0)+'" stroke="#84f2d1"/><path d="'+line(1)+'" stroke="#ff9d77"/>'+
          '<path id="fs-cursor" d="M0 0V62" stroke="white" stroke-dasharray="3 2"/></svg>'+
          '<div><small>Contact</small><small>'+(move?"m/s":"Horizontal · degrees")+'</small><small>End</small></div>';
      } else if (mode==="utility" && flash) {
        put("chart",flash.label+" · "+(flash.pop ? (flash.pop[0]-flash.t).toFixed(2)+" s to pop":"Pop time unavailable"));
      } else if (duel.enemy) {
        put("chart",duel.enemy_agent+" · "+(duel.weapon||"Encounter")+" · "+clock(duel.t));
      }
    }
    if (graph) $("cursor").setAttribute("transform","translate("+Math.min(300,Math.max(0,(t-start)/(duel.t-start)*300))+" 0)");
  }

  return {
    get tucked(){return !!tucked || !!coverage.pose;},
    get coverage(){return !!coverage.pose;},
    aim:(row,t)=>coverage.pose || tucked?.pose || teaching.aim(row,t),
    casting:t=>teaching.casting(t),
    slow:t=>teaching.slow(t),
    get tracking(){return visual.tracking;},
    get practice(){return coverage.flight || teaching.trial;},
    get gameFlash(){return (/kayo_flash/i.test(String(coverage.flash?.kind || "")) && coverage.flash) || teaching.flash || (useGame && !$("style").hidden ? duel.flash : null);},
    get trialKind(){return $("kind").value;},
    get trialAudio(){return $("listen").value==="trial";},
    get trial(){return pair.trial;},
    get hiddenPlayer(){return predicting ? duel.enemy : null;},
    get begin(){return duel?.from ?? 0;}, get end(){return phase === "approach" ? duel.contact : stopAt ?? duel?.to ?? Infinity;}, get loop(){return stopAt==null && looping;},
    getShareState() {
      return {
        round: r?.round ?? 0,
        t: Number(api.time().toFixed(2)),
        mode: "study",
        clip: $("fight")?.selectedIndex ?? 0,
        lens: mode,
      };
    },
    openRound(n) {
      return open(n).catch(fail);
    },
    activate(roundObj, opts = {}) {
      active = true;
      main.hidden = false;
      if (stage.parentElement !== $("film")) $("film").append(stage);
      const viewTag = stage.querySelector("#fs-view");
      const stateTag = stage.querySelector("#fs-state");
      if (viewTag) viewTag.hidden = false;
      if (stateTag) stateTag.hidden = false;
      if (roundObj) {
        r = roundObj;
        const all = fights(r);
        $("fight").replaceChildren(...all.map((a, i) => new Option((i + 1) + " / " + all.length + " · " + a.enemy_agent, i)));
        if (!all.length) $("fight").add(new Option("Full round", 0));
        const mine = r.flashes.filter(a => a.player && r.players[a.player]?.me);
        for (const flash of mine) $("fight").add(new Option(clock(flash.t) + " · " + flash.label, $("fight").length));
        const targetT = opts.fightAt ?? opts.t ?? api.time();
        const index = targetT != null && all.length
          ? all.reduce((best, f, i) => Math.abs(targetT - f.t) < Math.abs(targetT - all[best].t) ? i : best, 0)
          : 0;
        const chosen = Number.isInteger(opts.clip) && opts.clip >= 0 && opts.clip < $("fight").length ? opts.clip : index;
        select(chosen, opts.t ?? null, Boolean(opts.playing));
      }
      const tab = opts.lens ? [...$("modes").children].find(b => b.dataset.mode === opts.lens && b.getAttribute("aria-disabled") !== "true") : null;
      if (tab && !tab.hidden) switchMode(tab.dataset.mode);
    },
    deactivate() {
      active = false;
      clearFreeze();
      cancelStep();
      resetPrediction();
      clearTimeout(debounce);
      pending++;
      exitCoverage();
      exitTeaching();
      pair.clear?.();
      clearCover();
      visual.clear?.();
      main.hidden = true;
      const viewTag = stage.querySelector("#fs-view");
      const stateTag = stage.querySelector("#fs-state");
      const placeBtn = stage.querySelector("#fs-place");
      if (viewTag) viewTag.hidden = true;
      if (stateTag) stateTag.hidden = true;
      if (placeBtn) placeBtn.hidden = true;
      if (stageHomeParent && stage.parentElement !== stageHomeParent) {
        stageHomeParent.insertBefore(stage, stageHomeNext);
      }
    },
    reviewClip,
    async start() {
      if (playlist) return reviewClip();
      const t = qs.has("t") ? Number(qs.get("t")) : null;
      const fightAt = qs.has("fightAt") ? Number(qs.get("fightAt")) : null;
      await open(
        Number(qs.get("round")||0),
        Number.isFinite(t)?t:null,
        false,
        qs.has("clip")?Number(qs.get("clip")):null,
        Number.isFinite(fightAt)?fightAt:null,
        api.initialClip,
      );
      if (qs.has("flashIndex")) {
        const flash = r.flashes[Number(qs.get("flashIndex"))];
        const pos = r.flashes.filter(a=>r.players[a.player]?.me).indexOf(flash);
        if (pos >= 0) select(Math.max(1,fights(r).length)+pos, t);
      }
      const tab = [...$("modes").children].find(b=>b.dataset.mode===qs.get("lens")&&b.getAttribute("aria-disabled")!=="true");
      const target=duel?.perspectives.find(p=>p.agent===qs.get("pov"));
      if (target && qs.get("lens")==="opponent") {
        pov.value=target.id;
        switchMode("opponent");
      } else if (tab && !tab.hidden) { if(t==null)openLens(tab.dataset.mode);else switchMode(tab.dataset.mode); }
      if (qs.has("book") && duel?.flash?.pop && (qs.has("peek") || qs.has("fire"))) {
        const pid=Object.keys(r.players).find(id=>r.players[id].agent===qs.get("subject") && r.players[id].team!==r.players[duel.me].team);
        const stamp=key=>qs.has(key) && Number(qs.get(key))>=duel.flash.pop[0] && Number(qs.get(key))<=duel.to ? Number(qs.get(key)) : null;
        review={pid,peek:stamp("peek"),fire:stamp("fire")};
        lastNote=null;
        api.invalidate();
      }
      const trial = /^(overhand|underhand),(-?\d+),(-?\d+)$/.exec(qs.get("trial"));
      if(qs.has("hold") && duel.flash?.pop){
        if(trial){
          $("kind").value=trial[1];$("yaw").value=trial[2];$("pitch").value=trial[3];
        }
        await checkCoverage(trial?settings():null,Number(qs.get("hold")),t);
        return;
      }
      if (trial && duel?.flash && qs.has("book") && (mode==="watch" || mode==="utility")) {
        $("kind").value = trial[1];
        $("yaw").value = trial[2];
        $("pitch").value = trial[3];
        guide=true;
        if (mode==="utility" && !$("alt").hidden) $("alt").click();
      }
      if (qs.get("whatif")==="1" && mode==="opponent" && selectedOpponent() && /kayo_flash/i.test(String(duel.flash?.kind || ""))) {
        if (trial) {
          $("kind").value=trial[1];
          $("yaw").value=trial[2];
          $("pitch").value=trial[3];
        }
        pair.start(qs.get("reaction"));
      }
      syncStyle();
      const chapter=qs.get("lesson") || (guide && mode==="watch" && !review ? "3" : null);
      if(trial && /^[1-4]$/.test(chapter) && duel.perspectives.length && /kayo_flash/i.test(String(duel.flash?.kind || ""))){
        $("kind").value=trial[1];
        $("yaw").value=trial[2];
        $("pitch").value=trial[3];
        await teach(Number(chapter)-1,t??undefined,target);
      }
      if(qs.get("tucked")==="1" && !cover.hidden){await tuck.onclick();if(tucked && t!=null)jump(t);}
      if (qs.get("play")==="1") api.play(true);
    },
    update(t,playing) {
      if (!active || !duel || loading) return;
      if (playlist) return updatePlaylist(t, playing);
      if (stopAt!=null && !playing) cancelStep();
      visual.update({round:r, mode,t,me:duel.me,enemy:duel.enemy,contact:duel.contact,flash:duel.flash,alternative:alt,preview});
      if (visual.comparison !== compared) {
        compared = visual.comparison;
        comparison = compared && api.compare(compared);
        lastNote = null;
      }
      if (lastPlaying!==playing) {
        lastPlaying=playing;
        $("play").innerHTML=icon(playing?"pause":"play");
        $("play").setAttribute("aria-label",playing?"Pause":"Play");
        $("play").title=playing?"Pause":"Play";
      }
      if (!tucked && mode==="opponent" && selectedOpponent()) {
        const {agent}=selectedOpponent();
        const label=flashPhase(t)==="missing"?"No live track":main.classList.contains("game-pov") && flashPhase(t)==="blind"?"Blinded":"POV";
        put("view",(pair.active?"Actual · ":"")+agent+"  /  "+label);
      }
      put("clock",clock(t));
      put("state",playing?(stopAt==null?"":"½× · guided"):t>=duel.to-.01?"Clip ended":"Paused");
      const progress = ruler.position(t);
      $("seek").value=progress;
      $("seek").setAttribute("aria-valuetext",clock(t));
      $("seek").style.setProperty("--progress",progress*100+"%");
      const current = duel.marks.findLastIndex(m=>m.t<=t+.005);
      for (let i=0;i<duel.marks.length;i++) $("marks").children[i].classList.toggle("active",i===current);
      if(coverage.active)return;
      if(tucked){showCover(t);return;}
      if(teaching.active){
        teaching.update(t);
        if(playing && teaching.slow(t))put("state",speed*.5+"× · first sight");
        else if(playing && looping)put("state","Looping");
        return;
      }
      const key=[mode,flashPhase(t),duel.marks[current]?.label==="Your shot" && Math.abs(duel.marks[current].t-t)<.005,guiding(t),reviewStep(t),alt,current,notice,!!preview,t>=duel.t,t>=duel.fire?.t-.005,t>=duel.shots[duel.hit]?.[0]].join("/");
      if (key!==lastNote) {
        lastNote=key;
        $("compare").hidden=!(review?.peek!=null && review.fire!=null && review.peek!==review.fire && mode==="watch");
        put("compare",reviewStep(t)==="view"?"Your shot →":"← First sightline");
        const action=nextExample(t);
        $("guide").hidden=!action;
        if (action) {
          put("guide",action[0]+" →");
          $("guide").onclick=action[1];
        }
        const [tag,head,note]=lesson(t);
        put("tag",tag); put("head",head); put("note",note);
      }
      chart(t);
    },
    detail(canvas, ctx, w, h) {
      if (mode!=="aim" || !duel || api.time()<duel.start-.01 || api.time()>duel.t) return;
      // Crop the actual render before the drawing buffer is cleared.
      const size=Math.min(154,w*.23,h*.34), x=w-size-14, y=52;
      if (size<80 || y+size>h-40) return;
      const crop=size*canvas.width/w/2.5;
      ctx.save();
      ctx.beginPath();ctx.arc(x+size/2,y+size/2,size/2,0,Math.PI*2);ctx.clip();
      ctx.drawImage(canvas,(canvas.width-crop)/2,(canvas.height-crop)/2,crop,crop,x,y,size,size);
      ctx.strokeStyle="#ffffffa6";ctx.lineWidth=3;ctx.stroke();
      ctx.translate(x+size/2,y+size/2);
      ctx.strokeStyle="#84f2d1";ctx.lineWidth=1.5;
      ctx.beginPath();ctx.moveTo(-7,0);ctx.lineTo(7,0);ctx.moveTo(0,-7);ctx.lineTo(0,7);ctx.stroke();
      ctx.restore();
    },
    annotate(ctx,t,w,h,project,scale) {
      if (playlist) {
        if (phase !== "freeze" && !(phase === "approach" && t >= duel.contact)) return;
        const row = nearest(r.tracks[duel.enemy], t);
        const head = row && project([row[1], row[2], row[3] + 76]);
        if (!head) return;
        const colors = getComputedStyle(main);
        const x = w / 2, y = h / 2;
        ctx.save();
        ctx.shadowColor = colors.getPropertyValue("--bg");
        ctx.shadowBlur = 4;
        ctx.lineWidth = 2;
        ctx.strokeStyle = colors.getPropertyValue("--text");
        ctx.setLineDash([6, 5]);
        ctx.beginPath();
        ctx.moveTo(Math.min(head.x, x) - 56, head.y);
        ctx.lineTo(Math.max(head.x, x) + 56, head.y);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.strokeStyle = colors.getPropertyValue("--accent");
        ctx.beginPath();
        ctx.moveTo(x - 10, y); ctx.lineTo(x + 10, y);
        ctx.moveTo(x, y - 10); ctx.lineTo(x, y + 10);
        ctx.moveTo(x + 18, y); ctx.lineTo(x + 18, head.y);
        ctx.stroke();
        const label = duel.offset;
        const labelY = Math.max(14, Math.min(h - 14, (head.y + y) / 2));
        ctx.fillStyle = colors.getPropertyValue("--bg");
        ctx.fillRect(x + 24, labelY - 12, 88, 24);
        ctx.fillStyle = colors.getPropertyValue("--text");
        ctx.fillText(label, x + 68, labelY);
        ctx.restore();
        return;
      }
      if(teaching.active){teaching.annotate(ctx,t,w,h,project);return;}
      if (reviewStep(t) && review.pid) {
        const row=nearest(r.tracks[review.pid],t);
        const pos=row && project([row[1],row[2],row[3]+76]);
        if (pos && pos.x>0 && pos.x<w && pos.y>0 && pos.y<h) {
          const x=Math.max(52,Math.min(w-52,pos.x-45)),y=pos.y<70?pos.y+42:pos.y-42;
          ctx.save();
          ctx.strokeStyle="#ffad63";ctx.lineWidth=2;
          ctx.beginPath();ctx.arc(pos.x,pos.y,9,0,2*Math.PI);ctx.stroke();
          ctx.beginPath();ctx.moveTo(pos.x-6,pos.y+Math.sign(y-pos.y)*7);ctx.lineTo(x,y);ctx.stroke();
          ctx.fillStyle="#151c24";ctx.fillRect(x-44,y-11,88,22);
          ctx.fillStyle="#ffad63";ctx.font="bold 13px system-ui";ctx.textAlign="center";ctx.textBaseline="middle";
          ctx.fillText(r.players[review.pid].agent,x,y);ctx.restore();
        }
      }
      if (guiding(t)) {
        const row=nearest(r.tracks[duel.me],duel.flash.t);
        if (!row) return;
        const yaw=(row[4]+Number($("yaw").value))*Math.PI/180;
        const pitch=Math.max(-89,Math.min(89,row[5]+Number($("pitch").value)))*Math.PI/180;
        const dist=5000*Math.cos(pitch);
        const pt=project([row[1]+dist*Math.cos(yaw),row[2]+dist*Math.sin(yaw),row[3]+76+5000*Math.sin(pitch)]);
        if (!pt) return;
        ctx.save();
        ctx.strokeStyle="#4ef2a1";ctx.lineWidth=2;ctx.shadowColor="#000";ctx.shadowBlur=4;
        ctx.beginPath();ctx.moveTo(w/2,h/2);ctx.lineTo(pt.x,pt.y);ctx.stroke();
        ctx.beginPath();ctx.arc(pt.x,pt.y,10,0,2*Math.PI);ctx.stroke();
        ctx.fillStyle="#4ef2a1";ctx.fillRect(pt.x-2,pt.y-2,4,4);
        ctx.restore();
      }
      if ((mode!=="aim" && !guess) || !duel?.at) return;
      const {enemy,at,contact}=duel;
      ctx.save();
      if (guess) {
        ctx.strokeStyle="#4ef2a1";ctx.lineWidth=2;ctx.beginPath();
        ctx.arc(guess[0]*w,guess[1]*h,9,0,Math.PI*2);ctx.stroke();
      }
      if (t>=contact-.005 && t<=duel.t) {
        const row=nearest(r.tracks[enemy],t);
        const pt=row && project([row[1],row[2],row[3]+76]);
        if (pt && pt.x>0 && pt.x<w && pt.y>0 && pt.y<h) {
          const boxX = Math.max(8, Math.min(w - 100, pt.x - 110));
          const boxY = Math.max(8, Math.min(h - 32, pt.y - 62));
          ctx.strokeStyle="#ff9d77";ctx.lineWidth=1.6;
          ctx.beginPath();ctx.arc(pt.x,pt.y,12,0,Math.PI*2);ctx.stroke();
          ctx.beginPath();ctx.moveTo(pt.x,pt.y-12);ctx.lineTo(boxX + 46, boxY + 24);ctx.stroke();
          ctx.fillStyle="#10171ef2";ctx.fillRect(boxX, boxY, 92, 24);
          ctx.fillStyle="#ffaf8d";ctx.fillText(duel.enemy_agent, boxX + 46, boxY + 12);
        }
      }
      if (alt && Math.abs(at.x)<80 && Math.abs(at.y)<80) {
        const x=w/2-scale*Math.tan(at.x*hold*Math.PI/180),y=h/2+scale*Math.tan(at.y*hold*Math.PI/180);
        ctx.strokeStyle="#4ef2a1";ctx.lineWidth=2;
        ctx.beginPath();ctx.moveTo(x-9,y);ctx.lineTo(x+9,y);ctx.moveTo(x,y-9);ctx.lineTo(x,y+9);ctx.stroke();
      }
      ctx.restore();
    },
  };
}
