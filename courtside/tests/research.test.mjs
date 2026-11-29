import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'

const journal=JSON.parse(readFileSync(new URL('../research/opening-week-2026-10-23.json',import.meta.url)))

test('research snapshot keeps the acquisition-time counterfactual separate from past scores',()=>{
  const {audit:a,decision:d}=journal, w=a.same_window
  assert.equal(w.actual_ours-w.simons_contribution+w.demin_contribution,374)
  assert.ok(374<w.opponent)
  assert.deepEqual(a.games.filter(g=>g.counted_for_us).map(g=>g.fpts),[-2])
  assert.ok(a.games.filter(g=>!g.counted_for_us).every(g=>new Date(g.date)<new Date(a.pickup_at)))
  assert.equal(d.add.name,'Egor Demin'); assert.equal(d.drop.name,'Anfernee Simons')
  assert.equal(d.cap-d.used,4)
  assert.equal(journal.kind,'dated_research_snapshot')
})

test('every opinion has a resolvable source and distinguishes extraction from predictive certainty',()=>{
  const ids=new Set(journal.sources.map(s=>s.id))
  assert.equal(ids.size,journal.sources.length)
  for(const source of journal.sources){
    assert.equal(new URL(source.url).protocol,'https:')
    assert.ok(source.scope)
    assert.ok(source.published_at||source.published_on||source.observed_at)
  }
  for(const player of journal.players){
    assert.ok(player.name.includes(' ')); assert.ok(player.finding&&player.watch)
    for(const evidence of player.evidence){assert.ok(ids.has(evidence.source));assert.ok(evidence.basis&&evidence.take)}
  }
  for(const lead of journal.other_leads)assert.ok(ids.has(lead.source))
  assert.match(journal.coverage.confidence,/no calibrated confidence/)
  assert.match(journal.sources.find(s=>s.id==='sportsethos').scope,/Not a reaction to Thursday/)
})

test('weekend thesis is projected quality rather than fabricated extra games',()=>{
  const [simons,demin]=journal.scenarios.options
  assert.equal(simons.weekend_starts,demin.weekend_starts)
  assert.equal(Number((demin.weekend_points-simons.weekend_points).toFixed(1)),13.3)
  assert.match(journal.scenarios.assumptions,/No probabilities/)
})

test('Small Guy framework preserves ten paraphrased heuristics with dated sources',()=>{
  const snapshot=JSON.parse(readFileSync(new URL('../research/small-guy-2026-10-28.json',import.meta.url)))
  assert.equal(snapshot.kind,'dated_research_snapshot')
  assert.equal(snapshot.creator.handle,'@small_guy_32')
  assert.equal(snapshot.method.length,10)
  const ids=new Set(snapshot.sources.map(s=>s.id))
  for(const method of snapshot.method){
    assert.ok(method.finding)
    assert.ok(method.sources.length)
    assert.ok(method.sources.every(id=>ids.has(id)))
  }
  for(const source of snapshot.sources){
    assert.equal(new URL(source.url).hostname,'www.tiktok.com')
    assert.ok(source.published_at||source.published_on)
  }
  assert.ok(snapshot.recorded_on>snapshot.observed_on)
})

test('role-security snapshot keeps preseason publication and observation separate',()=>{
 const snapshot=JSON.parse(readFileSync(new URL('../research/small-guy-role-security-2026-10-29.json',import.meta.url)))
 const source=snapshot.sources[0]
 assert.equal(snapshot.kind,'dated_research_snapshot')
 assert.equal(snapshot.observed_on,'2026-10-29')
 assert.equal(source.published_at,'2026-10-15T01:13:04Z')
 assert.equal(source.published_pacific_date,'2026-10-14')
 assert.equal(source.video_id,'7696696394249260318')
 assert.equal(source.duration_seconds,159)
 assert.equal(source.timestamp,null)
 assert.match(source.scope,/not a current endorsement/)
 assert.match(snapshot.method[0].finding,/nine-category.*points/)
 assert.match(snapshot.coverage.application,/do not enter values or rankings/)
})
