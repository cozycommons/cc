import test from 'node:test'
import assert from 'node:assert/strict'
import {platform,safeUrl,takeLines,feedSummary} from '../frontend/pundit-feed-view.js'

test('pundit feed links only to TikTok or YouTube and lists our players first',()=>{
 assert.equal(platform('https://www.tiktok.com/@hoop.snacks/video/1'),'TikTok');assert.equal(platform('https://youtu.be/x'),'YouTube');assert.equal(platform('https://m.youtube.com/watch?v=x'),'YouTube');assert.equal(platform('https://tiktok.com.example.net/v'),'Link')
 assert.equal(safeUrl('javascript:alert(1)'),null);assert.equal(safeUrl('https://www.youtube.com/watch?v=a'),'https://www.youtube.com/watch?v=a')
 const lines=takeLines([{player:'A',stance:'stream',where:null,reason:'x'},{player:'Tre Jones',stance:'add',where:'ours',reason:'Paraphrase withheld: too close'}])
 assert.deepEqual(lines.map(l=>[l.player,l.where,l.reason]),[['Tre Jones','ours',null],['A',null,'x']])
 assert.deepEqual(feedSummary({items:[{detected_at:'2026-11-22T01:00Z',takes:[1,2]},{detected_at:'2026-11-22T03:00Z',takes:[]}],other:4}),
  {count:2,other:4,last:'2026-11-22T03:00Z',takes:2})
})

test('pundit read counts each creator once per player, newest take wins, and sections by where',async()=>{
 const {punditRead,verdict}=await import('../frontend/pundit-feed-view.js')
 const take=(player,stance,where=null)=>({player_id:player.length,player,stance,where,reason:'r'})
 const read=punditRead({items:[
  {creator:'A',published_at:'2026-11-22T10:00Z',url:'https://youtu.be/a',takes:[take('Max Strus','sell','ours'),take('Queta','stream','available')]},
  {creator:'A',published_at:'2026-11-21T10:00Z',url:'https://youtu.be/b',takes:[take('Max Strus','add','ours')]},
  {creator:'B',published_at:'2026-11-21T09:00Z',url:'javascript:x',takes:[take('Max Strus','hold','ours'),take('Queta','add','available'),take('Giddey','sell')]}]})
 assert.equal(read.creators,2);assert.equal(read.videos,3)
 assert.deepEqual(read.sections.map(s=>[s.key,s.players.map(p=>[p.name,p.creators,p.verdict])]),
  [['ours',[['Max Strus',2,'Sell']]],['available',[['Queta',2,'Add']]],['elsewhere',[['Giddey',1,'Sell']]]])
 const strus=read.sections[0].players[0]
 assert.deepEqual([strus.up,strus.keep,strus.down],[0,1,1]);assert.equal(strus.calls.find(c=>c.creator==='B').url,null)
 assert.equal(verdict({up:1,keep:0,down:1,calls:[]}),'Split')
 assert.equal(verdict({up:1,keep:0,down:0,calls:[{stance:'stream'}]}),'Stream')
 assert.equal(verdict({up:1,keep:2,down:0,calls:[{stance:'add'}]}),'Hold')
})

test('pundit-minutes chip: learned shift and whose minutes a borrowed role runs on',async()=>{
 const {punditRead,minutesNote}=await import('../frontend/pundit-feed-view.js')
 assert.equal(minutesNote(null),null)
 assert.equal(minutesNote({shift:0,borrowed:[{teammate:'Stephen Curry',return_date:'2026-12-12'}],
  position_context:'C minutes open: Kristaps Porzingis back 01-02'}),
  'C minutes open: Kristaps Porzingis back 01-02 · cites Curry 12-12')
 assert.equal(minutesNote({shift:2.4,borrowed:[{teammate:'Tyrese Haliburton',return_date:'2026-12-13',back:false}]}),'min +2.4 · cites Haliburton 12-13')
 assert.equal(minutesNote({shift:0,borrowed:[{teammate:'Pascal Siakam',back:true}]}),'Siakam back')
 const read=punditRead({items:[{creator:'A',published_at:'2026-11-22T10:00Z',takes:[{player_id:7,player:'Oubre',stance:'add'}]}],
  minutes:{'7':{shift:2.4,borrowed:[],line:'pundits +2.4 min'}}})
 assert.equal(read.sections[0].players[0].minutes.shift,2.4)
})

test('learning loop rows: gate progress is the least-filled requirement, owner off wins the label',async()=>{
 const {loopRows}=await import('../frontend/pundit-feed-view.js')
 const [a,b,c]=loopRows({signals:[
  {name:'pundit-minutes',label:'Pundit minutes',state:'shadow',unit:'min',evidence:{rule:'gate',rows:75,players:10,days:10,need:{rows:150,players:40,days:10},gain:{mean:.1,low:-.1,high:.3}}},
  {name:'news-limit',label:'News minutes limits',state:'promoted',unit:'min',evidence:{rule:'tripwire',rows:4,mean:.5,need:{rows:15}}},
  {name:'news-returns',label:'News return dates',state:'promoted',off:true,unit:'days',evidence:{rule:'tripwire',rows:0,mean:null,need:{rows:12}}}]})
 assert.equal(a.state,'Testing');assert.equal(a.progress,.25);assert.deepEqual(a.parts.map(p=>p.have),[75,10,10])
 assert.equal(b.state,'In the model');assert.equal(b.progress,null);assert.deepEqual(b.tripwire,{rows:4,need:15,mean:.5})
 assert.equal(c.state,'Owner off');assert.equal(c.tone,'keep')
})
