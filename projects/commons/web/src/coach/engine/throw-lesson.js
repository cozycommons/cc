import {nearest, wrap} from "./study-analysis.js";
import {drawToss} from "./flash-lessons.js";

const get=id=>document.getElementById("fs-"+id);
const titles=["Your throw","Their view","Try this","Their result"];
const smooth=x=>{const u=Math.max(0,Math.min(1,x));return u*u*(3-2*u);};

// Blend toward the simulator's sampled release bearing, then rejoin recorded aim.
// Never change the recorded position, footwork or shot after the throw.
export function practiceAim(row, target, age) {
  if(!row || !target || age<=-.5 || age>=.48)return row;
  const weight=smooth((age+.5)/.45)*(1-smooth((age-.04)/.44));
  const copy=row.slice();
  copy[4]+=wrap(target[0]-row[4])*weight;
  copy[5]+=(target[1]-row[5])*weight;
  return copy;
}

export function practiceTrial(flash, data, observer) {
  const {pov,pop}=data;
  const hits=pov.blind && pov.reference.seconds ?
    [{player:observer,t:pop[0],seconds:pov.reference.seconds}] : [];
  return {source:flash,f:{...data,hits},end:pop,pts:data.path,padded:data.path.map(p=>[...p,0,0,0])};
}

// A common instant inside the first-sight gap lets a viewer compare without
// having to pause on a particular frame. Neither flight has popped yet.
export function comparisonTime(flash, trial){
  const {recordedWarning,warning}=trial.f.pov;
  if(recordedWarning==null || warning==null)return null;
  const a=flash.pop[0]-recordedWarning/1000, b=trial.end[0]-warning/1000;
  const start=Math.max(flash.t,Math.min(a,b));
  const end=Math.min(flash.pop[0],trial.end[0],Math.max(a,b));
  return end-start>=.04 ? (start+end)/2 : null;
}

export function throwLesson(main, api, change, close) {
  const tabs=document.createElement("nav"), card=document.createElement("section");
  tabs.id="fs-chapters";
  tabs.setAttribute("aria-label","Throw lesson");
  tabs.innerHTML=titles.map((title,i)=>'<button><small>0'+(i+1)+'</small>'+title+'</button>').join("");
  get("film").before(tabs);
  card.id="fs-practice";
  card.innerHTML='<div><small></small><h2></h2><p></p></div><div class="practice-actions"><button id="fs-hold-view"></button><button id="fs-advance"></button></div><footer><button id="fs-side">Side by side</button><button id="fs-leave">Exit lesson</button></footer>';
  get("strip").after(card);
  const label=card.querySelector("small"), title=card.querySelector("h2"), note=card.querySelector("p");
  const hold=get("hold-view"), next=get("advance");
  let info=null, chapter=0, held=false, resume=false, last="";
  const alternative=()=>(chapter>=2)!==held;
  const theirs=()=>chapter%2===1;
  function show(i,play=false,time){
    held=resume=false;
    chapter=i;
    last="";
    [...tabs.children].forEach((b,k)=>b.setAttribute("aria-pressed",k===i));
    next.textContent=i===3?"Practice again ↻":"Next · "+(i===2?info.result:titles[i+1])+" →";
    hold.textContent=i<2?"Hold for trial":"Hold for original";
    hold.setAttribute("aria-pressed","false");
    const {flash,agent,trial}=info;
    const pop=i>=2?trial.end[0]:flash.pop[0];
    change(theirs()?agent.id:flash.player,pop,i===2,time,play,theirs()?info.compareAt:null);
  }
  [...tabs.children].forEach((b,i)=>b.onclick=()=>show(i,true));
  next.onclick=()=>show(chapter===3?2:chapter+1,true);
  get("side").onclick=()=>close(true);
  get("leave").onclick=()=>close(false);
  function compare(on){
    if(!info || on===held)return;
    if(on)resume=api.isPlaying();
    held=on;
    hold.setAttribute("aria-pressed",on);
    api.play(!on && resume);
    api.invalidate();
  }
  hold.onpointerdown=e=>{
    if(!e.isPrimary || e.button!==0)return;
    hold.setPointerCapture(e.pointerId);
    compare(true);
  };
  hold.onpointerup=hold.onpointercancel=hold.onlostpointercapture=hold.onblur=()=>compare(false);
  hold.oncontextmenu=e=>e.preventDefault();
  hold.onkeydown=e=>{if([" ","Enter"].includes(e.key)){e.preventDefault();compare(true);}};
  hold.onkeyup=e=>{if([" ","Enter"].includes(e.key))compare(false);};
  window.addEventListener("blur",()=>compare(false), { signal: api.signal });
  return {
    get active(){return !!info;},
    get agent(){return info?.agent;},
    get chapter(){return chapter;},
    get trial(){return info && alternative()?info.trial:null;},
    get flash(){return info?.flash;},
    get kind(){return info?.kind;},
    start(round,flash,agent,data,kind,yaw,pitch,i,time){
      const row=nearest(round.tracks[flash.player],flash.t);
      const target=row && [(row[4]+yaw)%360,Math.max(-89,Math.min(89,row[5]+pitch))];
      const trial=practiceTrial(flash,data,agent.id);
      const aim=[yaw && Math.abs(yaw)+"° "+(yaw>0?"right":"left"),pitch && Math.abs(pitch)+"° "+(pitch>0?"higher":"lower")].filter(Boolean).join(", ");
      const motion=row?.[7]==null?"Follow your recorded approach":row[7]<10?"Stand still":"Move at "+(row[7]/100).toFixed(1)+" m/s";
      const track=round.tracks[flash.player];
      const rest=track.findLast(p=>p[0]<=flash.t && p[0]>=flash.t-.75 && p[7]<10);
      const lead=rest && row?.[7]>100 ? (flash.t-rest[0]).toFixed(2) : null;
      const model=data.pov;
      const result=model.blind && model.warning!=null && model.recordedWarning>model.warning?"Why it works":"Their result";
      info={agent,flash,trial,target,kind,aim,motion,track,lead,result,compareAt:comparisonTime(flash,trial)};
      tabs.lastElementChild.lastChild.textContent=result;
      main.classList.add("teaching","game-pov");
      show(i,false,time);
    },
    reset(){
      info=null;held=resume=false;
      main.classList.remove("teaching");
    },
    aim(row,t){
      return info && chapter===2?practiceAim(row,info.target,t-info.flash.t):row;
    },
    casting(t){return info && !theirs() && t>=info.flash.t-.72 && t<info.flash.t+.48;},
    annotate(ctx,t,w,h,project){
      const age=t-info.flash.t;
      if(!this.casting(t))return;
      if(chapter===2 && !held && age<.08 && info.target){
        const row=nearest(info.track,t);
        const [a,b]=info.target.map(deg=>deg*Math.PI/180);
        const point=row && project([row[1]+5000*Math.cos(a)*Math.cos(b),row[2]+5000*Math.sin(a)*Math.cos(b),row[3]+76+5000*Math.sin(b)]);
        if(point){
          ctx.save();
          ctx.strokeStyle="#84f2d1";ctx.shadowColor="#000";ctx.shadowBlur=3;ctx.lineWidth=2;
          ctx.beginPath();ctx.arc(point.x,point.y,12,0,Math.PI*2);ctx.stroke();
          ctx.restore();
        }
      }
      const path=alternative()?info.trial.pts:info.flash.path;
      const pt=path?.find(p=>p[0]>=info.flash.t+.1);
      drawToss(ctx,w,h,age,"left",pt && project(pt.slice(1)));
    },
    update(t){
      const {agent,flash,trial,aim,kind,motion,lead}=info;
      const model=trial.f.pov, sim=alternative(), pop=sim?trial.end[0]:flash.pop[0];
      const age=t-flash.t, phase=age<-.1?0:age<.1?1:t<pop?2:3;
      const warning=sim?model.warning:model.recordedWarning;
      const nearCue=this.slow(t);
      const comparing=info.compareAt!=null && Math.abs(t-info.compareAt)<.005;
      const key=[chapter,held,phase,nearCue,comparing].join("/");
      if(key===last)return;
      last=key;
      get("view").textContent=(sim?"Trial":"Original")+" · "+(theirs()?agent.agent:"Your POV");
      label.textContent="0"+(chapter+1)+" / 04   ·   "+(sim?"Simulated":"Recorded");
      const click=(sim?kind:flash.kind).endsWith("underhand")?"Right-click":"Left-click";
      if(!theirs()){
        title.textContent=phase===0?(lead?"Start moving "+lead+" s before release":motion):phase===1?click+" · release":phase===2?"Return to fight height":"Check your swing";
        if(held){
          note.textContent="Same camera and time. Only the flight changes. Release to switch back.";
        }else if(sim && phase<2){
          note.textContent=(aim?"Aim "+aim+". ":"Keep the same aim. ")+click+" at release. "+motion+".";
        }else if(sim){
          note.textContent="The trial rejoins your recorded aim and footwork. Tap Throw to study the aim point.";
        }else{
          note.textContent=click+" at the throw mark. Watch your crosshair as you come out of cover.";
        }
      }else{
        const delta=model.recordedWarning-model.warning;
        title.textContent=warning==null?"First sight unknown":agent.agent+" gets ~"+warning+" ms of warning";
        if(comparing){
          const since=Math.round((t-pop)*1000+warning);
          note.textContent="Estimated first sight of the flash center "+Math.abs(since)+" ms "+(since>=0?"ago. ":"from now. ")+(held?"Release to switch back.":"Hold to compare the same instant.");
          return;
        }
        note.textContent=sim?(model.blind===false?"No direct blind predicted. ":model.blind==null?"Missing position at pop. ":model.reference.seconds?"Estimated blind on recorded movement. ":"Possible blind. Duration unknown. ")+
          (model.warning!=null && model.recordedWarning!=null?(delta===0?"Same visual warning.":Math.abs(delta)+" ms "+(delta>0?"less":"more")+" to react. "):"")+(info.compareAt!=null?"Tap Compare, then hold for the original.":"Hold to compare at this instant.") :
          (nearCue?"Watch the flash appear at half speed. ":"Watch for the first glimpse before the pop. ")+(agent.hit?agent.agent+" was blinded for "+agent.hit.seconds.toFixed(2)+" s.":"No blind recorded.");
      }
    },
    slow(t){
      if(!info || !theirs())return false;
      const model=info.trial.f.pov;
      const warning=chapter===3?model.warning:model.recordedWarning;
      const pop=chapter===3?info.trial.end[0]:info.flash.pop[0];
      return warning!=null && t>=pop-warning/1000-.12 && t<pop;
    }
  };
}
