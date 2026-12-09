import test from 'node:test'
import assert from 'node:assert/strict'
import {tradeGains,tradeGate,tradeRows} from '../frontend/trades-view.js'
const row=(partner,target,gain)=>({partner_team_id:partner,give:[{id:1}],get:[{id:target}],our_private_gain:gain,partner_public_gain:2,partner_perceived_gain:3})
test('missing gains and obsolete streamer assumptions block instead of inventing a hold',()=>{
 assert.deepEqual(tradeGains({}),{ours:null,theirs:null})
 assert.equal(tradeGate({}).label,'Blocked')
 assert.equal(tradeGate({...row(2,3,5),stream_slot:{}}).label,'Blocked')
 assert.equal(tradeGate({...row(2,3,5),stream_slot:{model:'bounded-stream-v1'}}).label,'Pass')
 assert.equal(tradeGate(row(2,3,-5)).label,'Fail')
})
test('trade board caps partners and targets after ranking and removes duplicate packages',()=>{
 const rows=tradeRows({send_out_trades:[row(2,9,10),row(2,9,9),row(2,8,8),row(2,7,7),row(2,6,6),row(3,9,5),row(4,9,4)]})
 assert.deepEqual(rows.map(r=>r.our_private_gain),[10,8,7,5])
})

 test('the board ranks by our private gain and ESPN-only rows cannot enter it',()=>{
 const first=row(2,3,2),second=row(3,4,50);
 assert.deepEqual(tradeRows({edge_trades:[first,second],trades:[row(4,5,100)]}),[second,first]);
 assert.equal(tradeGate({...first,confirmation_status:'private_odds_did_not_rise'}).label,'Odds ↓');
 });

test('checked edge wins dedupe and reserves board slots against unchecked send-outs',()=>{
 const checked={...row(8,80,5),confirmation_status:'private_odds_did_not_rise',private_odds:{our_before:50,our_after:49}};
 const sends=Array.from({length:6},(_,i)=>row(i+1,i+10,20-i));
 const board=tradeRows({edge_trades:[checked],send_out_trades:[...sends,{...checked,confirmation_status:'not_run',private_odds:null}]});
 assert.equal(board.at(-1),checked,'a reserved checked edge still shows, in private-gain order');assert.equal(board.length,6);assert.equal(board.filter(r=>r.get[0].id===80).length,1);
 assert.equal(tradeGate(board.at(-1)).label,'Odds ↓');
});
test('all saved odds checks remain visible even when private confirmation passed',()=>{
 for(const lens of ['private','public'])for(const side of ['our','partner']){
 const trade={...row(2,3,10),confirmation_status:'private_odds_rise',[`${lens}_odds`]:{[`${side}_before`]:50,[`${side}_after`]:49}};
 assert.equal(tradeGate(trade).label,'Odds ↓');
 }
});

test('the fourth checked edge cannot be replaced by an unchecked duplicate',()=>{
 const edges=Array.from({length:4},(_,i)=>({...row(i+1,i+50,10-i),confirmation_status:'private_odds_did_not_rise',private_odds:{our_before:50,our_after:49}}));
 const duplicate={...edges[3],confirmation_status:'not_run',private_odds:null};
 const board=tradeRows({edge_trades:edges,send_out_trades:[duplicate]});
 assert.equal(board.length,4);assert.equal(board[3],edges[3]);assert.equal(tradeGate(board[3]).label,'Odds ↓');
});
test('our own players read by surname; suffixes and one-word names survive',async()=>{
 const {surname,surnames}=await import('../frontend/analytics-format.js')
 assert.equal(surname('Shai Gilgeous-Alexander'),'Gilgeous-Alexander');assert.equal(surname('Jaren Jackson Jr.'),'Jackson Jr.');assert.equal(surname('Nene'),'Nene')
 assert.equal(surnames([{name:"De'Anthony Melton"},{name:'Jalen Johnson'}]),'Melton + Johnson')
 assert.equal(surnames([{name:'Keegan Murray'}],['Dejounte Murray','Keegan Murray']),'K. Murray','a surname we roster twice keeps the initial')
})
test('value balance draws give and get on one scale with the row bars as ticks on the give side',async()=>{
 const {valueBalance,acceptDots,gainBalance}=await import('../frontend/trades-view.js')
 const trade={give:[{id:1,name:'Draymond Green'},{id:2,name:'Jalen Johnson'},{id:5,name:'Throw In'}],get:[{id:3,name:'Victor Wembanyama'}],our_private_gain:40,partner_public_gain:-10,
  acceptance_estimate:{label:'long shot',partner_gets:25,partner_gives:50,ratio:.5,plausible_bar:.95,likely_bar:1.1,fills_need:['G'],
   pieces:[{id:1,side:'give',value:5},{id:2,side:'give',value:20},{id:5,side:'give',value:0},{id:3,side:'get',value:50}]}}
 const b=valueBalance(trade)
 // scale = max(25, 50*1.1) = 55
 assert.deepEqual(b.give.segments.map(p=>[p.name,+p.pct.toFixed(2)]),[['Jalen Johnson',36.36],['Draymond Green',9.09]])
 assert.deepEqual(b.give.free.map(p=>p.name),['Throw In']);assert.deepEqual(b.give.beside.map(p=>p.name),['Draymond Green','Throw In'])
 assert.equal(+b.get.segments[0].pct.toFixed(2),90.91)
 assert.deepEqual(b.ticks.map(t=>[t.kind,t.bar,+t.pct.toFixed(2)]),[['plausible',.95,86.36],['likely',1.1,100]])
 assert.deepEqual(b.dots,['empty','empty','empty']);assert.deepEqual(b.fills,['G'])
 assert.deepEqual(acceptDots('likely'),['full','full','full']);assert.deepEqual(acceptDots('plausible'),['half','half','half'])
 // A lopsided overpay fills the scale with the give bar; ticks sit short of it.
 const over=valueBalance({...trade,acceptance_estimate:{...trade.acceptance_estimate,label:'likely',partner_gets:100,pieces:[{id:2,side:'give',value:100},{id:3,side:'get',value:50}]}})
 assert.equal(over.give.segments[0].pct,100);assert.equal(+over.ticks[1].pct.toFixed(6),55)
 assert.equal(valueBalance({...trade,acceptance_estimate:{label:'unknown'}}),null);assert.equal(valueBalance({give:[],get:[]}),null)
 assert.deepEqual(gainBalance(trade),{ours:40,theirs:-10,oursPct:100,theirsPct:25})
})

