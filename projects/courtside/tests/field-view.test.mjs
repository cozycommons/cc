import test from 'node:test'
import assert from 'node:assert/strict'
import {owned,change,leaderChips,feedRows,opponentView,watchChips,watchTakes,watchCommand,nbaMoveRow} from '../frontend/field-view.js'
import {shownTradeRows,shownPackages,SHOWN_TRADES} from '../frontend/trades-view.js'

test('field rows read like ESPN: ownership, change and only chips that change a decision',()=>{
 assert.equal(owned({owned:8.25}),'8.3%');assert.equal(owned({owned:24}),'24%');assert.equal(change({change:2.5}),'+2.5 today')
 assert.deepEqual(leaderChips({status:'WAIVERS',claim:true}).map(c=>c.label),['Worth a claim'])
 assert.deepEqual(leaderChips({status:'WAIVERS',dropped_by_us:true,fragile:.7,flags:['tiny_sample']}).map(c=>c.label),['Waivers','We dropped him','Fraud watch: fragile · unproven'])
 assert.deepEqual(leaderChips({status:'FREEAGENT',fragile:.3}),[])
})

test('the feed shows what each player scored since the move, and an opponent keeps only his streaks',()=>{
 const [row]=feedRows([{at:'2026-11-21T04:15:00Z',team_id:2,manager:'Kit',team:'Hoop Dreamers',moves:[{kind:'DROP',id:1,name:'Oubre',points:0,games:0},{kind:'ADD',id:2,name:'Burries',points:49,games:1}]}])
 assert.equal(row.who,'Hoop Dreamers')
 assert.deepEqual(row.moves.map(m=>[m.dir,m.since]),[['out','no game yet'],['in','49 FP in 1']])
 const v=opponentView({style:'streamer',adds_per_week:4.9,roster:[{name:'A',last5:50,read:'hot'},{name:'B',last5:20,read:null},{name:'C',last5:null,read:null}],moves:[]})
 assert.equal(v.style,'streamer · 4.9 adds a week');assert.deepEqual(v.streaks.map(p=>p.name),['A']);assert.deepEqual(v.top.map(p=>p.name),['A','B'])
})

test('Moves shows only trades that pass our gate and are not long shots, at most three; offers always show',()=>{
 const pass={partner_team_id:1,give:[{id:1}],get:[{id:2}],our_private_gain:5,private_gain_week:5,partner_perceived_gain:2,
  partner_public_gain:3,acceptance_estimate:{label:'plausible'}}
 const loss={...pass,partner_playoff_loss:{pp:14.6,basis:'private'}}
 const long={...pass,acceptance_estimate:{label:'long shot'}}
 const shown=shownTradeRows([{trade:loss,variants:[]},{trade:long,variants:[]},{offer:{id:9},variants:[]},{trade:pass,variants:[{trade:loss}]}])
 assert.deepEqual(shown.map(r=>r.offer?'offer':'trade'),['offer','trade']);assert.deepEqual(shown[1].variants,[])
 assert.equal(SHOWN_TRADES,3)
 const crowded=shownTradeRows([...Array(4).fill({trade:pass}),{offer:{id:10}}])
 assert.equal(crowded.length,4)
 assert.equal(crowded.at(-1).offer.id,10,'pending offers do not use the board limit')
})

test('two-for-one packages merge lanes, drop duplicates and brand stars without a sell reason',()=>{
 const row=(give,get,brand=[])=>({give:give.map(id=>({id})),get:get.map(id=>({id})),brand,teams:[]})
 const rows=shownPackages({rows:[row([1,2],[3,4])],held_rows:[row([1,2],[3,4]),row([5],[6],[{name:'Giannis',sell_reasons:[]}])],
  form_rows:[row([7],[8],[{name:'Star',sell_reasons:['injury panic']}]),row([9],[10]),row([11],[12])],long_shots:[row([13],[14])]})
 assert.deepEqual(rows.map(r=>r.give[0].id),[1,7,9])
})

test('the autopilot log merges a streak of identical decisions into one row with its count',async()=>{
 const {runGroups}=await import('../frontend/autopilot-view.js')
 const hold=t=>({status:'hold',recorded_at:t}),skip=t=>({status:'skip',recorded_at:t,step:{add:{id:1},drop:{id:2}},blocked_by:{name:'stream_starts'}})
 const rows=runGroups([hold('a'),hold('b'),skip('c'),skip('d'),skip('e'),hold('f')])
 assert.deepEqual(rows.map(r=>[r.status,r.repeats,r.recorded_at]),[['hold',1,'f'],['skip',3,'e'],['hold',2,'b']])
})

test('a partner Courtside loss removes the board idea before grouping and stays visible on an incoming offer',async()=>{
 const {tradeMoveRows,partnerPointsLoss}=await import('../frontend/trades-view.js')
 const winner={partner_team_id:1,give:[{id:1}],get:[{id:2}],our_private_gain:4,partner_public_gain:.1,partner_perceived_gain:2,partner_private_gain:0}
 const loser={...winner,give:[{id:3}],our_private_gain:9,partner_private_gain:-14.6}
 const withoutOffer=shownTradeRows(tradeMoveRows({edge_trades:[loser,winner]}).rows)
 assert.deepEqual(withoutOffer.map(r=>r.trade),[winner])
 const offer={...loser,id:'offer',private_gain:9}
 const rows=shownTradeRows(tradeMoveRows({edge_trades:[loser,winner],incoming_offers:[offer]}).rows)
 assert.equal(rows.length,2)
 assert.equal(partnerPointsLoss(rows.find(r=>r.offer).trade),'Partner -14.6 Courtside pts/wk')
})

test('final review: packages and drivers pass both sides of the gate',async()=>{
 const {shownPackages,tradeDrivers}=await import('../frontend/trades-view.js')
 const row=(id,ours,theirs)=>({give:[{id}],get:[{id:id+100}],brand:[],teams:[{through_march_gain:ours},{four_week:{private:{gain:theirs}}}]})
 assert.deepEqual(shownPackages({rows:[row(1,-530.5,5),row(2,12,4),row(3,8,-2)]}).map(r=>r.give[0].id),[2])
 const doncic={partner_team_id:1,give:[{id:1}],get:[{id:77}],our_private_gain:30,partner_public_gain:2,partner_perceived_gain:2,partner_private_gain:-9,
  private_rationale:[{id:77,name:'Luka Doncic',direction:'get',gap_ppg:5}]}
 assert.deepEqual(tradeDrivers({edge_trades:[doncic]}),[])
})

test('free agent watch names the event: a rival drop that skips waivers, a surge, an unsigned player',()=>{
 const kpj={name:'Kevin Porter Jr.',change:5.85,surge:true,unsigned:false,value_source:'autopilot',
  drop:{team:'Team 7',held_hours:18.8},takes:[{creator:'League Winner Sports',stance:'add'},{creator:'Locked On',stance:'drop'}]}
 assert.deepEqual(watchChips(kpj).map(c=>c.label),['Dropped by Team 7','Ownership +5.8 today'])
 assert.match(watchChips(kpj)[0].title,/skips waivers/)
 assert.deepEqual(watchChips({surge:true,change:2.03,unsigned:true,value_source:'espn'}).map(c=>c.label),
  ['Ownership +2.0 today','No NBA team listed','ESPN price'])
 assert.equal(watchTakes(kpj),'League Winner Sports: add · Locked On: drop')
 assert.equal(watchCommand(kpj),'courtside whatif --add "Kevin Porter Jr."')
})

test('nba moves: the KPJ signing reads as a free agent here with a whatif command', () => {
  const r = nbaMoveRow({move_id: 'news:1', name: 'Kevin Porter Jr.', kind: 'signed', from_team: null, to_team: 0,
    here: 'free_agent', owned: 31.7, headline: 'Porter is signing a two-year contract with the Magic',
    published: '2026-11-25T18:37:59+00:00', matters: true})
  assert.equal(r.teams, 'no team yet')
  assert.deepEqual(r.chips.map(c => c.label), ['Signed', 'Free agent here'])
  assert.equal(r.owned, '32% owned on ESPN')
  assert.equal(r.command, 'courtside whatif --add "Kevin Porter Jr."')
  const rival = nbaMoveRow({move_id: 'team:2', name: 'X', kind: 'traded', from_team: 5, to_team: 1, here: 'rival',
    fantasy_team: 'Team 7', owned: 60})
  assert.equal(rival.teams, 'CLE → ATL')
  assert.equal(rival.chips[1].label, 'On Team 7')
  assert.equal(rival.command, null)
})
