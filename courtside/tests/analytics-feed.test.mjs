import test from 'node:test'
import assert from 'node:assert/strict'
import {createAnalyticsFeed,analyticsFeed} from '../frontend/analytics-feed.js'
const settle=()=>new Promise(resolve=>setImmediate(resolve))
function fixture(fetch) {
 const window=new EventTarget(),document=new EventTarget();document.visibilityState='visible'
 let tick,period,cleared=0
 return {window,document,get tick(){return tick},get period(){return period},get cleared(){return cleared},fetch,setInterval(fn,ms){tick=fn;period=ms;return 1},clearInterval(){cleared++}}
}
test('shared feed paces polls, avoids overlap and keeps last good snapshot on failure',async()=>{
 let complete,calls=0,fail=false
 const env=fixture(async(url,options)=>{calls++;assert.equal(options.cache,'no-cache');if(fail)throw Error();return new Promise(resolve=>{complete=()=>resolve({ok:true,json:async()=>({as_of:'2026-10-30T03:20:00Z'})})})})
 const feed=createAnalyticsFeed('/api/radar',env),off=feed.subscribe(()=>{}),off2=feed.subscribe(()=>{})
 assert.equal(env.period,60000);assert.equal(calls,1);assert.equal(feed.getSnapshot().refreshing,true)
 env.tick();env.window.dispatchEvent(new Event('focus'));await feed.refresh();assert.equal(calls,1)
 complete();await settle();assert.equal(feed.getSnapshot().refreshing,false)
 const previous=feed.getSnapshot().data;fail=true;await feed.refresh()
 assert.equal(feed.getSnapshot().data,previous);assert.match(feed.getSnapshot().error,/Refresh failed/)
 off();assert.equal(env.cleared,0);off2();assert.equal(env.cleared,1)
})
test('focus/visibility refresh, last-subscriber abort and query isolation',async()=>{
 let calls=0,signal
 const env=fixture(async(url,options)=>{calls++;signal=options.signal;return {ok:true,json:async()=>({calls})}})
 const feed=createAnalyticsFeed('/api/simulation',env),off=feed.subscribe(()=>{})
 await settle();env.document.visibilityState='hidden';env.document.dispatchEvent(new Event('visibilitychange'));await settle();assert.equal(calls,1)
 env.document.visibilityState='visible';env.document.dispatchEvent(new Event('visibilitychange'));await settle();assert.equal(calls,2)
 env.window.dispatchEvent(new Event('focus'));await settle();assert.equal(calls,3)
 off();env.window.dispatchEvent(new Event('focus'));await settle();assert.equal(calls,3)
 let pendingSignal
 const pending=createAnalyticsFeed('/api/trade-workbench?a=1',fixture((url,options)=>{pendingSignal=options.signal;return new Promise(()=>{})}))
 const stop=pending.subscribe(()=>{});stop();assert.equal(pendingSignal.aborted,true)
 assert.notEqual(analyticsFeed('/api/trade-workbench?a=1'),analyticsFeed('/api/trade-workbench?a=2'))
 assert.equal(analyticsFeed('/api/radar'),analyticsFeed('/api/radar'))
})

test('a publication during a fetch reloads once afterward while the feed is observed',async()=>{
 const answers=[]
 const feed=createAnalyticsFeed('/api/field',fixture(()=>new Promise(resolve=>answers.push(resolve))))
 await feed.refreshObserved()
 assert.equal(answers.length,0)
 const stop=feed.subscribe(()=>{})
 feed.refreshObserved();feed.refreshObserved()
 assert.equal(answers.length,1)
 answers[0]({ok:true,json:async()=>({v:'saved'})})
 await settle()
 assert.equal(answers.length,2)
 assert.equal(feed.getSnapshot().data.v,'saved')
 answers[1]({ok:true,json:async()=>({v:'ready'})})
 await settle()
 assert.equal(feed.getSnapshot().data.v,'ready')
 stop()
})

test('browser host functions retain their required global receiver',async()=>{
 const target={addEventListener(){},removeEventListener(){},visibilityState:'visible'}
 let called=false
 const feed=createAnalyticsFeed('/api/browser',{window:target,document:target,
  fetch:async function(){assert.equal(this,globalThis);called=true;return {ok:true,json:async()=>({})}},
  setInterval:function(){assert.equal(this,globalThis);return 1},clearInterval:function(){assert.equal(this,globalThis)}})
 const stop=feed.subscribe(()=>{})
 await new Promise(resolve=>setImmediate(resolve));stop()
 assert.ok(called)
})

test('hidden feeds skip initial, interval, focus and explicit refresh until visible',async()=>{
 for(const hiddenBy of ['hidden','visibilityState']){
  let calls=0
  const env=fixture(async()=>{calls++;return {ok:true,json:async()=>({calls})}})
  if(hiddenBy==='hidden')env.document.hidden=true
  else env.document.visibilityState='hidden'
  const feed=createAnalyticsFeed('/api/hidden',env),off=feed.subscribe(()=>{})
  env.tick();env.window.dispatchEvent(new Event('focus'));await feed.refresh();await settle()
  assert.equal(calls,0);assert.equal(feed.getSnapshot().refreshing,false)
  env.document.hidden=false;env.document.visibilityState='visible'
  env.document.dispatchEvent(new Event('visibilitychange'));await settle()
  assert.equal(calls,1)
  env.tick();await settle();assert.equal(calls,2)
  env.document.hidden=true
  env.tick();env.window.dispatchEvent(new Event('focus'));await settle()
  assert.equal(calls,2)
  off();env.document.hidden=false
  env.document.dispatchEvent(new Event('visibilitychange'));await settle()
  assert.equal(calls,2)
 }
})

test('feeds distinguish pending from completed null or failed responses',async()=>{
 for(const fails of [false,true]){
  let complete
  const feed=createAnalyticsFeed('/api/season-v2',fixture(()=>new Promise(resolve=>{complete=()=>resolve({ok:!fails,json:async()=>null})})))
  assert.equal(feed.getSnapshot().loaded,false)
  const stop=feed.subscribe(()=>{})
  assert.equal(feed.getSnapshot().loaded,false)
  complete();await settle()
  assert.equal(feed.getSnapshot().loaded,true)
  assert.equal(feed.getSnapshot().data,null)
  assert.equal(!!feed.getSnapshot().error,fails)
  stop()
 }
})

test('a reopened feed paints saved data first, then fresh data wins and is saved',async()=>{
 let answer,written=[]
 const env={...fixture(()=>new Promise(resolve=>{answer=()=>resolve({ok:true,json:async()=>({v:'fresh'})})})),
  read:async()=>({v:'saved'}),write:(url,data)=>written.push([url,data])}
 const feed=createAnalyticsFeed('/api/today',env),off=feed.subscribe(()=>{})
 await settle();assert.deepEqual(feed.getSnapshot().data,{v:'saved'})
 answer();await settle();await settle()
 assert.deepEqual(feed.getSnapshot().data,{v:'fresh'});assert.deepEqual(written,[['/api/today',{v:'fresh'}]])
 off()
})

test('a late saved read never replaces fresher data',async()=>{
 let release
 const env={...fixture(async()=>({ok:true,json:async()=>({v:'fresh'})})),
  read:()=>new Promise(resolve=>{release=()=>resolve({v:'saved'})}),write:()=>{}}
 const feed=createAnalyticsFeed('/api/today',env),off=feed.subscribe(()=>{})
 await settle();release();await settle()
 assert.deepEqual(feed.getSnapshot().data,{v:'fresh'})
 off()
})

test('a 304 keeps the data, and a failure inside fresh_until is not an error until the data is due',async()=>{
 let now=Date.parse('2026-11-06T20:00:00Z'),answer=()=>({ok:true,status:200,json:async()=>({as_of:'2026-11-06T19:59:00Z',fresh_until:'2026-11-06T20:10:00Z'})})
 const env={...fixture(async()=>answer()),now:()=>now,read:async()=>null,write:()=>{}}
 const feed=createAnalyticsFeed('/api/radar',env),off=feed.subscribe(()=>{});await settle()
 const first=feed.getSnapshot().data
 answer=()=>({ok:false,status:304,json:async()=>{throw Error('no body')}});await feed.refresh()
 assert.equal(feed.getSnapshot().data,first);assert.equal(feed.getSnapshot().error,null)
 answer=()=>{throw TypeError('Load failed')};await feed.refresh()
 assert.equal(feed.getSnapshot().error,null,'a dropped request inside fresh_until stays quiet')
 now=Date.parse('2026-11-06T20:11:00Z');await feed.refresh()
 assert.match(feed.getSnapshot().error,/Refresh failed/);assert.equal(feed.getSnapshot().data,first)
 off()
})
test('a reviewed route renders no response the API has not stamped as reviewed, saved or fetched',async()=>{
 const {REVIEWED}=await import('../frontend/analytics-feed.js')
 let body={as_of:'2026-11-22T09:00:00Z',add_plan:{plan:{steps:[{add:{id:1}}]}}}
 const env={...fixture(async()=>({ok:true,json:async()=>body})),accept:REVIEWED['/api/radar'],read:async()=>({stale:true}),write:()=>{}}
 const feed=createAnalyticsFeed('/api/radar',env),off=feed.subscribe(()=>{})
 await settle();await settle()
 assert.equal(feed.getSnapshot().data,null);assert.match(feed.getSnapshot().error,/not reviewed/)
 body={...body,move_review:'swap-display-v1'};await feed.refresh()
 assert.equal(feed.getSnapshot().data.move_review,'swap-display-v1');assert.equal(feed.getSnapshot().error,null)
 assert.equal(REVIEWED['/api/plan']({move_review:'swap-display-v1'}),true);assert.equal(REVIEWED['/api/field'],undefined)
 off()
})
test('an unchanged ETag skips the parse and every listener; fresh data revalidates silently',async()=>{
 let parses=0,tag='"a"'
 const env={...fixture(async()=>({ok:true,status:200,headers:{get:k=>k==='ETag'?tag:null},json:async()=>{parses++;return {n:parses,fresh_until:'2026-11-22T23:00:00Z'}}})),now:()=>Date.parse('2026-11-22T22:00:00Z'),read:async()=>null,write:()=>{}}
 const feed=createAnalyticsFeed('/api/radar',env),seen=[]
 feed.subscribe(s=>seen.push(s));await settle();await settle()
 assert.equal(parses,1);const renders=seen.length
 await feed.refresh();await settle()
 assert.equal(parses,1,'same ETag: no parse');assert.equal(seen.length,renders,'fresh and unchanged: no listener call')
 tag='"b"';await feed.refresh();await settle()
 assert.equal(parses,2);assert.equal(feed.getSnapshot().data.n,2);assert.equal(seen.length,renders+1,'changed: one render, no refreshing flicker')
})
