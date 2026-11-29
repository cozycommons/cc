import test from 'node:test'
import assert from 'node:assert/strict'
import {settingsRows} from '../frontend/league-settings.js'
// Clocks read in the viewer's zone; pin one off Pacific so the PT hints show on any machine.
process.env.TZ='America/New_York'
test('owner league settings use captured values and derived calendar, never hardcoded dates',()=>{
 const rows=Object.fromEntries(settingsRows({tradeSettings:{tradeDeadlineDate:Date.parse('2027-02-19T17:00:00Z'),revisionHours:24,vetoVotesRequired:5},acquisitionSettings:{acquisitionType:'WAIVERS_TRADITIONAL',waiverHours:24,waiverProcessDays:['SUNDAY']},scheduleSettings:{matchupPeriodCount:19,playoffTeamCount:4,playoffMatchupPeriodLength:2,playoffSeedingRule:'H2H_RECORD'},calendar:{regular_end:'2027-02-28',playoff_rounds:[{start:'2027-03-01',end:'2027-03-14'}]}}))
 assert.equal(rows['Trade deadline'],'Fri, Feb 19, 2027, 12:00 PM (9:00 AM PT)')
 assert.equal(rows['Trade review'],'24 h');assert.equal(rows['Veto votes'],'5')
 assert.match(rows['Regular season'],/19 matchups · ends 2027-02-28/)
 assert.match(rows['Playoff windows'],/2027-03-01 – 2027-03-14/)
 assert.match(rows.Waivers,/Traditional waivers · 24 h · processed Sunday/)
 assert.equal(Object.fromEntries(settingsRows())['Trade deadline'],'unverified')
})
