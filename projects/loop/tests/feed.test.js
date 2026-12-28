import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import films from '../library.json' with { type: 'json' };
import { direct, stageFor, validFilm, writersRoom } from '../director.js';
import { duration, lengthMs, features, brief, profile, rank, sheetColumns, voiceAt } from '../taste.js';
import { cue } from '../sound.js';
import { usesPhoto } from '../story.js';

test('launch stories have complete visual and narration assets', () => {
  assert.ok(films.length >= 50);
  assert.equal(new Set(films.map(f => f.id)).size, films.length);
  assert.ok(new Set(films.map(f => f.voice)).size >= 5);
  assert.ok(new Set(films.map(f => f.world)).size >= 6);
  assert.ok(films.some(f => f.photo) && films.some(f => !f.photo));
  for (const film of films) {
    assert.ok(validFilm(film), film.id);
    assert.ok(lengthMs(film) >= 24000 && lengthMs(film) <= 36000);
    assert.ok(existsSync(new URL('../public/voices/' + film.id + '.mp3', import.meta.url)), film.id);
    if (film.photo) {
      assert.equal(film.shots.length, 2*sheetColumns(film));
      assert.ok(existsSync(new URL('../public/scenes/' + film.id + '.jpg', import.meta.url)), film.id);
    }
    if (film.render === 'simulation') {
      assert.ok(stageFor(film.stage, film.shots)?.pieces.length, film.id);
    }
  }
});

test('personalization uses actual running time and leaves older saves playable', () => {
  const film = films[0];
  const weight = signal => profile([{ film, ...signal }]).get('lead:' + film.lead);
  assert.ok(weight({ watched: 100 }) < 0);
  assert.ok(weight({ watched: lengthMs(film) }) > 0);
  assert.ok(weight({ watched: lengthMs(film) * 2 }) > weight({ watched: lengthMs(film) }));
  assert.ok(weight({ liked: true }) > 0);
  assert.ok(weight({ saved: true }) > 0);
  const legacy = { track:'phonk', shots:[['old clip','court','cat','frog','orbit']] };
  assert.equal(lengthMs(legacy),duration);
  assert.ok(features(legacy).includes('lead:cat'));
  assert.equal(lengthMs({ ...film, shots:film.shots.slice(1) }),20000);
});

test('simulation inserts replace only the shots that need custom artwork', () => {
  const hybrid = films.find(f => f.cutaways?.length);
  assert.ok(hybrid.photo && hybrid.stage);
  assert.ok(features(hybrid).includes('visual:simulation'));
  assert.deepEqual(hybrid.shots.flatMap((_,i) => usesPhoto(hybrid,i) ? [i+1] : []),hybrid.cutaways);
  assert.ok(hybrid.cutaways.length < hybrid.shots.length);
});

test('the same interests steer ranking and generation', () => {
  const weights = profile([
    { film: films[0], watched: lengthMs(films[0]), liked: true, saved: true },
    { film: films[1], watched: 0 }
  ]);
  const ranked = rank([films[1], films[0]], weights, () => .5);
  assert.deepEqual(ranked, films.slice(0,2));
  assert.ok(brief(weights).favor.includes('lead:man'));
  assert.ok(brief(weights).avoid.includes('lead:woman'));
  assert.ok(weights.get('topic:huss') > 0);
  assert.ok(weights.get('visual:cinematic') > 0);
  assert.ok(weights.get('voice:ash') > 0);
  const shuffled = rank(films, weights);
  assert.equal(new Set(shuffled).size, films.length);
});

test('Astra researches explicit requests separately and cannot set stored ids, media or counts', async t => {
  const notes = ['more ocean', 'research this trending slang'];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    const text = body.tools ? 'Example rhythm' : JSON.stringify({ films: [
      null, { ...films[0], shots: [] }, { ...films[0], likes: 99, topics: ['ocean', {}, 'x'.repeat(99)] }
    ] });
    return Response.json({ output: [{ type: 'message', content: [{ text }] }] });
  });
  const result = await direct(3, notes, { favor: ['lead:cat'] });
  assert.equal(requests.length,2);
  assert.equal(requests[0].tools[0].type,'web_search');
  assert.equal(requests[0].text,undefined);
  assert.equal(requests[1].model,'gpt-6.3-astra');
  assert.match(requests[1].input,/Example rhythm/);
  assert.match(requests[1].input,/more ocean/);
  assert.match(requests[1].input,/lead:cat/);
  assert.equal(result.length, 1);
  assert.deepEqual(result[0].topics,['ocean']);
  for (const key of ['likes','id','stage','photo','narrated','owner']) assert.ok(!(key in result[0]));
});

test('microdramas alternate two voices across eight faster shots and keep the full runtime', async t => {
  const drama = films.find(f => f.replyVoice);
  assert.ok(drama);
  assert.equal(validFilm({ ...drama, replyVoice:drama.voice }),false);
  assert.equal(validFilm({ ...drama, replyVoice:'unknown' }),false);
  assert.equal(validFilm({ ...drama, shots:drama.shots.slice(0,6) }),false);
  assert.equal(validFilm({ ...drama, render:'simulation' }),false);
  const assignments = [];
  t.mock.method(globalThis,'fetch',async (_,options) => {
    const body = JSON.parse(options.body);
    const { theme } = JSON.parse(body.input.split('brief: ')[1]);
    assignments.push(theme.assignment);
    const text = JSON.stringify({ films:[{ ...drama, shotMs:100 }] });
    return Response.json({ output:[{ type:'message', content:[{ text }] }] });
  });
  const taste = brief(profile([{ film:drama, liked:true }]));
  t.mock.method(Math,'random',() => .99);
  const film = await writersRoom([],taste,false);
  assert.match(assignments[0],/microdrama/i);
  assert.equal(sheetColumns(film),4);
  assert.equal(film.shotMs,3000);
  assert.equal(lengthMs(film),24000);
  assert.deepEqual(film.shots.map((_,i) => voiceAt(film,i)),Array(4).fill([drama.voice,drama.replyVoice]).flat());
  // A negative format score can fall outside the five strongest avoidance tags.
  const skipped = brief(profile([{ film:{ ...drama, topics:['a','b','c','d'] }, watched:100 }]));
  assert.equal(skipped.microdramaInterest,-1);
  assignments.length = 0;
  await writersRoom([],skipped,false);
  assert.equal(assignments.length,1);
  assert.doesNotMatch(assignments[0],/microdrama/i);
});

test('custom 3D staging rejects unbounded motion, sizes, assets and colors', () => {
  const { stage, shots } = films.find(f => f.stage);
  const valid = stage.pieces[0];
  const invalid = [['url','red'],['box','#ffffff',0,0,0,1,1,1e9],['box',{},0,0,0,1,1,1]];
  const clean = stageFor({ ...stage, pieces:[...invalid,valid], script:true },shots);
  assert.deepEqual(clean,{ path:stage.path, pieces:[valid] });
  assert.equal(stageFor({ ...stage, path:stage.path.slice(1) },shots),undefined);
  assert.equal(stageFor({ ...stage, path:stage.path.map(() => [0,0,Infinity,0]) },shots),undefined);
});

test('each request directs one film, and automatic requests spread across the lanes', async t => {
  const themes = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.reasoning.effort,'high');
    themes.push(JSON.parse(body.input.split('brief: ')[1]).theme);
    const text = JSON.stringify({ films:[films[0], films[1]] });
    return Response.json({output:[{ type:'message',content:[{text}] }]});
  });
  const random = t.mock.method(Math,'random',() => 0);
  for (const value of [0,.4,.8]) {
    random.mock.mockImplementation(() => value);
    const film = await writersRoom([],{},false);
    assert.equal(film.title,films[0].title);
    assert.equal(lengthMs(film),24000);
  }
  assert.equal(new Set(themes.map(theme => theme.assignment)).size,3);
  await writersRoom(['a heist'],{},true);
  assert.equal(themes.length,4);
  assert.match(themes[3].assignment,/latest request/);
  assert.equal(themes[3].optionalInspiration,undefined);
  t.mock.method(globalThis,'fetch',async () => new Response(null,{status:503}));
  await assert.rejects(writersRoom([],{},false));
});

test('follow paths turn the short way around the heading seam', async () => {
  const { interpolatePose } = await import('../world.js');
  const a = [0,1,1,175], b = [1,3,1,-165];
  assert.deepEqual(interpolatePose(a,b,.5),[.5,2,1,185]);
  assert.deepEqual(interpolatePose(b,a,.5),[.5,2,1,-175]);
});

test('narration lines start on their own shots even when speech lengths differ', () => {
  const film = { ...films[0], personal:true, shotMs:4000, voiceBytes:[1,1,1,1,1,1] };
  assert.deepEqual(cue(film,0,2,0),{ delay:0, offset:0, rate:1 });
  assert.deepEqual(cue(film,1,2,0),{ delay:4, offset:0, rate:1 });
  assert.deepEqual(cue(film,1,2,5000),{ delay:0, offset:1, rate:1 });
  assert.equal(cue(film,0,2,3000),null);
  // Six seconds of speech in a four second shot plays 1.5 times faster and ends with the shot.
  assert.deepEqual(cue(film,0,6,2000),{ delay:0, offset:3, rate:1.5 });
  assert.equal(cue(film,0,6,4000),null);
});

test('a launch recording still stretches to the length of its film', () => {
  assert.deepEqual(cue(films[0],0,lengthMs(films[0])/2000,6000),{ delay:0, offset:3, rate:.5 });
});

test('art and narration come back as exact bytes in Node as in the Worker', async t => {
  const { illustrate, speak } = await import('../media.js');
  t.mock.method(globalThis,'fetch',async (url,options) => url.endsWith('/speech')
    ? new Response(JSON.parse(options.body).input)
    : Response.json({ data:[{ b64_json:Buffer.from([255,216,255,7]).toString('base64') }] }));
  const image = await illustrate(films[0]);
  assert.ok(image instanceof ArrayBuffer);
  assert.deepEqual([...new Uint8Array(image)],[255,216,255,7]);
  const { bytes, lengths } = await speak(films[0]);
  assert.equal(new TextDecoder().decode(bytes),films[0].shots.map(shot => shot[0]).join(''));
  assert.deepEqual(lengths,films[0].shots.map(shot => Buffer.byteLength(shot[0])));
});
