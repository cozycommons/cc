import {test,expect} from '@playwright/test';
import {MOCK_SESSION} from '../../src/workout/constants.js';
test.setTimeout(90000);
test.use({timezoneId:'America/New_York'});
const now=new Date();
const parts=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now).map(part=>[part.type,part.value]));
const snapshotKey = 'workout:00000000-0000-4000-8000-000000000001:currentSession';
const today=`${parts.year}-${parts.month}-${parts.day}`;
const todayLabel=new Intl.DateTimeFormat('en-US',{
 timeZone:'America/New_York',weekday:'long',month:'long',day:'numeric',year:'numeric',
}).format(now);
async function mountApp(page){
 const counts={completed:0,deleted:0};let deleted=false;
 await page.addInitScript(({key,session})=>localStorage.setItem(key,JSON.stringify(session)),{key:snapshotKey,session:MOCK_SESSION});
 await page.route('**/fonts.googleapis.com/**',route=>route.abort());
 await page.route('**/workout/**',async route=>{
  const path=new URL(route.request().url()).pathname;
  const method=route.request().method();
  let body={};
  if(path==='/workout/session/complete'){
   counts.completed++;body={id:'saved-lift',activity_type:'lift',date:today,session_id:MOCK_SESSION.id,duration_minutes:30};
  }else if(path==='/workout/activity/test-run'&&method==='DELETE'){
   deleted=true;counts.deleted++;await route.fulfill({status:204});return;
  }else if(path==='/workout/activity/log'){
   body=deleted?[]:[{id:'test-run',activity_type:'run',date:today,distance:1,duration_minutes:10,distance_unit:'miles'}];
  }else if(path==='/workout/calendar/month'){
   body={days:[{date:today,activities:deleted?[]:['run']}]};
  }else if(path==='/workout/calendar/weekly-summary'){
   body={muscle_groups:[]};
  }else if(path==='/workout/session/active'){
   body=method==='GET'?null:route.request().postDataJSON();
  }else if(path.startsWith('/workout/exercises'))body=[];
  await route.fulfill({json:body});
 });
 await page.goto('/tests/browser/harness.html?app');
 await expect(page.getByRole('button',{name:'Review workout completion'})).toBeVisible({timeout:20000});
 return counts;
}
async function deleteRunAndRestoreFocus(page){
 const calendar=page.getByRole('button',{name:/Calendar$/});
 await calendar.click();
 const todayButton=page.getByRole('button').and(page.locator('[aria-current="date"]'));
 await expect(todayButton).toHaveAccessibleName(`${todayLabel} — Run`);
 await todayButton.click();
 const deleteTrigger=page.getByRole('button',{name:'Delete',exact:true});
 await deleteTrigger.click();
 const confirmation=page.getByRole('alertdialog',{name:'Delete activity?'});
 await expect(confirmation.getByRole('button',{name:'Cancel',exact:true})).toBeFocused();
 await confirmation.getByRole('button',{name:'Cancel',exact:true}).click();
 await expect(deleteTrigger).toBeFocused();
 await deleteTrigger.click();
 const refused=await page.evaluate(()=>window.pilotAgent.act({
  steps:[{ref:'Delete activity',action:'press'}],
 }));
 expect(refused.ok).toBe(false);
 await confirmation.getByRole('button',{name:'Delete activity',exact:true}).click();
 await page.evaluate(()=>{window.dispatchEvent(new Event('focus'));document.dispatchEvent(new Event('visibilitychange'));});
 await expect(calendar).toHaveAttribute('aria-current','page');
 await expect(page.getByText('Rest day — no activity logged.')).toBeVisible();
 await expect(todayButton).toBeFocused();
 await expect(page.getByRole('heading',{name:'Done.',exact:true})).not.toBeVisible();
}
test('deleting a run after completion keeps Calendar selected and never saves the workout again',async({page})=>{
 const counts=await mountApp(page);
 await page.getByRole('button',{name:'Review workout completion'}).click();
 await page.getByRole('button',{name:'Save & finish',exact:true}).click();
 await expect(page.getByRole('heading',{name:'Done.',exact:true})).toBeVisible();
 await expect.poll(()=>counts.completed).toBe(1);
 await deleteRunAndRestoreFocus(page);
 expect(counts.deleted).toBe(1);expect(counts.completed).toBe(1);
 expect(await page.evaluate(key=>localStorage.getItem(key),snapshotKey)).toBeNull();
 await page.reload();
 await expect(page.getByRole('button',{name:'Review workout completion'})).toHaveCount(0);
 await expect.poll(()=>page.evaluate(key=>localStorage.getItem(key),snapshotKey)).toBeNull();
 expect(counts.completed).toBe(1);
});
test('deleting a run during an active workout stays on Calendar and preserves unfinished progress',async({page})=>{
 const counts=await mountApp(page);
 await deleteRunAndRestoreFocus(page);
 expect(counts.deleted).toBe(1);expect(counts.completed).toBe(0);
 const snapshot=await page.evaluate(key=>JSON.parse(localStorage.getItem(key)),snapshotKey);
 expect(snapshot.id).toBe(MOCK_SESSION.id);
 await page.getByRole('button',{name:/Session$/}).click();
 await expect(page.getByRole('button',{name:'Review workout completion'})).toBeVisible();
 expect(counts.completed).toBe(0);
});
