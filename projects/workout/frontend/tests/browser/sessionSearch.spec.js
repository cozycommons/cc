import {test,expect} from '@playwright/test';
test.setTimeout(90000);
const library=[
 {id:'pullup',name:'Pull-Up',equipment:'Bodyweight',primary:['Back'],target_sets:3,target_reps:8},
 {id:'bench_db',name:'Dumbbell Bench Press',equipment:'Dumbbells',primary:['Chest'],target_sets:3,target_reps:8},
 {id:'pushdown',name:'Tricep Pushdown',equipment:'Cable',primary:['Triceps'],target_sets:3,target_reps:8},
 ...Array.from({length:27},(_,i)=>({id:`other-${i}`,name:`Other exercise ${i}`,equipment:'Machine',target_sets:3,target_reps:8})),
];
test.beforeEach(async({page})=>{
 await page.route('**/workout/**',r=>r.fulfill({json:r.request().method()==='GET'?library:{}}));
 await page.route('**/fonts.googleapis.com/**',r=>r.abort());
 await page.goto('/tests/browser/harness.html?activeSession');
});
test('real active session searches across words, punctuation, and equipment while timers update',async({page})=>{
 await page.getByRole('button',{name:'Add exercise',exact:true}).click();
 const search=page.getByRole('searchbox',{name:'Search exercises',exact:true});
 for(const [query,name] of [['pull up','Pull-Up'],['pullups','Pull-Up'],['bench dumbbell','Dumbbell Bench Press'],['tricep cable','Tricep Pushdown']]){
  await search.fill('');await search.pressSequentially(query);
  await expect(search).toHaveValue(query);
  await expect(page.getByRole('button',{name:`Add ${name}`,exact:true})).toBeVisible();
  await expect(page.getByRole('status',{name:'Exercise search results'})).toHaveText('1 exercise found');
 }
 await page.getByRole('button',{name:'Clear exercise search',exact:true}).click();
 await expect(search).toHaveValue(''); await expect(search).toBeFocused();
 await expect(page.getByRole('status',{name:'Exercise search results'})).toHaveText('30 exercises found');
 await search.pressSequentially('pull up');
 await page.getByRole('button',{name:'Add Pull-Up',exact:true}).click();
 await expect(page.getByRole('dialog')).not.toBeVisible();
 await page.getByRole('button',{name:'Add exercise',exact:true}).click();
 await search.fill('pull up');
 await expect(page.getByRole('button',{name:'Add Pull-Up',exact:true})).toBeDisabled();
 await expect(page.getByText('Already in this workout')).toBeVisible();
 await search.fill('does not exist');
 await expect(page.getByText('No matching exercises.')).toBeVisible();
 await page.getByRole('button',{name:'Clear exercise search',exact:true}).click();
 await expect(page.getByRole('status',{name:'Exercise search results'})).toHaveText('30 exercises found');
});
test('typing before the library arrives preserves the query and SDK changes update results',async({page})=>{
 let release;
 await page.route('**/workout/exercises/selectable',route=>new Promise(resolve=>{
  release=async()=>{await route.fulfill({json:library});resolve();};
 }));
 await page.getByRole('button',{name:'Add exercise',exact:true}).click();
 const search=page.getByRole('searchbox',{name:'Search exercises',exact:true});
 await search.pressSequentially('pull up');
 await expect.poll(()=>typeof release).toBe('function');
 await release();
 await expect(search).toHaveValue('pull up');
 await expect(page.getByRole('button',{name:'Add Pull-Up',exact:true})).toBeVisible();
 const result=await page.evaluate(()=>window.pilotAgent.act({steps:[{ref:'Search exercises',action:'setValue',args:['']}]}));
 expect(result.ok,result.error?.message).toBe(true);
 await expect(search).toHaveValue('');
 await expect(page.getByRole('status',{name:'Exercise search results'})).toHaveText('30 exercises found');
});

test('results remain clickable when the active workout has a short viewport', async ({page}) => {
  const width = page.viewportSize().width;
  await page.setViewportSize({width, height: 190});
  await page.getByRole('button', {name:'Add exercise', exact:true}).click();
  await page.getByRole('searchbox', {name:'Search exercises'}).fill('pull up');
  await page.getByRole('button', {name:'Add Pull-Up', exact:true}).click({timeout:3000});
  await expect(page.getByRole('dialog')).toBeHidden();
});
