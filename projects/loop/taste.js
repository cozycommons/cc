export const duration = 8000;

export const shotMs = film => film.world ? film.shotMs || 3000 : 2000;
export const lengthMs = film => film.world ? film.shots.length * shotMs(film) : duration;
export const voiceAt = (film,index) => index % 2 && film.replyVoice ? film.replyVoice : film.voice;
export const sheetColumns = film => film.replyVoice ? 4 : 3;
const lead = film => film.lead || film.shots[0][2];

export function features(film) {
  if (film.world) {
    const tags = new Set(['track:' + film.track, 'lead:' + film.lead, 'set:' + film.world,
      'format:' + film.format.toLowerCase(), 'voice:' + film.voice, 'light:' + film.light,
      'visual:' + film.render]);
    for (const topic of film.topics || []) tags.add('topic:' + topic.toLowerCase());
    for (const [, action, prop, camera] of film.shots) {
      tags.add('move:' + action);
      if (prop !== 'none') tags.add('prop:' + prop);
      tags.add('camera:' + camera);
    }
    return [...tags];
  }
  const tags = new Set(['track:' + film.track, 'lead:' + film.shots[0][2]]);
  for (const [, location, , prop, motion] of film.shots) {
    tags.add('set:' + location);
    tags.add('prop:' + prop);
    tags.add('move:' + motion);
  }
  return [...tags];
}

export function profile(recent) {
  const weights = new Map();
  recent.forEach(({ film, watched, liked, saved }, index) => {
    const attention = watched == null ? 0 : Math.min(watched / lengthMs(film), 1.5) * 3 - 1;
    const interest = (attention + (liked ? 4 : 0) + (saved ? 5 : 0)) * 0.97 ** index;
    for (const tag of features(film)) {
      const importance = /^(lead|topic|format|visual):/.test(tag) ? 2 : 1;
      weights.set(tag, (weights.get(tag) || 0) + interest * importance);
    }
  });
  return weights;
}

export function brief(weights) {
  const tags = [...weights].sort((a,b) => b[1] - a[1]);
  return {
    microdramaInterest: Math.sign(weights.get('format:microdrama') || 0),
    favor: tags.filter(([, score]) => score > 0).slice(0, 8).map(([tag]) => tag),
    avoid: tags.filter(([, score]) => score < 0).slice(-5).map(([tag]) => tag),
    direction: 'Use these tastes for most films but try something unexpected too. Explicit audience notes take priority.'
  };
}

export function rank(films, weights, random = Math.random) {
  const scored = films.map(film => {
    const tags = features(film);
    const match = tags.reduce((acc, tag) => acc + (weights.get(tag) || 0), 0) / tags.length;
    return { film, score: match + random() * 2 + (film.personal ? 2 : 0) };
  }).sort((a,b) => b.score - a.score);

  const result = [];
  while (scored.length) {
    const last = result.length && lead(result.at(-1));
    const different = scored.findIndex(({ film }) => lead(film) !== last);
    const explore = result.length % 5 === 4;
    const index = explore ? Math.floor(random() * scored.length) : Math.max(0, different);
    result.push(scored.splice(index, 1)[0].film);
  }
  return result;
}
