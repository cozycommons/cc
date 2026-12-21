import { coachFetch } from "./coachBridge.js";
const get=id=>document.getElementById("fs-"+id);

export function verdict(test){
  if(test.reason)return ["blocked",test.reason];
  if(test.warning==null)return ["unknown","Pop visible · timing unknown"];
  return [test.warning<=250?"short":"long",test.warning+" ms warning"];
}

export function makeCoverage(main,api,select,close){
  const panel=document.createElement("section");
  panel.id="fs-coverage";
  panel.hidden=true;
  panel.innerHTML=`<div class="cv-tools"><button id="fs-cv-back">← Recording</button><button id="fs-cv-flight">Replay throw</button><button id="fs-cv-change">Adjust throw</button></div>
    <div id="fs-cv-status" role="status"></div>
    <div id="fs-cv-body" hidden>
    <div class="cv-focus"><small></small><h2></h2><p></p></div>
    <div class="cv-grid"><div><div class="cv-map"><img alt=""><svg viewBox="0 0 100 100" aria-hidden="true"></svg></div>
    <div class="cv-key">◆ Pop · numbers are holds</div></div><div class="cv-list"></div></div>
    <details><summary>How to read this</summary><p></p></details></div>`;
  get("strip").after(panel);
  const list=panel.querySelector(".cv-list"), map=panel.querySelector(".cv-map"), focus=panel.querySelector(".cv-focus");
  let request, round, flash, report, index=0, flight, settings;
  const test=h=>flight?h.trial:h.recorded;
  const current=()=>report?.holds[index];
  function renderMap(){
    map.querySelectorAll("button,i").forEach(b=>b.remove());
    const m=round.minimap;
    const xy=([,x,y])=>[y*m.xm+m.xa,x*m.ym+m.ya];
    const path=flight?.f || flash;
    const coords=report.holds.map(h=>xy(h.pose)), pop=xy(path.pop);
    const points=[...coords,pop,xy(path.path?.[0]||path.pop)];
    const bounds=[0,1].map(i=>[Math.min(...points.map(p=>p[i])),Math.max(...points.map(p=>p[i]))]);
    const size=Math.max(.12,...bounds.map(([lo,hi])=>hi-lo))*1.32;
    const [left,top]=bounds.map(([lo,hi])=>(lo+hi-size)/2);
    const local=([u,v])=>[100*(u-left)/size,100*(v-top)/size];
    const img=map.querySelector("img");
    img.style.cssText="width:"+100/size+"%;left:"+(-100*left/size)+"%;top:"+(-100*top/size)+"%";
    img.onerror=()=>img.hidden=true;
    img.hidden=false;
    img.src=m.image;
    const svg=map.querySelector("svg");
    svg.replaceChildren();
    function line(rows,color,width){
      const path=document.createElementNS(svg.namespaceURI,"polyline");
      path.setAttribute("points",rows.map(p=>local(xy(p)).join(",")).join(" "));
      path.setAttribute("stroke",color);
      path.setAttribute("stroke-width",width);
      svg.append(path);
    }
    for(const track of Object.values(round.tracks))line(track.filter((_,i)=>i%6===0),"#809cb644",.45);
    line([...(path.path||[]),path.pop],"#ffffff",.85);
    function pin(el,point){
      const [x,y]=local(point);
      el.style.left=x+"%";el.style.top=y+"%";
      map.append(el);
    }
    const diamond=document.createElement("i");
    diamond.textContent="◆";
    pin(diamond,pop);
    // Spread close labels while leaving a leader to the exact measured spot.
    const occupied=[local(pop)];
    coords.forEach((p,i)=>{
      const h=report.holds[i], b=document.createElement("button");
      b.textContent=i+1;
      b.dataset.grade=verdict(test(h))[0];
      b.setAttribute("aria-label","Watch hold "+(i+1)+" · "+h.label+" · "+h.zone);
      b.setAttribute("aria-pressed",i===index);
      b.onclick=()=>choose(i);
      const [x,y]=local(p);
      const gap=3400/Math.max(260,map.clientWidth);
      let pos=[x,y];
      for(let k=0;k<100;k++){
        const radius=gap*Math.sqrt(k/6), angle=k*2.4;
        const a=x+radius*Math.cos(angle), c=y+radius*Math.sin(angle);
        if(a<5 || c<5 || a>95 || c>95 || occupied.some(([u,v])=>Math.hypot(a-u,c-v)<gap))continue;
        pos=[a,c];break;
      }
      occupied.push(pos);
      const leader=document.createElementNS(svg.namespaceURI,"polyline");
      leader.setAttribute("points",x+","+y+" "+pos.join(","));
      leader.setAttribute("stroke","white");
      leader.setAttribute("stroke-width",".55");
      svg.append(leader);
      pin(b,[left+pos[0]*size/100,top+pos[1]*size/100]);
    });
  }
  function choose(i,time,play=true){
    index=i;
    const h=current(), result=test(h);
    const pop=(flight?.end || flash.pop)[0];
    const [grade,text]=verdict(result);
    const delta=flight && h.recorded.warning!=null && result.warning!=null?result.warning-h.recorded.warning:null;
    const gap=h.gap+flash.pop[0]-pop;
    const timing=h.gap!=null?" Fight angle sampled "+Math.abs(gap).toFixed(2)+" s "+(gap>=0?"after":"before")+" pop.":"";
    const actual=h.gap!=null?"Recorded · "+(h.hit?"blinded":h.actual?.toLowerCase()||"no blind recorded")+" at pop. ":"";
    const detail=flight?"Original · "+verdict(h.recorded)[1]+". "+(delta==null || result.reason?"":Math.abs(delta)+" ms "+(delta>0?"more":"less")+" warning. "):actual;
    focus.dataset.grade=grade;
    focus.querySelector("small").textContent=(flight?"Trial":"Original")+" · "+h.source+(h.rounds>1?" · "+h.rounds+" rounds":"");
    focus.querySelector("h2").textContent=h.label+" · "+text;
    focus.querySelector("p").textContent=detail+(result.reason?"No direct exposure here.":result.warning==null?"Pop in view.":result.warning<=250?"Little time to turn here.":"Early warning here.")+timing;
    const evidence=panel.querySelector("details p");
    evidence.textContent=(h.gap==null?"":h.clue?"Before release · "+h.clue+". ":"No cue linked to this opponent in the 5 s before release. ")+evidence.dataset.method;
    list.replaceChildren();
    report.holds.forEach((spot,j)=>{
      const b=document.createElement("button");
      const [grade,value]=verdict(test(spot));
      b.dataset.grade=grade;
      b.setAttribute("aria-pressed",i===j);
      const number=document.createElement("b"),name=document.createElement("span"),sub=document.createElement("small");
      number.textContent=j+1;
      name.textContent=spot.gap!=null?spot.label.split(" · ")[0]+" · "+spot.zone:spot.label==="Tucked"?"Tucked · "+spot.zone:spot.zone;
      sub.textContent=value;
      name.append(sub);
      b.append(number,name);
      b.title=spot.label+" · "+spot.source;
      b.onclick=()=>choose(j);
      list.append(b);
    });
    renderMap();
    select(flash,pop,time??flash.t-.15,play);
    get("view").textContent="What if · "+(i+1)+" / "+h.zone;
    if(play && get("film").getBoundingClientRect().top<0)get("film").scrollIntoView({block:"start"});
  }
  get("cv-flight").onclick=()=>choose(index);
  get("cv-back").onclick=()=>close(false);
  get("cv-change").onclick=()=>close(true);
  return {
    get active(){return !panel.hidden;},
    get pose(){return current()?.pose;},
    get flight(){return flight;},
    get flash(){return current()?flash:null;},
    get settings(){return settings;},
    get index(){return index;},
    clear(){
      request?.abort();request=null;
      report=flight=flash=settings=null;index=0;
      panel.hidden=true;
      main.classList.remove("checking-holds");
    },
    async open(r,f,trial,selected,time){
      this.clear();
      panel.hidden=false;
      main.classList.add("checking-holds");
      round=r;flash=f;settings=trial;index=selected;
      api.play(false);
      get("cv-flight").hidden=get("cv-body").hidden=true;
      get("cv-change").hidden=!/kayo_flash/i.test(String(flash.kind || ""));
      get("cv-status").textContent="Checking sightlines from recorded positions…";
      const call=request=new AbortController();
      try{
        const res=await coachFetch("/api/replays/"+encodeURIComponent(r.match_id)+"/rounds/"+r.round+"/coverage",{
          method:"POST",headers:{"Content-Type":"application/json"},signal:call.signal,
          body:JSON.stringify({index:r.flashes.indexOf(f),...trial})
        });
        const data=await res.json();
        if(call!==request)return;
        if(!res.ok)throw Error(data.error||"Coverage unavailable.");
        if(!data.holds.length)throw Error("No nearby recorded holds to test. This throw is ungraded.");
        report=data;
        if(data.flight)flight={source:f,f:data.flight,end:data.flight.pop,pts:data.flight.path,padded:data.flight.path.map(p=>[...p,0,0,0])};
        const n=data.holds.filter(h=>!test(h).reason).length;
        get("cv-status").textContent=n+" of "+data.holds.length+" sampled holds face the pop · tap a hold";
        panel.querySelector("details p").dataset.method="Each view holds a sampled position and facing still. Tucked views face you. Other angles come from sightlines toward your route in other rounds. Only the thrower is shown. Cover, known smoke and facing are checked at the pop. Green means at most 250 ms of estimated visual warning, amber means more. The glow or sound may give earlier warning. No reaction or blind duration is assumed. These samples are not odds of success."+
          (data.shot==null?" No shot recorded from you within 3 s of the original pop.":" Your first shot was "+data.shot.toFixed(2)+" s after the original pop.");
        get("cv-flight").hidden=get("cv-body").hidden=false;
        const i=data.holds[selected]?selected:0;
        const warning=test(data.holds[i]).warning;
        const pop=(flight?.end || flash.pop)[0];
        choose(i,time??(warning!=null?pop-warning/1000+Math.min(.08,warning/2000):pop),false);
      }catch(e){
        if(call===request)get("cv-status").textContent=e.message;
      }
    }
  };
}
