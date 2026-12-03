import test from 'node:test'
import assert from 'node:assert/strict'
import {espnAddUrl,swapCommand,stepStatus,stepLock} from '../frontend/step-action.js'

const espn={league_id:100001,season:2027,team_id:3}
const edey={id:4600663,name:'Zach Edey',status:'FREEAGENT'},draymond={id:6589,name:'Draymond Green'}
const step={effective_date:'2026-11-06',submit_before:'2026-11-07T00:00:00+00:00',add:edey,drop:draymond}
const radar={date:'2026-11-06',our_team:3,espn,roster_deadline:{date:'2026-11-06',deadline:'2026-11-07T00:00:00+00:00'},
 roster_review:[{id:6589}],available:[edey],events:[]}
const before=Date.parse('2026-11-06T20:00:00Z'),after=Date.parse('2026-11-07T00:05:00Z')

test('ESPN link opens rosterfix with the add incoming and the drop preselected',()=>{
 assert.equal(espnAddUrl(espn,step),'https://fantasy.espn.com/basketball/rosterfix?leagueId=100001&seasonId=2027&teamId=3&players=4600663&type=add&outgoingPlayers=6589')
 assert.match(espnAddUrl(espn,{...step,add:{...edey,status:'WAIVERS'}}),/&type=claim&/)
 assert.equal(espnAddUrl({...espn,team_id:null},step),null)
 assert.equal(espnAddUrl(undefined,step),null)
})

test('the copied command is a name preview, shell-quoted like shlex',()=>{
 assert.equal(swapCommand(step),"courtside swap --add 'Zach Edey' --drop 'Draymond Green'")
 assert.equal(swapCommand({add:{name:"De'Andre Hunter"},drop:{name:'Nurkic'}}),"courtside swap --add 'De'\"'\"'Andre Hunter' --drop Nurkic")
 assert.doesNotMatch(swapCommand(step),/--apply/)
 assert.equal(swapCommand(null),null)
 assert.equal(swapCommand({add:{name:'Naji Marshall',status:'WAIVERS'},drop:{name:'Quentin Grimes'}},{nextDay:true}),"courtside waiver --add 'Naji Marshall' --drop 'Quentin Grimes'")
})

test('status: not done, done once on our roster, gone once another team adds him, lock passed',()=>{
 assert.equal(stepStatus(step,radar,{now:before}).key,'open')
 assert.equal(stepLock(step,radar),Date.parse('2026-11-07T00:00:00Z'))
 assert.equal(stepStatus(step,{...radar,roster_review:[{id:4600663}]},{now:after}).key,'done')
 const taken={...radar,available:[],events:[{date:before,actions:[{kind:'ADD',team_id:7,player_id:4600663}]}]}
 assert.equal(stepStatus(step,taken,{now:before,since:before-1}).key,'gone')
 assert.equal(stepStatus(step,taken,{now:before,since:before+1}).key,'open')  // an older add, since dropped
 assert.equal(stepStatus(step,{...taken,available:[edey]},{now:before}).key,'open')  // back in the pool
 assert.equal(stepStatus(step,radar,{now:after}).key,'locked')
 assert.equal(stepStatus(step,{...radar,date:'2026-11-07',roster_deadline:{}},{now:before}).key,'locked')
})
test('after the lock the command previews next-day mode and our own add reads Done',()=>{
 const step={effective_date:'2026-11-07',add:{id:7,name:'Zach Edey'},drop:{id:8,name:'Draymond Green'}}
 assert.equal(swapCommand(step,{nextDay:true}),"courtside swap --add 'Zach Edey' --drop 'Draymond Green' --next-day")
 assert.doesNotMatch(swapCommand(step,{nextDay:true}),/--apply/)
 const radar={date:'2026-11-06',our_team:3,roster_review:[],available:[],events:[{date:100,actions:[{player_id:7,kind:'ADD',team_id:3}]}]}
 assert.equal(stepStatus(step,radar,{now:200,since:50}).key,'done')
 assert.equal(stepStatus(step,{...radar,events:[{date:100,actions:[{player_id:7,kind:'ADD',team_id:5}]}]},{now:200,since:50}).key,'gone')
})
