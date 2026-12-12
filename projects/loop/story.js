import { sheetColumns } from './taste.js';

const sheets = new Map();
let engine, loading;

function sheet(film) {
  if (!sheets.has(film.id)) {
    if (sheets.size >= 10) sheets.delete(sheets.keys().next().value);
    const img = new Image();
    img.src = film.personal ? '/api/feed?image=' + film.id : '/scenes/' + film.id + '.jpg';
    sheets.set(film.id,img);
  }
  return sheets.get(film.id);
}

function loadWorld() {
  loading ??= import('./world.js').then(module => {
    engine = module;
    engine.warm();
  }).catch(() => { engine = null; });
}

export function preloadStory(film) {
  if (film.photo) sheet(film);
  if (film.render === 'simulation') loadWorld();
}

export function usesPhoto(film, index) {
  return film.photo && (film.render === 'cinematic' || film.cutaways?.includes(index+1));
}

function photograph(ctx, img, index, p, height, film) {
  const angle = film.shots[index][3];
  const columns = sheetColumns(film);
  const w = img.naturalWidth / columns;
  const h = img.naturalHeight / 2;
  const push = angle === 'wide' || angle === 'overhead' ? 1-p : p;
  const zoom = Math.max(540/w,height/h) * (1.13+.15*push+.065*Math.exp(-p*14));
  const x = (index%columns+.5)*w + Math.sin(index*3+p*2)*.04*w;
  const y = (Math.floor(index/columns)+.5)*h + (p-.5)*.067*h;
  ctx.drawImage(img,x-270/zoom,y-height/2/zoom,540/zoom,height/zoom,0,0,540,height);
}

export function story(ctx, film, index, p, height) {
  const img = usesPhoto(film,index) && sheet(film);
  if (img && !img.complete) return false;
  if (img?.naturalWidth) {
    photograph(ctx,img,index,p,height,film);
    return true;
  }
  loadWorld();
  if (engine === undefined) return false;
  const frame = engine?.simulate(ctx,film,index,p,height);
  if (frame != null) return frame;
  const backdrop = ctx.createLinearGradient(0,0,540,height);
  backdrop.addColorStop(0,'#44377a');
  backdrop.addColorStop(1,'#161521');
  ctx.fillStyle = backdrop;
  ctx.fillRect(0,0,540,height);
  ctx.font = '44px Anton,sans-serif';
  ctx.textAlign = 'center';
  ctx.fillStyle = '#fff';
  ctx.fillText(film.sign,270,height*.53,405);
  ctx.textAlign = 'left';
  return true;
}
