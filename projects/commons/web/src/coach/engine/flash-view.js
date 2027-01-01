// Recorded paths have no contact event. Infer a windup only when both the
// shortened fuse and a nearby change in velocity support it.
export function visualFlight(f, kind) {
  const pop=f.pop?.[0], limit=kind.endsWith("underhand")?1:1.6;
  const when=pop-.8, path=f.path||[];
  let bounce=f.bounces?.[0];
  if (!bounce && !f.bounces && pop-f.t<limit-.025 && when>f.t) {
    for (let i=1;i<path.length-1;i++) {
      const a=path[i-1], b=path[i], c=path[i+1];
      const dt=b[0]-a[0], next=c[0]-b[0];
      if (Math.abs(b[0]-when)>.12 || dt<.015 || next<.015) continue;
      const change=Math.hypot(...[1,2,3].map(k=>(c[k]-b[k])/next-(b[k]-a[k])/dt));
      if (change>350) {
        bounce=[when,...b.slice(1)];
        break;
      }
    }
  }
  const windup=bounce && Math.abs(pop-bounce[0]-.8)<.025 && bounce[0]-f.t<=limit-.8+.001;
  return {...f,kind,bounces:windup?[bounce]:[]};
}

// Illustrative recovery curve. Short grazes never fill the screen.
export function blindOpacity(remaining,duration) {
  if (!(remaining>0 && duration>0)) return 0;
  const fraction=Math.min(1,remaining/Math.min(.65,duration));
  return Math.min(1,duration/.65)*fraction*fraction*(3-2*fraction);
}

export function cueEvents(f) {
  if (!f?.pop) return [];
  const events=[];
  if (f.path?.length) events.push(["release",f.path[0]]);
  if (f.bounces?.length) events.push(["windup",f.bounces[0]]);
  events.push(["pop",f.pop]);
  return events;
}
