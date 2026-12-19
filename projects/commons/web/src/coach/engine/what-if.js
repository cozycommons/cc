import { coachFetch } from "./coachBridge.js";
import { blindOpacity } from "./flash-view.js";
import { nearest } from "./study-analysis.js";

const get=id=>document.getElementById("fs-"+id);
const seconds=n=>n.toFixed(2)+" s";
const warning=ms=>ms==null?"unknown":ms===0?"<10 ms":ms+" ms";

export function makeTrial(source, data, canvas, tint, status) {
  const model=data.pov, ctx=canvas.getContext("2d");
  return {
    source,f:data,pts:data.path,end:data.pop,padded:data.path.map(p=>[...p,0,0,0]),
    pose(t){
      const path=model.camera;
      return path.length && t>=path[0][0] && t<=path.at(-1)[0]?nearest(path,t):null;
    },
    capture(image,t,marker){
      if(canvas.width!==image.width || canvas.height!==image.height){
        canvas.width=image.width;canvas.height=image.height;
      }
      ctx.drawImage(image,0,0);
      const cue=model.cue!=null && Math.abs(model.cue-t)<.005;
      const contact=data.bounces?.some(p=>Math.abs(p[0]-t)<.005);
      const game=canvas.closest(".game-pov");
      if (!game && (cue || contact) && marker && Math.abs(marker.z)<=1) {
        const x=(marker.x+1)*canvas.width/2, y=(1-marker.y)*canvas.height/2;
        const scale=canvas.width/Math.max(1,canvas.clientWidth);
        ctx.save();
        ctx.translate(x,y);
        ctx.scale(scale,scale);
        ctx.strokeStyle="#ffbd63";ctx.lineWidth=2;ctx.shadowColor="black";ctx.shadowBlur=4;
        ctx.beginPath();ctx.arc(0,0,10,0,Math.PI*2);ctx.stroke();
        ctx.restore();
      }
      const elapsed=t-data.pop[0], duration=model.reference.seconds;
      const remaining=duration-elapsed;
      const active=model.blind && elapsed>=0 && remaining>0;
      tint.style.opacity=active?(game?blindOpacity(remaining,duration):Math.min(1,remaining/.55)):0;
      const text=game?(active?"Estimated blind":""):marker && cue?"Estimated first sight":marker && contact?"Bounce location":elapsed<0?"Pop in "+seconds(-elapsed):model.blind==null?"No track at pop":
        !model.blind?"No direct blind predicted":!duration?"Possible blind · duration unknown":
        active?"~"+seconds(remaining)+" left":"Example blind ended";
      if(status.textContent!==text)status.textContent=text;
    }
  };
}

export function comparison(main, api, edit, resume) {
  const panel=document.createElement("div");
  panel.id="fs-trial";
  panel.innerHTML='<canvas></canvas><div class="wi-tint"></div><b>What if</b><span></span>';
  get("film").append(panel);
  const bar=document.createElement("section");
  bar.id="fs-options";
  bar.innerHTML=`<div><button id="fs-pair">What if?</button>
    <select id="fs-response" aria-label="Opponent response">
      <option value="recorded">Recorded movement</option><option value="hold">Keep looking</option>
      <option value="turn">Turn away</option><option value="retreat">Step back</option>
    </select><button id="fs-edit">Drag aim</button><select id="fs-type" aria-label="Trial throw"><option value="underhand">Underhand</option><option value="overhand">Overhand</option></select><button id="fs-first" hidden>First sight</button><button id="fs-bounce" hidden>Bounce</button><button id="fs-result">Trial pop</button>
    <button id="fs-check-pair">Check trial coverage</button><button id="fs-teach">Teach me this throw</button><button id="fs-find">Find less warning</button><button id="fs-return">Compare again →</button></div><p role="status"></p>
    <details><summary>How the estimate works</summary><p></p></details>`;
  get("strip").after(bar);
  const input=get("response"), canvas=panel.querySelector("canvas"), message=bar.querySelector("p");
  const status=panel.querySelector("span"), tint=panel.querySelector(".wi-tint");
  const pad=document.createElement("div");
  pad.id="fs-drag";
  pad.textContent="Drag to change aim";
  panel.hidden=bar.hidden=pad.hidden=true;
  get("film").append(pad);
  let active=false,editing=false,trial=null,request=null, context=null;
  const find=get("find");
  const verdict=document.createElement("p");
  verdict.setAttribute("role","status");
  message.before(verdict);
  function clear(){
    verdict.hidden=true;
    find.disabled=false;
    request?.abort();
    request=null;trial=null;
    tint.style.opacity=0;
    canvas.hidden=true;
    bar.querySelector("details").hidden=true;
    get("result").disabled=true;
    get("first").hidden=get("bounce").hidden=true;
  }
  function layout(){
    const can=context?.agent && /kayo_flash/i.test(String(context.flash?.kind || ""));
    bar.hidden=!can && !editing;
    panel.hidden=!active;
    pad.hidden=!editing;
    main.classList.toggle("paired",active);
    main.classList.toggle("editing-aim",editing);
    for(const el of [input,get("edit"),get("result"),find,get("teach"),get("check-pair")])el.hidden=!active;
    get("type").hidden=!active && !editing;
    get("type").value=get("kind").value;
    get("return").hidden=!editing;
    get("pair").hidden=editing;
    get("pair").textContent=active?"Original only":"What if?";
    message.hidden=!active && !editing;
    window.dispatchEvent(new Event("resize"));
    api.invalidate();
  }
  async function refresh(){
    clear();
    if(!active || !context?.agent)return;
    const {round,flash,agent}=context;
    const body={index:round.flashes.indexOf(flash),observer:agent.id,reaction:input.value,
      kind:get("kind").value,yaw:+get("yaw").value,pitch:+get("pitch").value};
    const call=request=new AbortController();
    api.invalidate();
    status.textContent="Computing…";
    message.textContent="Testing the flight against "+agent.agent+"’s view…";
    try{
      const res=await coachFetch("/api/replays/"+encodeURIComponent(round.match_id)+"/rounds/"+round.round+"/flashes",
        {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body),signal:call.signal});
      const data=await res.json();
      if(call!==request)return;
      if(!res.ok || !data.pov)throw Error(data.error||"No comparison available");
      const model=data.pov, ref=model.reference;
      trial=makeTrial(flash,data,canvas,tint,status);
      canvas.hidden=false;
      get("result").disabled=false;
      const bounce=data.bounces?.[0]?.[0];
      get("first").hidden=model.cue==null;
      get("bounce").hidden=bounce==null;
      const before=bounce!=null && model.cue!=null && model.cue<bounce;
      const extra=model.warning!=null && model.recordedWarning!=null && model.warning>model.recordedWarning+25;
      const less=model.blind && model.warning!=null && model.recordedWarning!=null && model.recordedWarning-model.warning>=50;
      const caution=before?" Visible before the bounce.":extra?" More time to react.":
        less?" Watch when the flash first appears. The trial gives "+(model.recordedWarning-model.warning)+" ms less visual warning.":"";
      const noise=model.sounds.map(s=>s.event+" "+seconds(data.pop[0]-s.at)+" before pop at "+s.distance+" m").join(" · ");
      const actual=agent.hit?seconds(agent.hit.seconds)+" recorded":"No recorded blind";
      const result=model.blind==null?"track missing":!model.blind?"no direct blind predicted":
        ref.seconds?"~"+seconds(ref.seconds)+" example blind":"possible blind";
      const shot=round.shots.find(s=>s[1]===flash.player && s[0]>=flash.pop[0] && s[0]<=flash.pop[0]+2);
      const delay=shot?shot[0]-data.pop[0]:null;
      const follow=delay==null?"":delay<0?" Your shot comes before this pop.":model.blind && ref.seconds?
        (delay<ref.seconds?" At your shot, ~"+seconds(ref.seconds-delay)+" would remain.":" Your shot falls after the example blind."):"";
      message.textContent=agent.agent+" · "+actual+" → "+result+". "+(model.warning!=null && model.recordedWarning!=null?"First sight to pop "+warning(model.recordedWarning)+" → "+warning(model.warning)+".":"Yaw "+body.yaw+"°, pitch "+body.pitch+"°.")+caution+follow;
      bar.querySelector("details").hidden=false;
      bar.querySelector("details p").textContent="First sight to pop "+warning(model.recordedWarning)+" → "+warning(model.warning)+". "+
        (model.angle==null?"No confirmed view of the pop. ":"Pop "+model.angle+"° from the center of the view. ")+
        (ref.n?"The example uses the median of "+ref.n+" enemy blinds from your other rounds with this throw type. ":"No matching duration samples. ")+
        (data.calibrated?"Estimated from the start of your recorded flight. ":"Uses standard throw physics. ")+
        "Brightness and recovery are illustrative. The sightline check uses facing, range, walls and smoke. "+
        (body.reaction==="recorded"?"Movement and facing follow the recording.":!model.camera.length?"No early visual cue to react to.":body.reaction==="hold"?"Facing stays fixed from the first visible cue until after the pop.":
        "The response starts 200 ms after the first visible cue. "+(body.reaction==="turn"?"Turn 125° over 180 ms.":"Move back up to 1 m, limited by cover."))+
        " Possible sound cues · "+noise+". Distances are estimates. We don’t know what was heard. Game view uses synthesized cues for the selected flight.";
      window.dispatchEvent(new Event("resize"));
      api.invalidate();
    }catch(e){
      if(call!==request)return;
      status.textContent="Unavailable";message.textContent=e.message;
    }
  }
  find.onclick=async()=>{
    if(!context?.agent)return;
    const {round,flash}=context;
    const current=request;
    find.disabled=true;
    verdict.hidden=false;
    verdict.textContent="Checking nearby throws against your recorded fight…";
    try{
      const query=new URLSearchParams({match:round.match_id,round:round.round,release:flash.t.toFixed(2),observer:context.agent.id});
      const res=await coachFetch("/api/my-flashes?"+query,{signal:current?.signal});
      const book=await res.json();
      if(current!==request)return;
      if(!res.ok || !book.choices)throw Error(book.error||"Search unavailable for this throw.");
      const c=book.choices.find(x=>x.better);
      if(!c){
        verdict.textContent=book.note||"No verified improvement for this opponent.";
        return;
      }
      input.value="recorded";
      get("kind").value=get("type").value=c.kind;
      get("yaw").value=c.yaw;
      get("pitch").value=c.pitch;
      const pov=get("pov");
      const target=[...pov.options].find(o=>round.players[o.value]?.agent===c.observer);
      if(target && target.value!==pov.value){
        pov.value=target.value;
        pov.dispatchEvent(new Event("change"));
      }else refresh();
      jump(flash.t);
      const aim=[c.yaw && Math.abs(c.yaw)+"° "+(c.yaw>0?"right":"left"),
        c.pitch && Math.abs(c.pitch)+"° "+(c.pitch>0?"higher":"lower")].filter(Boolean);
      verdict.hidden=false;
      verdict.textContent="Try "+[c.kind,...aim].join(", ")+". "+
        (book.drift>1?"Check in game. The model missed your original pop by "+book.drift+" m.":"");
    }catch(e){
      if(current===request)verdict.textContent=e.message;
    }finally{if(current===request)find.disabled=false;}
  };
  input.onchange=refresh;
  get("type").onchange=()=>{
    get("kind").value=get("type").value;
    if(active)refresh();
  };
  function jump(t){
    if(t!=null){api.play(false);api.seek(t);}
  }
  get("first").onclick=()=>{get("study").click();jump(trial?.f.pov.cue);};
  get("bounce").onclick=()=>{get("study").click();jump(trial?.f.bounces[0]?.[0]);};
  get("result").onclick=()=>jump(trial?.end[0]);
  get("pair").onclick=()=>{active=!active;layout();refresh();};
  get("edit").onclick=()=>{edit();editing=true;pad.textContent="Drag to change aim";message.textContent="Drag on your view at release. Your recorded movement stays the same.";layout();};
  get("return").onclick=()=>{resume();active=true;layout();refresh();};
  function aim(e){
    const rect=pad.getBoundingClientRect(),f=rect.width/(2*Math.tan(51.5*Math.PI/180));
    const x=e.clientX-rect.left-rect.width/2,y=rect.height/2-e.clientY+rect.top;
    const row=nearest(context.round.tracks[context.flash.player],context.flash.t);
    const pitch=(row?.[5]||0)*Math.PI/180;
    const forward=f*Math.cos(pitch)-y*Math.sin(pitch);
    get("yaw").value=Math.round(Math.atan2(x,forward)*180/Math.PI);
    get("pitch").value=Math.round(Math.atan2(f*Math.sin(pitch)+y*Math.cos(pitch),Math.hypot(forward,x))*180/Math.PI-(row?.[5]||0));
    pad.textContent="Yaw "+get("yaw").value+"° · Pitch "+get("pitch").value+"°";
    api.invalidate();
  }
  pad.onpointerdown=e=>{pad.setPointerCapture(e.pointerId);aim(e);};
  pad.onpointermove=e=>{if(pad.hasPointerCapture(e.pointerId))aim(e);};
  return {
    get trial(){return trial;},get active(){return active;},get editing(){return editing;},
    sync(round,flash,agent){
      const keep=active && agent && context?.flash===flash;
      if (context?.flash!==flash) input.value="recorded";
      context={round,flash,agent};
      active=!!keep;editing=false;clear();layout();
      if(active)refresh();
    },
    start(reaction){
      if(!context?.agent)return;
      if([...input.options].some(o=>o.value===reaction))input.value=reaction;
      active=true;layout();refresh();
    },
    link(params){
      if(active){params.set("whatif","1");params.set("reaction",input.value);}
      else{params.delete("whatif");params.delete("reaction");}
    }
  };
}
