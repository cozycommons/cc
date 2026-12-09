import {test,expect} from '@playwright/test';
const exercises=[{id:'bench',name:'Bench Press',target_sets:3,target_reps:8},{id:'squat',name:'Squat',target_sets:3,target_reps:8}];
test.beforeEach(async({page})=>{
  await page.route('**/fonts.googleapis.com/**',route=>route.abort());
  await page.route('**/workout/**',route=>route.request().method()==='GET'?route.fulfill({json:exercises}):route.abort());
  await page.goto('/tests/browser/harness.html');
});
test('dialog searches, adds once, resets, and returns focus',async({page})=>{
  const trigger=page.getByRole('button',{name:'Add exercise',exact:true});
  await trigger.click();
  const search=page.getByRole('searchbox',{name:'Search exercises'});
  await expect(search).toBeFocused();
  await search.fill('bench');
  await expect(page.getByRole('button',{name:'Add Squat',exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'Add Bench Press',exact:true}).click();
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await expect(trigger).toBeFocused();
  await expect(page.getByLabel('Selected exercises')).toHaveText('bench');
  await trigger.click();
  await expect(search).toHaveValue('');
  await expect(page.getByRole('button',{name:'Add Bench Press',exact:true})).toBeDisabled();
  await expect(page.getByText('Already in this workout')).toBeVisible();
  await page.getByRole('button',{name:'Close',exact:true}).click();
  await expect(trigger).toBeFocused();
});
test('menu disables unavailable movement and dispatches each action',async({page})=>{
  const trigger=page.getByRole('button',{name:'Options for Bench Press'});
  for(const [name,value] of [['Move down','down'],['Add set','add'],['Delete','delete']]){
    await trigger.click();
    await expect(page.getByRole('menuitem',{name:'Move up',exact:true})).toBeDisabled();
    await page.getByRole('menuitem',{name,exact:true}).click();
    await expect(page.getByLabel('Last action')).toHaveText(value);
    await expect(page.getByRole('menu')).not.toBeVisible();
  }
});
test('keyboard Escape closes overlays and restores focus',async({page})=>{
  await page.getByRole('button',{name:'Add exercise',exact:true}).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button',{name:'Add exercise',exact:true})).toBeFocused();
  const trigger=page.getByRole('button',{name:'Options for Bench Press'});
  await trigger.focus(); await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menu')).toBeVisible();
  await page.keyboard.press('Escape'); await expect(trigger).toBeFocused();
});
test('SDK agent can discover and operate the pilot controls',async({page})=>{
  const act=steps=>page.evaluate(steps=>window.pilotAgent.act({steps}),steps);
  expect((await act([{ref:'Add exercise',action:'press'}])).ok).toBe(true);
  await expect(page.getByRole('searchbox',{name:'Search exercises',exact:true})).toBeVisible();
  expect((await act([{ref:'Search exercises',action:'setValue',args:['squat']}])).ok).toBe(true);
  await expect(page.getByRole('searchbox',{name:'Search exercises',exact:true})).toHaveValue('squat');
  expect((await act([{ref:'Add Squat',action:'press'}])).ok).toBe(true);
  await expect(page.getByLabel('Selected exercises')).toHaveText('squat');
});
test('overlays stay inside the viewport in RTL and dismiss on outside press',async({page})=>{
  await page.evaluate(()=>document.documentElement.dir='rtl');
  await page.getByRole('button',{name:'Add exercise',exact:true}).click();
  const dialog=page.getByRole('dialog');
  const box=await dialog.boundingBox();
  const viewport=page.viewportSize();
  expect(box.x).toBeGreaterThanOrEqual(0); expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x+box.width).toBeLessThanOrEqual(viewport.width);
  expect(box.y+box.height).toBeLessThanOrEqual(viewport.height);
  await page.mouse.click(2,2);
  await expect(dialog).not.toBeVisible();
});
test('SDK agent can name and invoke the exercise menu',async({page})=>{
  const entries=await page.evaluate(()=>window.pilotAgent.snapshot().filter(entry=>!entry.offPage&&entry.component!=='more'));
  for(const entry of entries) expect(entry.label,entry.component).toBeTruthy();
  expect(entries.map(entry=>entry.label)).toContain('Options for Bench Press');
  const result=await page.evaluate(()=>window.pilotAgent.act({steps:[{ref:'Options for Bench Press',action:'press',args:['Add set']}]}));
  expect(result.ok,result.error?.message).toBe(true);
  await expect(page.getByLabel('Last action')).toHaveText('add');
});
