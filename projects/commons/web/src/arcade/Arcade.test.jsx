import React from 'react';
import {render,screen,fireEvent,waitFor,cleanup,act,within} from '@testing-library/react';
import {beforeEach,afterEach,it,expect,vi} from 'vitest';
import {MemoryRouter,useLocation} from 'react-router-dom';
import {decodePhotoCode} from '@cozy/perf/photoCode.mjs';
import Arcade from './Arcade';
import {reporter} from '../perf/perfReports.js';
import {readQr} from '../perf/readQr.js';
const shared=vi.hoisted(()=>({signIn:vi.fn(()=>Promise.resolve()),session:{user:{id:'alice'},access_token:'test-access'},profile:null,settings:{das_ms:200,arr_ms:35,controls:{},sound:true,opponent_level:0,frame_rate:60},
 controls:{game:'sprint',binding:{keys:{left:'KeyJ',right:'KeyL',soft:'KeyK'},pad:{left:14}},actions:[{id:'left',name:'Move left',game_key:'ArrowLeft'},{id:'cw',name:'Rotate right',game_key:'KeyX'}]},bundle:{installed:true,can_install:false}}));
const mockSupabase=vi.hoisted(()=>({
 auth:{getSession:async()=>({data:{session:shared.session}}),
 onAuthStateChange:()=>({data:{subscription:{unsubscribe(){}}}}), signInWithOAuth:vi.fn()}
}));
vi.mock('../contexts/SupabaseContext',()=>({useSupabase:()=>({supabase:mockSupabase})}));
vi.mock('../api',()=>({getUrl:()=> 'http://localhost:8000'}));
vi.mock('../components/commonsIdentity.js',()=>({signInToCommons:shared.signIn,signOutOfCommons:vi.fn(),useCommonsIdentity:()=>
 shared.session&&!shared.session.user.is_anonymous
  ?{status:'signed-in',user:shared.session.user,profile:{user_id:shared.session.user.id,display_name:'Alice',...shared.profile}}
  :{status:'signed-out',user:null,profile:null}}));
beforeEach(()=>{
 shared.bundle={installed:true,can_install:false};
 shared.profile=null;
 shared.session={user:{id:'alice'},access_token:'test-access'};
 mockSupabase.auth.signInWithOAuth.mockClear();
 vi.stubGlobal('fetch',vi.fn(async(url,options={})=>({ok:true,json:async()=>{
  if(url.endsWith('/account'))return shared.profile ?? {user_id:'alice'};
  if(url.split('?')[0].endsWith('/runs'))return [];
  if(url.split('?')[0].endsWith('/controls'))return shared.controls;
  if(url.endsWith('/package')) {if(options.method==='POST')shared.bundle={installed:true,can_install:true};return shared.bundle;}
  if(url.endsWith('/sessions'))return {id:'launch-1'};
  if(options.method==='PUT')return JSON.parse(options.body);
  return shared.settings;
 }})));
});
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
const renderArcade = (entry = '/arcade') => render(<MemoryRouter initialEntries={[entry]}><Arcade /></MemoryRouter>);
it('loads server settings and saves the selected handling values',async()=>{
 renderArcade();
 fireEvent.click(await screen.findByRole('button',{name:'Settings'}));
 const das=await screen.findByLabelText('DAS');
 expect(das.value).toBe('200');
 expect(screen.getByLabelText('Frame rate').value).toBe('60');
 fireEvent.change(das,{target:{value:'150'}});
 fireEvent.click(screen.getByRole('button',{name:'Save settings'}));
 await screen.findByText('Saved');
 const save=fetch.mock.calls.find(([,options])=>options.method==='PUT');
 expect(JSON.parse(save[1].body).das_ms).toBe(150);
 expect(save[1].headers.Authorization).toBe('Bearer test-access');
});
it('saves a typed arcade name with the other settings',async()=>{
 const answer=fetch.getMockImplementation();
 let taken=true;
 fetch.mockImplementation((url,options)=>String(url).endsWith('/profile/name')
  ?Promise.resolve(taken?{ok:false,status:409,json:async()=>({detail:'Someone else already goes by that name.'})}
   :{ok:true,status:200,json:async()=>({nickname:'Soggy Noodle',name:'Soggy Noodle'})})
  :answer(url,options));
 renderArcade();
 fireEvent.click(await screen.findByRole('button',{name:'Settings'}));
 fireEvent.change(await screen.findByLabelText('Arcade name'),{target:{value:'Soggy Noodle'}});
 fireEvent.click(screen.getByRole('button',{name:'Save settings'}));
 await screen.findByText('Someone else already goes by that name.');
 expect(screen.queryByText('Saved')).not.toBeInTheDocument();
 taken=false;
 fireEvent.click(screen.getByRole('button',{name:'Save settings'}));
 await screen.findByText('Saved');
 expect(screen.getByLabelText('Arcade name')).toHaveValue('Soggy Noodle');
 expect(screen.getByRole('button',{name:'Save name'})).toBeDisabled();
});
it('points shell players to in-game handling without removing the other drawer controls', async () => {
 shared.bundle = {
  installed:true, can_install:true,
  avatar_base:'/arcade/v/abc/assets/main/assets/images/avatars/',
  avatars:['1.gif', '19.gif', '99.gif'],
  games:[{id:'sprint', title:'Sprint', shell:true}],
 };
 renderArcade('/arcade/sprint');
 fireEvent.click(await screen.findByRole('button', {name:'Settings'}));
 expect(await screen.findByText(/Set DAS, ARR and frame rate in the game’s pause menu/)).toBeInTheDocument();
 expect(screen.queryByLabelText('DAS')).not.toBeInTheDocument();
 expect(screen.queryByLabelText('ARR')).not.toBeInTheDocument();
 expect(screen.getByLabelText('Sound')).toBeInTheDocument();
 expect(screen.getByLabelText('Install game package')).toBeInTheDocument();
 fireEvent.click(screen.getByRole('button', {name: 'Avatar 19'}));
 fireEvent.click(screen.getByRole('button', {name: 'Save settings'}));
 await screen.findByText('Saved');
 const putCall = fetch.mock.calls.find(([, opts]) => opts.method === 'PUT');
 expect(JSON.parse(putCall[1].body)).toMatchObject({avatar: '19.gif'});
});
it('saves a WASD preset for this game with the profile',async()=>{
 renderArcade();
 fireEvent.click(await screen.findByRole('button',{name:'Settings'}));
 expect(await screen.findByRole('button',{name:'HHKB · J / K / L'})).toHaveAttribute('aria-pressed','true');
 fireEvent.click(screen.getByRole('button',{name:'WASD'}));
 expect(screen.getByRole('button',{name:'Extra key for Move left'})).toHaveTextContent('A');
 fireEvent.click(screen.getByRole('button',{name:'Save settings'}));
 await screen.findByText('Saved');
 const save=fetch.mock.calls.find(([,options])=>options.method==='PUT');
 expect(JSON.parse(save[1].body).controls).toEqual({sprint:{keys:{left:'KeyA',right:'KeyD',soft:'KeyS',hard:'KeyW'},pad:{left:14}}});
});
it('saves settings before creating an isolated game frame',async()=>{
 renderArcade();
 fireEvent.click(await screen.findByRole('button',{name:'Play'}));
 await waitFor(()=>expect(screen.getByTitle('Sprint game')).toBeInTheDocument());
 expect(screen.getByTitle('Sprint game').src).toBe('http://localhost:8000/arcade/frame');
 expect(screen.getByTitle('Sprint game').getAttribute('allow')).toContain('gamepad');
 expect(fetch.mock.calls.filter(([,options])=>options.method!=='GET').map(([url])=>url.split('/').pop())).toEqual(['profile','sessions']);
});

it('lets a Commons admin import a package before enabling play',async()=>{
 shared.bundle={installed:false,can_install:true};
 renderArcade();
 const upload=await screen.findByLabelText('Install game package');
 expect(screen.getByRole('button',{name:'Play'})).toBeDisabled();
 const file=new File(['private package'],'game.tar.gz',{type:'application/gzip'});
 fireEvent.change(upload,{target:{files:[file]}});
 await waitFor(()=>expect(screen.getByRole('button',{name:'Play'})).toBeEnabled());
 const call=fetch.mock.calls.find(([url,options])=>url.endsWith('/package')&&options.method==='POST');
 expect(call[1].body).toBe(file);
 expect(call[1].headers.Authorization).toBe('Bearer test-access');
});
it('keeps the board in front and opens settings in a drawer that Escape closes',async()=>{
 renderArcade();
 await screen.findByText('No finished runs yet. Your results will show up here.');
 await waitFor(()=>expect(screen.getByRole('button',{name:'Play'})).toBeEnabled());
 const toggle=await screen.findByRole('button',{name:'Settings'});
 expect(screen.getByRole('button',{name:'Play'})).toBeEnabled();
 expect(screen.queryByLabelText('DAS')).not.toBeInTheDocument();
 fireEvent.click(toggle);
 expect(toggle).toHaveAttribute('aria-expanded','true');
 expect(screen.getByRole('button',{name:'Close'})).toHaveFocus();
 fireEvent.keyDown(window,{key:'Escape'});
 expect(screen.queryByLabelText('DAS')).not.toBeInTheDocument();
 expect(toggle).toHaveFocus();
});
it('expands the stage without taking focus from the game',async()=>{
 Object.defineProperty(document,'fullscreenEnabled',{configurable:true,value:true});
 try {
  renderArcade();
  fireEvent.click(await screen.findByRole('button',{name:'Play'}));
  const button=await screen.findByRole('button',{name:'Fullscreen'});
  const stage=screen.getByTitle('Sprint game').closest('.arcade-stage');
  stage.requestFullscreen=vi.fn(async()=>{});
  // fireEvent returns false when the handler prevented the default focus change.
  expect(fireEvent.mouseDown(button)).toBe(false);
  fireEvent.click(button);
  expect(stage.requestFullscreen).toHaveBeenCalled();
 } finally {delete document.fullscreenEnabled;}
});

function result(source, origin='http://localhost:8000') {
 fireEvent(window,new MessageEvent('message',{origin,source,data:{type:'arcade-result'}}));
}
it('offers a focused replay action after the current game ends and replaces its frame',async()=>{
 let launches=0;
 fetch.mockImplementation(async(url,options={})=>({ok:true,json:async()=>{
  if(url.split('?')[0].endsWith('/runs'))return [];
  if(url.split('?')[0].endsWith('/controls'))return shared.controls;
  if(url.endsWith('/package'))return shared.bundle;
  if(url.endsWith('/sessions'))return {id:'launch-'+(++launches)};
  if(options.method==='PUT')return JSON.parse(options.body);
  return shared.settings;
 }}));
 renderArcade();
 fireEvent.click(await screen.findByRole('button',{name:'Play'}));
 const first=await screen.findByTitle('Sprint game');
 result(first.contentWindow,'https://untrusted.example');
 result(window);
 expect(screen.queryByRole('button',{name:'Play again'})).not.toBeInTheDocument();
 result(first.contentWindow);
 const replay=await screen.findByRole('button',{name:'Play again'});
 expect(replay).toHaveFocus();
 fireEvent.click(replay);
 await waitFor(()=>expect(screen.queryByRole('region',{name:'Run finished'})).not.toBeInTheDocument());
 expect(screen.getByTitle('Sprint game')).not.toBe(first);
 expect(launches).toBe(2);
 expect(fetch.mock.calls.filter(([url,options])=>url.endsWith('/profile')&&options.method==='PUT')).toHaveLength(2);
});
it('keeps the finished game available for retry when a restart fails',async()=>{
 renderArcade();
 fireEvent.click(await screen.findByRole('button',{name:'Play'}));
 result((await screen.findByTitle('Sprint game')).contentWindow);
 const replay=await screen.findByRole('button',{name:'Play again'});
 fetch.mockRejectedValueOnce(new Error('Connection lost'));
 fireEvent.click(replay);
 expect(await screen.findByRole('alert')).toHaveTextContent('Connection lost');
 expect(replay).toBeEnabled();
 expect(screen.getByRole('alert').querySelector('.cozy-stamp svg')).toHaveAttribute('viewBox','0 0 33 33');
 expect(screen.getByRole('alert')).toHaveTextContent(/Connection lost CZ-[0-9A-Z]{4}-[0-9A-Z]{4} · \d\d:\d\d UTC/);
 const reports=fetch.mock.calls.filter(([url])=>url.endsWith('/arcade/telemetry/load')).map(([,options])=>JSON.parse(options.body));
 expect(reports).toHaveLength(1);
 expect(reports[0]).toMatchObject({game:'sprint',surface:'arcade',outcome:'session_error',error:'Connection lost'});
 expect(screen.getByRole('alert')).toHaveTextContent(reports[0].photo_code);
 expect(screen.getByRole('region',{name:'Run finished'})).toBeInTheDocument();
});
it('opens by itself when the API was restarting as the page loaded',async()=>{
 const answer=fetch.getMockImplementation();
 const dropped=new Set();
 fetch.mockImplementation((url,options={})=>{
  if((options.method??'GET')==='GET'&&!dropped.has(url)){dropped.add(url);return Promise.reject(new TypeError('Failed to fetch'));}
  return answer(url,options);
 });
 vi.useFakeTimers();
 try {
  await act(async()=>{renderArcade();});
  await act(async()=>{await vi.runAllTimersAsync();});
  expect(screen.getByRole('button',{name:'Play'})).toBeEnabled();
  expect(screen.queryByText('Failed to fetch')).not.toBeInTheDocument();
 } finally {
  cleanup();
  vi.useRealTimers();
 }
});
it('reports a launch once, on the trace its requests carried',async()=>{
 const reports=()=>fetch.mock.calls.filter(([url])=>url.endsWith('/arcade/telemetry/load')).map(([,options])=>JSON.parse(options.body));
 renderArcade();
 fireEvent.click(await screen.findByRole('button',{name:'Play'}));
 const frame=await screen.findByTitle('Sprint game');
 const say=type=>act(()=>{window.dispatchEvent(new MessageEvent('message',{origin:'http://localhost:8000',source:frame.contentWindow,data:{type}}));});
 say('arcade-input-ready'); say('arcade-input-ready');
 expect(reports()).toHaveLength(1);
 expect(reports()[0]).toMatchObject({game:'sprint',surface:'arcade',outcome:'ready'});
 const session=fetch.mock.calls.find(([url])=>url.endsWith('/arcade/sessions'));
 expect(session[1].headers['X-Request-ID']).toBe(reports()[0].request_id);
 expect(reports()[0].request_id).toMatch(new RegExp(`^cz-${reports()[0].trace}-`));
 say('arcade-error');
 expect(screen.getByRole('alert')).toHaveTextContent(/Start a new game to retry\. CZ-/);
 say('arcade-error');
 expect(reports()).toHaveLength(2);
 expect(reports()[1]).toMatchObject({outcome:'stuck',trace:reports()[0].trace,launch_id:reports()[0].launch_id,photo_code:expect.stringMatching(/^CZ-/)});
});
it('says what a game that did not load knew, with one code on its screen',async()=>{
 const sent=vi.spyOn(reporter,'loadReport');
 renderArcade();
 fireEvent.click(await screen.findByRole('button',{name:'Play'}));
 const frame=await screen.findByTitle('Sprint game');
 const say=data=>act(()=>{window.dispatchEvent(new MessageEvent('message',{origin:'http://localhost:8000',source:frame.contentWindow,data}));});
 act(()=>{window.dispatchEvent(new Event('offline'));});
 say({type:'cozy-game-failed',text:'Part of the game did not arrive.',scriptMissing:true,clock:1,errorDetail:'TypeError: no https://play.test/arcade/w/wl.abc.def/love.js',
  stack:'boot @ index.html:3:1',failedAsset:'engine/love.wasm',breadcrumbs:['+0.5s res-fail:engine/love.wasm']});
 say({type:'arcade-error'});
 const failures=sent.mock.calls.map(([call])=>call).filter(({report})=>report.photo_code);
 expect(failures).toHaveLength(1);
 const [{report,forensics}]=failures;
 expect(report).toMatchObject({outcome:'stuck',surface:'arcade',error:'Part of the game did not arrive.'});
 expect(decodePhotoCode(report.photo_code)).toMatchObject({ok:true,stage:'warm',errorClass:'network'});
 expect(forensics).toMatchObject({error_detail:'TypeError: no /arcade/w/<ticket>/love.js',stack:'boot @ index.html:3:1',failed_asset:'engine/love.wasm',device:expect.stringContaining('dpr=')});
 const said=forensics.breadcrumbs.map(line=>line.replace(/^\+\d+\.\ds /,''));
 expect(said).toEqual(expect.arrayContaining(['launch:sprint','session','offline','res-fail:engine/love.wasm','failed:warm network']));
 const cover=screen.getByText('Part of the game did not arrive.').closest('.cozy-load');
 expect(readQr(cover.querySelector('.cozy-stamp svg'))).toContain(report.photo_code);
 expect(cover).toHaveTextContent(report.photo_code);
 expect(screen.getByRole('alert')).not.toHaveTextContent('CZ-');
 expect(document.querySelectorAll('.cozy-stamp')).toHaveLength(1);
});
it('creates only one restart while a session request is pending',async()=>{
 renderArcade();
 fireEvent.click(await screen.findByRole('button',{name:'Play'}));
 result((await screen.findByTitle('Sprint game')).contentWindow);
 const replay=await screen.findByRole('button',{name:'Play again'});
 let resolveSave;
 fetch.mockImplementationOnce(()=>new Promise(resolve=>{resolveSave=resolve;}));
 fireEvent.click(replay); fireEvent.click(replay);
 expect(replay).toBeDisabled();
 await waitFor(()=>expect(fetch.mock.calls.filter(([,options])=>options.method==='PUT')).toHaveLength(2));
 await act(async()=>resolveSave({ok:true,json:async()=>shared.settings}));
 await waitFor(()=>expect(screen.queryByRole('region',{name:'Run finished'})).not.toBeInTheDocument());
 expect(fetch.mock.calls.filter(([url])=>url.endsWith('/sessions'))).toHaveLength(2);
});
it('embeds the separate player origin the server names and trusts only its messages',async()=>{
 const base=fetch.getMockImplementation();
 fetch.mockImplementation(async(url,options={})=>url.endsWith('/sessions')
  ?{ok:true,json:async()=>({id:'launch-1',trusted:false,frame:'https://play.example.test/arcade/frame'})}
  :base(url,options));
 renderArcade();
 fireEvent.click(await screen.findByRole('button',{name:'Play'}));
 const frame=await screen.findByTitle('Sprint game');
 expect(frame.src).toBe('https://play.example.test/arcade/frame');
 result(frame.contentWindow,'http://localhost:8000');
 expect(screen.queryByRole('button',{name:'Play again'})).not.toBeInTheDocument();
 result(frame.contentWindow,'https://play.example.test');
 expect(await screen.findByRole('button',{name:'Play again'})).toBeInTheDocument();
});

it('picks a game from the catalog and launches that game with its own controls and history',async()=>{
 shared.bundle={installed:true,can_install:false,version:'a'.repeat(64),games:[
  {id:'sprint',title:'Sprint',frame_rates:[0,60]},{id:'marathon',title:'Marathon',frame_rates:[0,60]},{id:'battle',title:'Battle',frame_rates:[0,60]}]};
 const base=fetch.getMockImplementation();
 fetch.mockImplementation(async(url,options={})=>url.split('?')[0].endsWith('/runs')
  ?{ok:true,json:async()=>url.endsWith('game=battle')?[{id:'r1',game:'battle',started_at:1,complete:true,metrics:{won:true,kos:3,rank:2}}]:[]}
  :url.endsWith('/sessions')?{ok:true,json:async()=>({id:'launch-b',game:'battle',title:'Battle'})}:base(url,options));
 renderArcade();
 fireEvent.click(await screen.findByRole('link', {name: 'Tetris Friends'}));
 fireEvent.click(await screen.findByRole('link',{name:'Battle'}));
 expect(screen.getByRole('link',{name:'Battle'})).toHaveAttribute('aria-current','page');
 await screen.findByText('3 KOs · Rank 2');
 expect(fetch.mock.calls.some(([url])=>url.endsWith('/controls?game=battle'))).toBe(true);
 fireEvent.click(screen.getByRole('button',{name:'Play'}));
 await waitFor(()=>expect(screen.getByTitle('Battle game')).toBeInTheDocument());
 const launch=fetch.mock.calls.find(([url])=>url.endsWith('/sessions'));
 expect(JSON.parse(launch[1].body)).toEqual({game:'battle'});
});

it('shows a Battle run’s opponent and match type, and none for an older record',async()=>{
 shared.bundle={installed:true,can_install:false,version:'a'.repeat(64),games:[{id:'battle',title:'Battle',frame_rates:[0,60]}]};
 const base=fetch.getMockImplementation();
 fetch.mockImplementation(async(url,options={})=>url.split('?')[0].endsWith('/runs')?{ok:true,json:async()=>[
  {id:'r1',game:'battle',started_at:2,complete:true,metrics:{won:true,kos:2,match_type:'last-one-standing',opponent:'Grace H.'}},
  {id:'r3',game:'battle',started_at:1.5,complete:true,metrics:{tied:true,kos:0,match_type:'timed'}},
  {id:'r2',game:'battle',started_at:1,complete:true,metrics:{won:false,kos:1}}]}:base(url,options));
 renderArcade('/arcade?game=battle');
 await screen.findByText('vs Grace H. · Last one standing · 2 KOs');
 expect(screen.getByText('Won')).toBeInTheDocument();
 expect(screen.getByText('1 KO')).toBeInTheDocument();
 expect(screen.getByText('Lost')).toBeInTheDocument();
 expect(screen.getByText('Timed · 0 KOs')).toBeInTheDocument();
 expect(screen.getByText('Tied')).toBeInTheDocument();
});

it('shows the shell’s handling in Settings from the game’s own values',async()=>{
 shared.bundle={installed:true,can_install:false,version:'a'.repeat(64),games:[{id:'battle',title:'Battle',frame_rates:[0],shell:true}]};
 const base=fetch.getMockImplementation();
 fetch.mockImplementation(async(url,options={})=>url.endsWith('/handling')
  ?{ok:true,json:async()=>({das_ms:200,arr_ms:40})}:base(url,options));
 renderArcade('/arcade?game=battle');
 fireEvent.click(await screen.findByRole('button',{name:'Settings'}));
 expect(await screen.findByText('DAS 200 ms · ARR 40 ms')).toBeInTheDocument();
 expect(screen.queryByLabelText('DAS')).not.toBeInTheDocument();
 expect(screen.queryByLabelText('Frame rate')).not.toBeInTheDocument();  // the shell sets its own
});

it('lists rotate and hold with the default keys on every cabinet',async()=>{
 shared.bundle={installed:true,can_install:false,version:'a'.repeat(64),games:[{id:'battle',title:'Battle',frame_rates:[0,60]}]};
 renderArcade('/arcade?game=battle');
 expect(await screen.findByRole('heading',{name:'Controls'})).toBeInTheDocument();
 for(const [action,keys] of [['Rotate','X / Z'],['Hold','C'],['Soft drop','↓'],['Hard drop','Space']])
  expect(screen.getByText(action).nextElementSibling).toHaveTextContent(keys);
});

it('shows how far the game has loaded until it can be played',async()=>{
 renderArcade();
 fireEvent.click(await screen.findByRole('button',{name:'Play'}));
 const frame=await screen.findByTitle('Sprint game');
 const say=data=>fireEvent(window,new MessageEvent('message',{origin:'http://localhost:8000',source:frame.contentWindow,data}));
 const bar=()=>screen.queryByRole('progressbar',{name:'Loading Sprint'});
 expect(bar()).toBeInTheDocument();
 say({type:'cozy-game-progress',at:.62});
 expect(bar()).toHaveAttribute('aria-valuenow','62');
 say({type:'cozy-game-ready'});
 expect(bar()).toBeNull();
});
it('covers the board with a click-to-play notice while the page holds keyboard focus',async()=>{
 renderArcade();
 fireEvent.click(await screen.findByRole('button',{name:'Play'}));
 const frame=await screen.findByTitle('Sprint game');
 const focusGame=vi.spyOn(frame.contentWindow,'focus').mockImplementation(()=>{});
 fireEvent(window,new MessageEvent('message',{origin:'http://localhost:8000',source:frame.contentWindow,data:{type:'arcade-input-ready'}}));
 await waitFor(()=>expect(focusGame).toHaveBeenCalled());
 frame.focus();
 fireEvent.focus(window);
 await new Promise(resolve=>setTimeout(resolve,10));
 expect(screen.queryByRole('button',{name:/Click to keep playing/})).not.toBeInTheDocument();
 screen.getByRole('button',{name:'← Modes'}).focus();
 const notice=await screen.findByRole('button',{name:/Click to keep playing/});
 focusGame.mockClear();
 fireEvent.click(notice);
 expect(focusGame).toHaveBeenCalled();
 expect(document.activeElement).toBe(frame);
 await waitFor(()=>expect(screen.queryByRole('button',{name:/Click to keep playing/})).not.toBeInTheDocument());
});

it('sends a challenge link join code with the launch and drops a malformed one',async()=>{
 shared.bundle={installed:true,can_install:false,version:'a'.repeat(64),games:[{id:'battle',title:'Battle',frame_rates:[0],shell:true}]};
 const code='abcdefghijkl.'+'x-_'.repeat(8);
 renderArcade('/arcade?game=battle&room='+code);
 fireEvent.click(await screen.findByRole('button',{name:'Play'}));
 await waitFor(()=>expect(fetch.mock.calls.some(([url])=>url.endsWith('/sessions'))).toBe(true));
 expect(JSON.parse(fetch.mock.calls.find(([url])=>url.endsWith('/sessions'))[1].body)).toEqual({game:'battle',room:code});
 cleanup(); fetch.mockClear();
 renderArcade('/arcade?game=battle&room=not a code');
 fireEvent.click(await screen.findByRole('button',{name:'Play'}));
 await waitFor(()=>expect(fetch.mock.calls.some(([url])=>url.endsWith('/sessions'))).toBe(true));
 expect(JSON.parse(fetch.mock.calls.find(([url])=>url.endsWith('/sessions'))[1].body)).toEqual({game:'battle'});
});

it('enables touch only after the named player frame is ready and sends scoped actions', async()=>{
 const base=fetch.getMockImplementation();
 fetch.mockImplementation(async(url,options={})=>url.endsWith('/sessions')
  ?{ok:true,json:async()=>({id:'launch-touch',frame:'https://play.example.test/arcade/frame',
    input:{targets:{left:{code:'ArrowLeft'},hard:{code:'Space'}}}})}
  :base(url,options));
 renderArcade();
 fireEvent.click(await screen.findByRole('button',{name:'Play'}));
 const frame=await screen.findByTitle('Sprint game');
 vi.spyOn(frame.contentWindow,'focus').mockImplementation(()=>{});
 const message=vi.spyOn(frame.contentWindow,'postMessage').mockImplementation(()=>{});
 fireEvent.click(await screen.findByRole('button',{name:'Touch controls'}));
 const ready=(origin,source)=>fireEvent(window,new MessageEvent('message',{origin,source,data:{type:'arcade-input-ready'}}));
 ready('https://other.example.test',frame.contentWindow);
 ready('https://play.example.test',window);
 expect(screen.queryByRole('group',{name:'On-screen controls'})).not.toBeInTheDocument();
 ready('https://play.example.test',frame.contentWindow);
 fireEvent.click(await screen.findByRole('button',{name:'Hard drop'}));
 await waitFor(()=>expect(message.mock.calls).toEqual([
  [{type:'arcade-touch',action:'hard',down:true},'https://play.example.test'],
  [{type:'arcade-touch',action:'hard',down:false},'https://play.example.test'],
 ]));
});


it('plays and replays as a guest without fetching or writing account data',async()=>{
 shared.session=null;
 let launches=0;
 fetch.mockImplementation(async(url)=>({ok:true,json:async()=>url.endsWith('/guest/catalog')
  ? {installed:true,games:[{id:'sprint',title:'Sprint'},{id:'battle',title:'Battle'}]}
  : {id:'guest-'+(++launches),game:'battle',title:'Battle'}}));
 renderArcade();
 fireEvent.click(await screen.findByRole('link', {name: 'Tetris Friends'}));
 fireEvent.click(await screen.findByRole('link',{name:'Battle',exact:true}));
 expect(screen.getAllByRole('link',{name:'Sign in'}).map(link => link.getAttribute('href')))
  .toEqual(['/account?next=%2Farcade%3Fgame%3Dbattle','/account?next=%2Farcade%3Fgame%3Dbattle']);
 expect(screen.getByRole('button',{name:'Sign in'})).toBeInTheDocument();
 fireEvent.click(screen.getByRole('button',{name:'Play as guest'}));
 const frame=await screen.findByTitle('Battle game');
 const post=vi.spyOn(frame.contentWindow,'postMessage').mockImplementation(()=>{});
 await act(async()=>window.dispatchEvent(new MessageEvent('message',{
  source:frame.contentWindow,origin:'http://localhost:8000',data:{type:'arcade-ready'}
 })));
 expect(post.mock.calls[0][0].settings.sound).toBe(true);
 await act(async()=>window.dispatchEvent(new MessageEvent('message',{
  source:frame.contentWindow,origin:'http://localhost:8000',data:{type:'arcade-result'}
 })));
 expect(screen.queryByRole('button',{name:'Your runs'})).toBeNull();
 expect(screen.queryByRole('button',{name:'Settings',exact:true})).toBeNull();
 fireEvent.click(await screen.findByRole('button',{name:'Play again'}));
 await waitFor(()=>expect(screen.getByTitle('Battle game')).not.toBe(frame));
 expect(fetch.mock.calls.map(([url,options])=>[url.replace('http://localhost:8000/arcade/',''),options.method,options.headers.Authorization])).toEqual([
  ['guest/catalog','GET',undefined],['guest/sessions','POST',undefined],['guest/sessions','POST',undefined],
 ]);
 expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({game:'battle'});
});


it('uses unscored Practice for a signed-in player and discards a late ghost', async()=>{
 let worker;
 vi.stubGlobal('Worker',class {
  constructor(){worker=this;this.postMessage=vi.fn();}
  terminate(){}
 });
 shared.bundle={installed:true,games:[{id:'sprint',title:'Sprint'},{id:'practice',title:'Practice'}]};
 const base=fetch.getMockImplementation();
 fetch.mockImplementation(async(url,options)=>url.endsWith('/guest/sessions')
  ? {ok:true,json:async()=>({id:'practice-1',game:'practice',title:'Practice'})}
  : base(url,options));
 renderArcade();
 fireEvent.click(await screen.findByRole('link', {name: 'Tetris Friends'}));
 fireEvent.click(await screen.findByRole('link',{name:'Practice',exact:true}));
 expect(screen.getByText(/Start practice plays a Sprint with Tetris Friends rules; League S2 is only in the drills below/)).toBeInTheDocument();
 const rules=within(await screen.findByRole('group',{name:'Drill rules'}));
 fireEvent.click(rules.getByRole('button',{name:'League S2'}));
 expect(screen.getByRole('button',{name:'Hold back garbage'})).toBeInTheDocument();
 fireEvent.click(screen.getByRole('button',{name:'Start practice'}));
 const frame=await screen.findByTitle('Practice game');
 const message=async data=>await act(async()=>window.dispatchEvent(new MessageEvent('message',{
  source:frame.contentWindow,origin:'http://localhost:8000',data
 })));
 const spawn=(serial,extra)=>message({type:'arcade-coach-spawn',serial,board:[],current:'O',hold:null,queue:['I','T'],canHold:true,...extra});
 const asked=op=>worker.postMessage.mock.calls.map(([sent])=>sent).findLast(sent=>sent.op===op);
 const reply=async(id,ok)=>await act(async()=>worker.onmessage({data:{id,ok}}));
 const best=piece=>({moves:[{line:[{piece,hold:false,rotation:'north',x:4,y:0}]}]});
 await spawn(1);
 const late=asked('search').id;
 await message({type:'arcade-coach-clear'});
 await reply(late,best('J'));
 expect(screen.queryByText(/on ghost 1/)).toBeNull();
 await spawn(2,{board:['##........','##........'],current:'I',queue:['T']});
 expect(asked('explainMove').request).toMatchObject({rank:'BA',played:{piece:'O',x:0,y:0},state:{ruleset:'tetris_friends',active:'O'}});
 await reply(asked('search').id,best('I'));
 expect(screen.getByText('Place I on ghost 1.')).toBeInTheDocument();
 await reply(asked('explainMove').id,{rank:'BA',live_hint:"Don't cover holes.",estimated_advantage:{grade:'blunder',about_equal:false}});
 expect(screen.getByText("Don't cover holes.")).toBeInTheDocument();
 expect(screen.queryByText(/on ghost 1/)).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'SS–U'}));
 expect(screen.getByRole('button',{name:'SS–U'})).toHaveAttribute('aria-pressed','true');
 expect(localStorage.getItem('arcade.coach.rank')).toBe('SSU');
 localStorage.removeItem('arcade.coach.rank');
 fireEvent.click(screen.getByRole('button',{name:'Why?'}));
 expect(asked('explainMove')).toMatchObject({lane:'why',request:{rank:'SSU'}});
 fireEvent.click(screen.getByRole('button',{name:'Test mode'}));
 expect(screen.queryByText(/on ghost 1/)).toBeNull();
 const crashed=worker;
 await act(async()=>crashed.onerror());
 expect(screen.getByText('The coach stopped. Review tries again.')).toBeInTheDocument();
 fireEvent.click(screen.getByRole('button',{name:'Why?'}));
 expect(worker).not.toBe(crashed);
 expect(asked('explainMove')).toMatchObject({lane:'why',request:{rank:'SSU'}});
 expect(screen.queryByRole('button',{name:'Your runs'})).toBeNull();
 expect(fetch.mock.calls.filter(([,options])=>options.method!=='GET').map(([url])=>url)).toEqual([
  'http://localhost:8000/arcade/guest/sessions',
 ]);
});

it('keeps the shell frame mounted and refreshes all history without a finish overlay', async () => {
 shared.bundle = {installed: true, can_install: false, games: [{id: 'sprint', title: 'Sprint', shell: true}]};
 const base = fetch.getMockImplementation();
 fetch.mockImplementation(async (url, options = {}) => url.endsWith('/sessions')
  ? {ok: true, json: async () => ({id: 'shell-1', game: 'blocks-shell', title: 'Blocks and Friends'})}
  : base(url, options));
 renderArcade('/arcade?game=rstris');
 const play = await screen.findByRole('button', {name: 'Play Tetris Friends'});
 await waitFor(() => expect(play).toBeEnabled());
 fireEvent.click(play);
 const player = await screen.findByTitle('Blocks and Friends game');
 const historyBefore = fetch.mock.calls.filter(([url]) => url.endsWith('/arcade/runs')).length;
 result(player.contentWindow);
 result(player.contentWindow);
 await waitFor(() => expect(fetch.mock.calls.filter(([url]) => url.endsWith('/arcade/runs')).length).toBeGreaterThan(historyBefore));
 expect(screen.getByTitle('Blocks and Friends game')).toBe(player);
 expect(screen.queryByRole('button', {name: 'Play again'})).not.toBeInTheDocument();
 expect(screen.queryByRole('button', {name: 'Settings'})).not.toBeInTheDocument();
 expect(fetch.mock.calls.some(([, opts]) => opts.method === 'PUT')).toBe(false);
 expect(fetch.mock.calls.filter(([url]) => url.endsWith('/sessions'))).toHaveLength(1);
});

it('defaults Rstris shell to swipe gestures on touch devices and toggles the optional pad without remounting', async () => {
 shared.bundle = {installed: true, games: [{id: 'sprint', title: 'Sprint', shell: true}]};
 vi.stubGlobal('matchMedia', query => ({matches: query === '(pointer: coarse)'}));
 const base = fetch.getMockImplementation();
 fetch.mockImplementation(async (url, options = {}) => url.endsWith('/sessions')
  ? {ok: true, json: async () => ({id: 'shell-1', game: 'blocks-shell', title: 'Blocks and Friends',
                                  input: {targets: {left: {}}}})}
  : base(url, options));
 renderArcade('/arcade?game=rstris');
 const play = await screen.findByRole('button', {name: 'Play Tetris Friends'});
 await waitFor(() => expect(play).toBeEnabled());
 await act(async () => fireEvent.click(play));
 const player = await screen.findByTitle('Blocks and Friends game');
 const send = vi.spyOn(player.contentWindow, 'postMessage').mockImplementation(() => {});
 vi.spyOn(player.contentWindow, 'focus').mockImplementation(() => {});
 await act(async () => fireEvent(window, new MessageEvent('message', {
  origin: 'http://localhost:8000', source: player.contentWindow, data: {type: 'arcade-input-ready'},
 })));
 // Starts in native swipe-gesture mode (on-screen button pad hidden by default).
 expect(screen.queryByRole('group', {name: 'On-screen controls'})).not.toBeInTheDocument();
 const show = screen.getByRole('button', {name: 'Show buttons'});
 expect(show).toHaveAttribute('aria-expanded', 'false');
 fireEvent.click(show);
 const hide = screen.getByRole('button', {name: 'Hide buttons'});
 expect(hide).toBe(show);
 expect(hide).toHaveAttribute('aria-expanded', 'true');
 const left = screen.getByRole('button', {name: 'Move left'});
 const board = player.closest('.arcade-board');
 expect(board).not.toContainElement(left);
 expect(board).not.toContainElement(hide);
 fireEvent.pointerDown(left, {button: 0, pointerId: 5});
 expect(send).toHaveBeenLastCalledWith({type: 'arcade-touch', action: 'left', down: true}, 'http://localhost:8000');
 fireEvent.click(hide);
 expect(send).toHaveBeenLastCalledWith({type: 'arcade-touch', action: 'left', down: false}, 'http://localhost:8000');
 expect(screen.queryByRole('group', {name: 'On-screen controls'})).not.toBeInTheDocument();
 expect(screen.getByTitle('Blocks and Friends game')).toBe(player);
});


it('treats a Dice anonymous session as a guest and offers Commons sign-in', async () => {
 shared.session = {user: {id: 'dice-guest', is_anonymous: true}, access_token: 'anonymous'};
 const base = fetch.getMockImplementation();
 fetch.mockImplementation((url, options) => url.endsWith('/guest/catalog')
  ? Promise.resolve({ok: true, json: async () => ({installed: true, games: [{id: 'sprint', title: 'Sprint'}]})})
  : base(url, options));
 renderArcade();
 expect(await screen.findByRole('button', {name: 'Play as guest'})).toBeEnabled();
 expect(screen.getAllByRole('link', {name: 'Sign in'})[0]).toHaveAttribute('href', '/account?next=%2Farcade');
 expect(screen.queryByRole('link', {name: 'Your account'})).not.toBeInTheDocument();
 expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/arcade/guest/catalog']);
});

it('shows who is signed in from the Arcade header, with ways to switch or sign out', async () => {
 shared.profile = {user_id: 'alice', display_name: 'Alice', email: 'alice@example.test', avatar_url: 'https://example.test/avatar.webp'};
 renderArcade();
 const trigger = await screen.findByRole('button', {name: 'Account: Alice'});
 expect(trigger).toHaveTextContent('Alice');
 expect(trigger.querySelector('img')).toHaveAttribute('src', 'https://example.test/avatar.webp');
 fireEvent.click(trigger);
 const menu = screen.getByRole('navigation', {name: 'Account'});
 expect(menu).toHaveTextContent('alice@example.test');
 expect(within(menu).getByRole('link', {name: 'Your account'})).toHaveAttribute('href', '/account');
 expect(within(menu).getByRole('button', {name: 'Sign out'})).toBeInTheDocument();
 fireEvent.click(within(menu).getByRole('button', {name: 'Switch account'}));
 expect(shared.signIn).toHaveBeenCalled();
 expect(screen.queryByRole('link', {name: 'Sign in'})).not.toBeInTheDocument();
});


it('opens a shareable Sprint page without auto-starting and filters recent best times', async () => {
 const base = fetch.getMockImplementation();
 fetch.mockImplementation(async (url, options) => url.endsWith('/runs?game=sprint')
  ? {ok: true, json: async () => [
      {id: 'best', game: 'sprint', started_at: 1, complete: true, metrics: {lines: 40, elapsed_ms: 48100}},
      {id: 'top-out', game: 'sprint', started_at: 1, complete: true, metrics: {lines: 17, elapsed_ms: 35000}},
      {id: 'unfinished', game: 'sprint', started_at: 1, complete: false, metrics: {lines: 40, elapsed_ms: 25000}},
    ]}
  : base(url, options));
 renderArcade('/arcade?game=sprint');
 expect(await screen.findByRole('heading', {name: 'Controls'})).toBeInTheDocument();
 expect(screen.getByRole('link', {name: 'Sprint'})).toHaveAttribute('aria-current', 'page');
 expect(await screen.findByText('48.10 s')).toBeInTheDocument();
 expect(fetch.mock.calls.some(([url]) => url.endsWith('/sessions'))).toBe(false);
});

it('keeps runs out of the way while playing and shows finished runs in a drawer', async () => {
 shared.bundle = {installed: true, can_install: false, games: [{id: 'sprint', title: 'Sprint', shell: true}]};
 const base = fetch.getMockImplementation();
 fetch.mockImplementation(async (url, options = {}) => url.endsWith('/sessions')
  ? {ok: true, json: async () => ({id: 'shell-2', game: 'blocks-shell', title: 'Blocks and Friends'})}
  : url.split('?')[0].endsWith('/runs') ? {ok: true, json: async () => [
      {id: 'open', game: 'sprint', started_at: 3, complete: false, metrics: {}},
      {id: 'fast', game: 'sprint', started_at: 2, complete: true, metrics: {lines: 40, elapsed_ms: 73150}},
      {id: 'won', game: 'battle', started_at: 1, complete: true, metrics: {won: true, kos: 2, rank: 3}},
    ]}
  : base(url, options));
 renderArcade('/arcade?game=rstris');
 expect(await screen.findByRole('list', {name: 'Personal bests'})).toBeInTheDocument();
 expect(screen.queryByText('Started')).toBeNull();
 const play = await screen.findByRole('button', {name: 'Play Tetris Friends'});
 await waitFor(() => expect(play).toBeEnabled());
 fireEvent.click(play);
 await screen.findByTitle('Blocks and Friends game');
 expect(screen.queryByText('2 KOs · Rank 3')).toBeNull();
 const toggle = screen.getByRole('button', {name: 'Your runs'});
 fireEvent.click(toggle);
 const drawer = screen.getByRole('complementary', {name: 'Your runs'});
 expect(within(drawer).getAllByText('1:13.15')).toHaveLength(2);
 expect(within(drawer).getByText('Best')).toBeInTheDocument();
 expect(within(drawer).getByText('2 KOs · Rank 3')).toBeInTheDocument();
 expect(within(drawer).getAllByRole('listitem').filter(item => item.closest('.run-list'))).toHaveLength(2);
 fireEvent.keyDown(window, {key: 'Escape'});
 expect(screen.queryByRole('complementary', {name: 'Your runs'})).toBeNull();
 expect(toggle).toHaveFocus();
});

it('renders classic Flash/WASM games with authentic controls, aspect ratio, and Co-op room hosting', async () => {
 shared.bundle = {
  installed: true,
  can_install: false,
  games: [
   {id: 'sprint', title: 'Sprint', shell: true},
   {id: 'boxhead-2play', title: 'Boxhead 2Play Rooms', kind: 'flash', aspect: '640/480', coop: true,
    group: 'Classic Games', description: '2-player zombie arena.', controls_hint: 'P1 Arrows+Space · P2 WASD+Space'},
  ],
  coop_rooms: [{room: 'live99', game_id: 'boxhead-2play', host_name: 'Sam'}],
 };
 const base = fetch.getMockImplementation();
 fetch.mockImplementation(async (url, options = {}) => {
  if (url.endsWith('/coop/rooms') && options.method === 'POST') {
   return {ok: true, json: async () => ({room: 'zomb1234', game_id: 'boxhead-2play', host_name: 'Alice'})};
  }
  if (url.endsWith('/sessions')) {
   return {ok: true, json: async () => ({id: 'bh-1', game: 'boxhead-2play', title: 'Boxhead 2Play Rooms', kind: 'flash', aspect: '640/480', coop: true})};
  }
  return base(url, options);
 });
 renderArcade('/arcade?game=boxhead-2play');
 expect(await screen.findByText('Classic Flash · 2P WebRTC Co-op')).toBeInTheDocument();
 expect(screen.getByText('P1 fire').nextElementSibling).toHaveTextContent('/');
 expect(screen.getByText('Player 2').nextElementSibling).toHaveTextContent('W A S D');
 expect(screen.getByText(/Sean Cooper · Crazy Monkey Games, 2007/)).toBeInTheDocument();
 expect(screen.getByRole('link', {name: 'Join P2'})).toHaveAttribute('href', '/arcade?game=boxhead-2play&coop=live99&role=guest');
 fireEvent.click(screen.getByRole('link', {name: 'Join P2'}));
 expect(screen.getByRole('button', {name: 'Join as Player 2'})).toBeInTheDocument();
 expect(fetch.mock.calls.some(([url]) => url.includes('/coop/signal') || url.endsWith('/sessions'))).toBe(false);
 // Classic Flash game hides Rstris-specific Settings drawer button
 expect(screen.queryByRole('button', {name: 'Settings'})).toBeNull();
 fireEvent.click(await screen.findByRole('button', {name: 'Play'}));
 const iframe = await screen.findByTitle('Boxhead 2Play Rooms game');
 const stageEl = iframe.closest('.arcade-stage');
 expect(stageEl.style.getPropertyValue('--stage-aspect')).toBe('640/480');
 expect(Number(stageEl.style.getPropertyValue('--stage-ratio'))).toBeCloseTo(640 / 480, 4);
 expect(iframe.closest('main.arcade')).toHaveAttribute('data-shell-cabinet');
 // Live upscaling preset switcher, FPS HUD toggle, and Boxhead Controls drawer
 const postMessage = vi.fn();
 Object.defineProperty(iframe, 'contentWindow', {value: {postMessage, focus: vi.fn()}, configurable: true});
 fireEvent.click(screen.getByRole('button', {name: 'Pixel'}));
 expect(postMessage).toHaveBeenCalledWith({type: 'arcade-display', upscale: 'pixel', perfHud: false}, 'http://localhost:8000');
 fireEvent.click(screen.getByRole('button', {name: 'FPS'}));
 expect(postMessage).toHaveBeenCalledWith({type: 'arcade-display', upscale: 'pixel', perfHud: true}, 'http://localhost:8000');
 fireEvent.click(screen.getByRole('button', {name: 'Controls'}));
 expect(screen.getByRole('complementary', {name: 'Boxhead controls and display'})).toBeInTheDocument();
 fireEvent.click(screen.getByRole('button', {name: 'Close'}));
 fireEvent.click(screen.getByRole('button', {name: 'Host Co-op'}));
 fireEvent.click(await screen.findByRole('button', {name: 'Open Co-op Room'}));
 expect(await screen.findByDisplayValue(/coop=zomb1234&role=guest/)).toBeInTheDocument();
});

async function hostBoxhead({expired = false} = {}) {
 const game = {id: 'boxhead-2play', title: 'Boxhead', kind: 'flash', coop: true};
 shared.bundle = {installed: true, games: [game]};
 let launches = 0;
 let rooms = 0;
 const base = fetch.getMockImplementation();
 fetch.mockImplementation(async (url, options) => {
  if (url.endsWith('/sessions')) {
   const id = 'run-' + ++launches;
   return {ok: true, json: async () => ({...game, id, game: game.id})};
  }
  if (url.endsWith('/coop/rooms')) {
   const room = 'invite' + ++rooms;
   return {ok: true, json: async () => ({room, game_id: game.id})};
  }
  if (url.includes('/coop/signal?')) {
   if (expired && rooms === 1) return {ok: false, status: 404, json: async () => ({detail: 'Unknown co-op room'})};
   return {ok: true, json: async () => ({messages: [], next: 0})};
  }
  return base(url, options);
 });
 vi.stubGlobal('MessageChannel', class {
  port1 = {postMessage: vi.fn(), close: vi.fn()};
  port2 = {};
 });
 renderArcade('/arcade?game=boxhead-2play');
 fireEvent.click(await screen.findByRole('button', {name: 'Play'}));
 const frame = await screen.findByTitle('Boxhead game');
 fireEvent.click(screen.getByRole('button', {name: 'Host Co-op'}));
 fireEvent.click(screen.getByRole('button', {name: 'Open Co-op Room'}));
 await screen.findByDisplayValue(/coop=invite1&role=guest/);
 return frame;
}

function readyBoxhead(frame) {
 vi.spyOn(frame.contentWindow, 'focus').mockImplementation(() => {});
 const post = vi.spyOn(frame.contentWindow, 'postMessage').mockImplementation(() => {});
 fireEvent(window, new MessageEvent('message', {origin: 'http://localhost:8000', source: frame.contentWindow, data: {type: 'arcade-input-ready'}}));
 return post;
}

it('lets the host replace an unknown room from the drawer without restarting', async () => {
 const frame = await hostBoxhead({expired: true});
 readyBoxhead(frame);
 fireEvent.click(await screen.findByRole('button', {name: 'Open Co-op Room'}));
 expect(await screen.findByDisplayValue(/coop=invite2&role=guest/)).toBeInTheDocument();
 expect(screen.getByTitle('Boxhead game')).toBe(frame);
});

it('reconnects the host after the same frame reloads', async () => {
 const frame = await hostBoxhead();
 const post = readyBoxhead(frame);
 const handshakes = () => post.mock.calls.filter(([data]) => data.type === 'arcade-coop-host');
 await waitFor(() => expect(handshakes()).toHaveLength(1));
 for (const type of ['arcade-ready', 'arcade-input-ready']) {
  fireEvent(window, new MessageEvent('message', {origin: 'http://localhost:8000', source: frame.contentWindow, data: {type}}));
 }
 await waitFor(() => expect(handshakes()).toHaveLength(2));
});

it.each(['New game', 'Play again'])('keeps the invitation and negotiates with the next frame on %s', async action => {
 const frame = await hostBoxhead();
 const first = readyBoxhead(frame);
 const handshake = expect.objectContaining({type: 'arcade-coop-host'});
 await waitFor(() => expect(first).toHaveBeenCalledWith(handshake, 'http://localhost:8000', expect.any(Array)));
 if (action === 'Play again') {
  fireEvent(window, new MessageEvent('message', {origin: 'http://localhost:8000', source: frame.contentWindow, data: {type: 'arcade-result'}}));
 }
 fireEvent.click(screen.getByRole('button', {name: action}));
 await waitFor(() => expect(frame).not.toBeInTheDocument());
 expect(screen.getByDisplayValue(/coop=invite1&role=guest/)).toBeInTheDocument();
 const second = readyBoxhead(screen.getByTitle('Boxhead game'));
 await waitFor(() => expect(second).toHaveBeenCalledWith(handshake, 'http://localhost:8000', expect.any(Array)));
 expect(fetch.mock.calls.some(([, options]) => options?.method === 'DELETE')).toBe(false);
});

it('gives the host a new invite link for a different friend without restarting the game', async () => {
 const frame = await hostBoxhead();
 const post = readyBoxhead(frame);
 const handshakes = () => post.mock.calls.filter(([data]) => data.type === 'arcade-coop-host');
 await waitFor(() => expect(handshakes()).toHaveLength(1));
 const calls = (method, path) => fetch.mock.calls.filter(([url, options]) => options?.method === method && url.endsWith(path));
 vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValueOnce();
 fireEvent.click(screen.getByRole('button', {name: 'Copy invite link'}));
 expect(screen.getByRole('button', {name: 'Link copied'})).toBeInTheDocument();

 const renew = screen.getByRole('button', {name: 'New invite link'});
 expect(renew).toHaveAttribute('data-slot', 'button');
 expect(renew).toHaveAccessibleDescription(/disconnects/i);
 renew.focus();
 fireEvent.click(renew);
 fireEvent.click(renew);
 expect(await screen.findByDisplayValue(/coop=invite2&role=guest/)).toBeInTheDocument();
 expect(screen.queryByDisplayValue(/coop=invite1/)).toBeNull();
 // The new link has not been copied yet, and a keyboard user keeps their place.
 expect(screen.getByRole('button', {name: 'Copy invite link'})).toBeInTheDocument();
 expect(screen.getByRole('button', {name: 'New invite link'})).toHaveFocus();
 expect(calls('POST', '/coop/rooms').map(([, options]) => JSON.parse(options.body))).toEqual(
  [{game_id: 'boxhead-2play'}, {game_id: 'boxhead-2play'}]);
 expect(calls('DELETE', '/coop/rooms/invite2')).toHaveLength(0);
 await waitFor(() => expect(handshakes()).toHaveLength(2));
 expect(screen.getByTitle('Boxhead game')).toBe(frame);
});

it('keeps the current invite link when a new one cannot be made', async () => {
 await hostBoxhead();
 const base = fetch.getMockImplementation();
 fetch.mockImplementation(async (url, options) => url.endsWith('/coop/rooms')
  ? {ok: false, status: 503, json: async () => ({detail: 'Co-op room limit reached'})} : base(url, options));
 fireEvent.click(screen.getByRole('button', {name: 'New invite link'}));
 expect(await screen.findByText('Co-op room limit reached')).toBeInTheDocument();
 expect(screen.getByDisplayValue(/coop=invite1&role=guest/)).toBeInTheDocument();
});

it('closes the hosted room on leaving the game, but keeps it when the drawer closes', async () => {
 await hostBoxhead();
 fireEvent.click(screen.getByRole('button', {name: 'Close'}));
 const closed = () => fetch.mock.calls.some(([url, options]) => url.endsWith('/coop/rooms/invite1') && options.method === 'DELETE');
 expect(closed()).toBe(false);
 fireEvent.click(screen.getByRole('button', {name: /All Games/}));
 await waitFor(() => expect(closed()).toBe(true));
});

it('hosts, replaces, and closes Boxhead co-op rooms on CoopRoomDO when rooms/ticket returns worker mode', async () => {
 const game = {id: 'boxhead-2play', title: 'Boxhead', kind: 'flash', coop: true};
 shared.bundle = {installed: true, games: [game]};
 const COOP_URL = 'https://arcade-rooms.cozycommons.dev/v1/coop/rooms';
 let rooms = 0;
 const base = fetch.getMockImplementation();
 fetch.mockImplementation(async (url, options = {}) => {
  if (url.endsWith('/sessions')) {
   return {ok: true, json: async () => ({...game, id: 'run-w1', game: game.id})};
  }
  if (url.endsWith('/rooms/ticket') && options.method === 'POST') {
   return {
    ok: true,
    json: async () => ({
     mode: 'worker',
     coop_url: COOP_URL,
     ticket: 'rt1.worker.sig',
     expires_at: Math.floor(Date.now() / 1000) + 1800,
     ice_servers: [{urls: ['stun:stun.cloudflare.com:3478']}],
    }),
   };
  }
  if (url === COOP_URL && options.method === 'POST') {
   const room = 'woroom' + ++rooms;
   return {ok: true, status: 200, json: async () => ({room, game_id: game.id, host_name: 'Alice', signals: 0})};
  }
  if (url.startsWith(COOP_URL + '/') && options.method === 'DELETE') {
   return {ok: true, status: 204, json: async () => ({})};
  }
  return base(url, options);
 });
 renderArcade('/arcade?game=boxhead-2play');
 fireEvent.click(await screen.findByRole('button', {name: 'Play'}));
 await screen.findByTitle('Boxhead game');
 fireEvent.click(screen.getByRole('button', {name: 'Host Co-op'}));
 fireEvent.click(screen.getByRole('button', {name: 'Open Co-op Room'}));
 expect(await screen.findByDisplayValue(/coop=woroom1&role=guest/)).toBeInTheDocument();

 // Never hit FastAPI /arcade/coop/rooms when worker mode is active.
 expect(fetch.mock.calls.some(([url]) => url.endsWith('/arcade/coop/rooms'))).toBe(false);
 const createCall = fetch.mock.calls.find(([url, opts]) => url === COOP_URL && opts?.method === 'POST');
 expect(createCall[1].headers.Authorization).toBe('Bearer rt1.worker.sig');

 // New invite link creates room 2 on Worker and deletes room 1 on Worker.
 fireEvent.click(screen.getByRole('button', {name: 'New invite link'}));
 expect(await screen.findByDisplayValue(/coop=woroom2&role=guest/)).toBeInTheDocument();
 await waitFor(() => expect(fetch.mock.calls.some(([url, opts]) =>
  url === `${COOP_URL}/woroom1` && opts?.method === 'DELETE' && opts?.headers?.Authorization === 'Bearer rt1.worker.sig'
 )).toBe(true));

 // Leaving game deletes room 2 on Worker.
 fireEvent.click(screen.getByRole('button', {name: /All Games/}));
 await waitFor(() => expect(fetch.mock.calls.some(([url, opts]) =>
  url === `${COOP_URL}/woroom2` && opts?.method === 'DELETE' && opts?.headers?.Authorization === 'Bearer rt1.worker.sig'
 )).toBe(true));
});

it('displays Mods & Previews recipes with TTL states and launches ready builds by pinned digest', async () => {
 const digest = 'a'.repeat(64);
 shared.bundle = {
  installed: true,
  can_install: false,
  games: [
   {id: 'armor-mayhem', title: 'Armor Mayhem', kind: 'flash', group: 'Classic Games'},
  ],
  recipes: [
   {recipe_id: '70ca7d9ba316a8ff', game_id: 'armor-mayhem', title: 'Instagib Pistol', channel: 'mod',
    status: 'ready', seconds_remaining: 5 * 86400, package_digest: digest},
   {recipe_id: 'db695b80401390ff', game_id: 'strike-force-heroes-2', title: 'Tactical Rifles', channel: 'preview',
    status: 'expired', seconds_remaining: 0, package_digest: null},
  ],
 };
 const base = fetch.getMockImplementation();
 fetch.mockImplementation(async (url, options = {}) => {
  if (url.endsWith('/sessions')) {
   return {ok: true, json: async () => ({id: 'mod-1', game: 'armor-mayhem', title: 'Armor Mayhem', kind: 'flash'})};
  }
  return base(url, options);
 });
 renderArcade('/arcade');
 expect(await screen.findByRole('heading', {name: 'Mods & Previews'})).toBeInTheDocument();
 expect(screen.getByText('Mod · 5d left')).toBeInTheDocument();
 expect(screen.getByText('Preview · Expired')).toBeInTheDocument();
 expect(screen.getByText('Build expired · recipe preserved')).toBeInTheDocument();
 fireEvent.click(screen.getByRole('button', {name: 'Play build'}));
 await screen.findByTitle('Armor Mayhem game');
 const sessionCall = fetch.mock.calls.find(([url, opts]) => url.endsWith('/sessions') && opts?.method === 'POST');
 expect(JSON.parse(sessionCall[1].body)).toEqual({game: 'armor-mayhem', version: digest});
});

it('renders package-provided game thumbnails and falls back to vector art on error', async () => {
 const assets = '/arcade/v/' + 'a'.repeat(64) + '/assets/classic/';
 const thumb = assets + 'strike-force-heroes-2/thumb.png';
 shared.bundle = {
  installed: true,
  can_install: false,
  games: [
   {id: 'armor-mayhem', title: 'Armor Mayhem', kind: 'flash', group: 'Classic Games', thumb_url: assets + 'armor-mayhem/thumb.png'},
   {id: 'strike-force-heroes-2', title: 'Strike Force Heroes 2', kind: 'flash', group: 'Classic Games', thumb_url: thumb},
  ],
 };
 await act(async () => { renderArcade('/arcade'); });
 const shelf = within(screen.getByRole('region', {name: 'Play now'}));
 const card = shelf.getByRole('link', {name: 'Strike Force Heroes 2'}).closest('li');
 const image = card.querySelector('img.arcade-mode-thumb');
 expect(image).toHaveAttribute('src', 'http://localhost:8000' + thumb);
 fireEvent.error(image);
 expect(image).not.toBeInTheDocument();
 expect(card.querySelector('svg.arcade-mode-art')).toBeInTheDocument();
 expect(shelf.getByRole('link', {name: 'Armor Mayhem'}).closest('li').querySelector('img.arcade-mode-thumb')).toBeInTheDocument();
});

const shellGames = [
 {id: 'sprint', title: 'Sprint', shell: true},
 {id: 'marathon', title: 'Marathon', shell: true},
 {id: 'battle', title: 'Battle', shell: true},
 {id: 'shell-practice', title: 'Practice in Blocks', shell: true},
 {id: 'practice', title: 'Practice'},
 {id: 'battle-practice', title: 'Battle Practice'},
];

it('puts one Tetris Friends card alongside the classics and launches the hub in one click', async () => {
 shared.bundle = {installed: true, games: [
  ...shellGames,
  {id: 'armor-mayhem', title: 'Armor Mayhem', kind: 'flash'},
  {id: 'boxhead-2play', title: 'Boxhead 2Play Rooms', kind: 'flash', coop: true},
  {id: 'strike-force-heroes-2', title: 'Strike Force Heroes 2', kind: 'flash'},
 ]};
 const base = fetch.getMockImplementation();
 fetch.mockImplementation(async (url, options) => url.endsWith('/sessions')
  ? {ok: true, json: async () => ({id: 'shell-hub', game: 'blocks-shell', shell_mode: '', title: 'Blocks and Friends'})}
  : base(url, options));
 renderArcade();
 const shelf = within(await screen.findByRole('region', {name: 'Play now'}));
 expect(shelf.getAllByRole('link', {name: /^(?!About )/}).map(link => link.getAttribute('href'))).toEqual(
  ['rstris', 'armor-mayhem', 'boxhead-2play', 'strike-force-heroes-2'].map(id => '/arcade?game=' + id));
 expect(shelf.getByText('2 player co-op')).toBeVisible();
 expect(screen.queryByRole('button', {name: /Play/})).toBeNull();
 fireEvent.click(shelf.getByRole('link', {name: 'Tetris Friends'}));
 await screen.findByTitle('Blocks and Friends game');
 expect(JSON.parse(fetch.mock.calls.find(([url]) => url.endsWith('/sessions'))[1].body)).toEqual({game: 'rstris'});
});

it('shows the shooter pad on touch devices once the classic frame accepts input', async () => {
 vi.stubGlobal('matchMedia', query => ({matches: query === '(pointer: coarse)'}));
 const game = {id: 'armor-mayhem', title: 'Armor Mayhem', kind: 'flash'};
 shared.bundle = {installed: true, games: [game]};
 const base = fetch.getMockImplementation();
 fetch.mockImplementation(async (url, options) => url.endsWith('/sessions')
  ? {ok: true, json: async () => ({...game, game: game.id, id: 'classic-1', input: {targets: {jump: {code: 'KeyW'}}}})}
  : base(url, options));
 renderArcade();
 fireEvent.click(await screen.findByRole('link', {name: game.title}));
 const frame = await screen.findByTitle('Armor Mayhem game');
 const post = vi.spyOn(frame.contentWindow, 'postMessage').mockImplementation(() => {});
 vi.spyOn(frame.contentWindow, 'focus').mockImplementation(() => {});
 expect(screen.queryByLabelText('Jump')).toBeNull();
 fireEvent(window, new MessageEvent('message', {
  origin: 'http://localhost:8000', source: frame.contentWindow, data: {type: 'arcade-input-ready'},
 }));
 fireEvent.pointerDown(await screen.findByLabelText('Jump'), {pointerId: 1, button: 0});
 expect(post).toHaveBeenCalledWith({type: 'arcade-touch', action: 'jump', down: true}, 'http://localhost:8000');
 fireEvent.click(screen.getByRole('button', {name: 'Hide buttons'}));
 expect(post).toHaveBeenCalledWith({type: 'arcade-touch', action: 'jump', down: false}, 'http://localhost:8000');
 expect(screen.queryByLabelText('Jump')).toBeNull();
 expect(frame.closest('.arcade-stage')).toHaveAttribute('data-shooter');
 expect(frame.closest('.arcade-stage')).not.toHaveAttribute('data-touch');
});

it('starts a classic from its card once, and leaves the player on its page', async () => {
 shared.bundle = {installed: true, games: [...shellGames, {id: 'armor-mayhem', title: 'Armor Mayhem', kind: 'flash'}]};
 const base = fetch.getMockImplementation();
 fetch.mockImplementation(async (url, options) => url.endsWith('/sessions')
  ? {ok: true, json: async () => ({id: 'classic-1', game: 'armor-mayhem', kind: 'flash', title: 'Armor Mayhem'})}
  : base(url, options));
 renderArcade();
 fireEvent.click(await screen.findByRole('link', {name: 'Armor Mayhem'}));
 await screen.findByTitle('Armor Mayhem game');
 const launches = fetch.mock.calls.filter(([url]) => url.endsWith('/sessions'));
 expect(launches.map(([, options]) => JSON.parse(options.body))).toEqual([{game: 'armor-mayhem'}]);
 fireEvent.click(screen.getByRole('button', {name: '← All Games'}));
 expect(await screen.findByRole('region', {name: 'Continue playing'})).toHaveTextContent('Armor Mayhem');
 expect(fetch.mock.calls.filter(([url]) => url.endsWith('/sessions'))).toHaveLength(1);
});

it('switches from one classic to another without going back to the lobby', async () => {
 shared.bundle = {installed: true, games: [...shellGames,
  {id: 'boxhead-2play', title: 'Boxhead 2Play Rooms', kind: 'flash'}, {id: 'armor-mayhem', title: 'Armor Mayhem', kind: 'flash'}]};
 const titles = {'boxhead-2play': 'Boxhead 2Play Rooms', 'armor-mayhem': 'Armor Mayhem'};
 const base = fetch.getMockImplementation();
 fetch.mockImplementation(async (url, options) => {
  if (!url.endsWith('/sessions')) return base(url, options);
  const {game} = JSON.parse(options.body);
  return {ok: true, json: async () => ({id: `launch-${game}`, game, kind: 'flash', title: titles[game]})};
 });
 renderArcade('/arcade?game=boxhead-2play');
 fireEvent.click(await screen.findByRole('button', {name: 'Play'}));
 await screen.findByTitle('Boxhead 2Play Rooms game');
 fireEvent.change(screen.getByRole('combobox', {name: 'Switch game'}), {target: {value: 'armor-mayhem'}});
 expect(await screen.findByTitle('Armor Mayhem game')).toBeInTheDocument();
 expect(fetch.mock.calls.filter(([url]) => url.endsWith('/sessions')).map(([, options]) => JSON.parse(options.body).game))
  .toEqual(['boxhead-2play', 'armor-mayhem']);
});
it('asks a guest to sign in for a friend\u2019s room, and keeps the invitation if they play alone', async () => {
 shared.session = null;
 fetch.mockImplementation(async url => ({ok: true, json: async () => url.endsWith('/guest/catalog')
  ? {installed: true, games: [{id: 'sprint', title: 'Sprint'}, {id: 'battle', title: 'Battle'}]}
  : {id: 'guest-1', game: 'battle', title: 'Battle'}}));
 let address;
 const Address = () => {address = useLocation(); return null;};
 render(<MemoryRouter initialEntries={['/arcade?game=battle&room=room-1.invite-1']}><Arcade /><Address /></MemoryRouter>);
 expect(await screen.findByText(/^Sign in to join /)).toBeInTheDocument();
 fireEvent.click(screen.getByRole('button', {name: 'Play as guest'}));
 await screen.findByTitle('Battle game');
 expect(new URLSearchParams(address.search).get('room')).toBe('room-1.invite-1');
});
it('relaunches Battle into a held room seat and asks the movie to rejoin it', async () => {
 shared.bundle = {installed: true, games: shellGames};
 const base = fetch.getMockImplementation();
 fetch.mockImplementation(async (url, options = {}) => url.endsWith('/rooms/held')
  ? {ok: true, json: async () => ({room: 'abcdefghijkl.' + 'x'.repeat(24)})}
  : url.endsWith('/sessions')
   ? {ok: true, json: async () => ({id: 'shell-rejoin', game: 'blocks-shell', shell_mode: 'battle', title: 'Blocks and Friends'})}
   : base(url, options));
 renderArcade();
 await screen.findByTitle('Blocks and Friends game');
 const launches = fetch.mock.calls.filter(([url]) => url.endsWith('/sessions'));
 expect(launches).toHaveLength(1);
 expect(JSON.parse(launches[0][1].body)).toEqual({game: 'battle', room: 'abcdefghijkl.' + 'x'.repeat(24), rejoin: true});
});

it.each([['Sprint','sprint'], ['Marathon','marathon'], ['Battle','battle'], ['Practice','shell-practice']])(
 'starts %s directly from the guest hub', async (name, id) => {
  shared.session = null;
  fetch.mockImplementation(async url => ({ok:true, json:async () => url.endsWith('/guest/catalog')
   ? {installed:true, games:shellGames} : {id:'guest', title:'Blocks and Friends', game:'blocks-shell'}}));
  renderArcade('/arcade?game=rstris');
  fireEvent.click(await screen.findByRole('button', {name: 'Play ' + name}));
  await screen.findByTitle('Blocks and Friends game');
  expect(fetch.mock.calls[1][0]).toMatch(/guest\/sessions$/);
  expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({game:id});
 });


it('renders Rstris cover thumb_url, unified portal header, and centered cabinet with live mode tabs', async () => {
 shared.bundle = {
  installed: true,
  can_install: false,
  games: [
   {id: 'sprint', title: 'Sprint', shell: true, thumb_url: '/arcade/v/' + 'b'.repeat(64) + '/assets/thumbs/sprint.png', card_url: '/arcade/v/' + 'b'.repeat(64) + '/assets/main/assets/images/modes/sprint_btn.png'},
   {id: 'marathon', title: 'Marathon', shell: true},
   {id: 'battle', title: 'Battle', shell: true},
   {id: 'shell-practice', title: 'Practice in Blocks', shell: true},
  ],
 };
 const base = fetch.getMockImplementation();
 fetch.mockImplementation(async (url, options = {}) => url.endsWith('/sessions')
  ? {ok: true, json: async () => ({id: 'shell-cab', game: 'blocks-shell', shell_mode: '', title: 'Blocks and Friends', rooms: {host: 'arcade-rooms.invalid', port: 443}})}
  : base(url, options));
 const {container} = renderArcade('/arcade?game=rstris');
 const play = await screen.findByRole('button', {name: 'Play Tetris Friends'});
 await waitFor(() => expect(play).toBeEnabled());
 expect(container.querySelector('img.arcade-mode-thumb')?.getAttribute('src')).toContain('/assets/thumbs/sprint.png');
 expect(container.querySelector('.portal-notris-sprite')).toBeInTheDocument();
 fireEvent.click(play);
 const iframe = await screen.findByTitle('Blocks and Friends game');
 expect(container.querySelector('main.arcade')).toHaveAttribute('data-shell-cabinet', 'true');
 expect(container.querySelector('.arcade-bar .portal-stick')).toBeInTheDocument();
 expect(container.querySelector('.arcade-layout')).toHaveAttribute('data-centered', 'true');
 expect(container.querySelector('.arcade-side')).toBeNull();
 const shellMode = (mode, origin = 'http://localhost:8000') => fireEvent(window, new MessageEvent('message',
  {origin, source: iframe.contentWindow, data: {type: 'arcade-shell-mode', mode}}));
 shellMode('marathon');
 expect(screen.getByRole('button', {name: /^Marathon/})).toHaveClass('active');
 shellMode('practice', 'http://evil.test');
 shellMode('settings');
 expect(screen.getByRole('button', {name: /^Marathon/})).toHaveClass('active');
 shellMode('room');
 expect(screen.getByRole('button', {name: /^2P Room/})).toHaveClass('active');
 const postMessage = vi.fn();
 Object.defineProperty(iframe, 'contentWindow', {value: {postMessage, focus: vi.fn()}, configurable: true});
 fireEvent.click(screen.getByRole('button', {name: /Battle/}));
 expect(postMessage).toHaveBeenCalledWith({type: 'arcade-shell-go', target: 'battle'}, 'http://localhost:8000');
 expect(container.querySelector('main.arcade')).toHaveAttribute('data-theme', 'dark');
 fireEvent.click(screen.getByRole('button', {name: 'Light'}));
 expect(container.querySelector('main.arcade')).toHaveAttribute('data-theme', 'light');
 fireEvent.click(screen.getByRole('button', {name: 'Dark'}));
 expect(container.querySelector('main.arcade')).toHaveAttribute('data-theme', 'dark');
});

function mockLeaderboardEndpoints() {
 shared.bundle = {installed: true, games: shellGames};
 const base = fetch.getMockImplementation();
 fetch.mockImplementation(async (url, options = {}) => url.includes('/arcade/leaderboards')
  ? {ok: true, json: async () => ({scope: 'everyone', size: 10, boards: {sprint: [], marathon: [], battle: []}})}
  : url.endsWith('/arcade/head-to-head') ? {ok: true, json: async () => ({rivals: []})} : base(url, options));
}

it('shows all mode leaderboards and head-to-head on the Tetris Friends lobby when signed in', async () => {
 mockLeaderboardEndpoints();
 renderArcade('/arcade?game=rstris');
 for (const mode of ['Sprint', 'Marathon', 'Battle']) {
  expect(await screen.findByRole('region', {name: mode + ' leaderboard'})).toBeVisible();
 }
 expect(await screen.findByRole('region', {name: 'Head-to-head'})).toBeVisible();
});

it('scopes the leaderboard to the selected Tetris Friends mode', async () => {
 mockLeaderboardEndpoints();
 renderArcade('/arcade?game=marathon');
 expect(await screen.findByRole('region', {name: 'Marathon leaderboard'})).toBeVisible();
 expect(screen.queryByRole('region', {name: 'Sprint leaderboard'})).toBeNull();
});

it('hides leaderboards and skips leaderboard fetches for a guest player', async () => {
 shared.session = null;
 fetch.mockImplementation(async url => ({ok: true, json: async () => url.endsWith('/guest/catalog')
  ? {installed: true, games: shellGames} : {}}));
 renderArcade('/arcade?game=rstris');
 await screen.findByRole('button', {name: 'Play Sprint'});
 expect(screen.queryByRole('region', {name: /leaderboard/})).toBeNull();
 expect(fetch.mock.calls.some(([url]) => url.includes('leaderboards'))).toBe(false);
});

it('does not show the focus-loss overlay while on-screen touch controls are active', async () => {
 const base = fetch.getMockImplementation();
 fetch.mockImplementation(async (url, options = {}) => url.endsWith('/sessions')
  ? {ok: true, json: async () => ({id: 'launch-touch-away', frame: 'http://localhost:8000/arcade/frame',
    input: {targets: {left: {code: 'ArrowLeft'}, hard: {code: 'Space'}}}})}
  : base(url, options));
 renderArcade();
 fireEvent.click(await screen.findByRole('button', {name: 'Play'}));
 const frame = await screen.findByTitle('Sprint game');
 vi.spyOn(frame.contentWindow, 'focus').mockImplementation(() => {});
 vi.spyOn(frame.contentWindow, 'postMessage').mockImplementation(() => {});
 fireEvent.click(await screen.findByRole('button', {name: 'Touch controls'}));
 await act(async () => window.dispatchEvent(new MessageEvent('message', {
  origin: 'http://localhost:8000', source: frame.contentWindow, data: {type: 'arcade-input-ready'}
 })));
 expect(await screen.findByRole('group', {name: 'On-screen controls'})).toBeVisible();
 const outside = screen.getByRole('button', {name: 'Touch controls'});
 outside.focus();
 await act(async () => {
  window.dispatchEvent(new Event('focus'));
  await new Promise(resolve => setTimeout(resolve, 20));
 });
 expect(screen.queryByRole('button', {name: /Click to keep playing/})).toBeNull();
});

function mockHostedWorldLaunch(launchResponse) {
 shared.bundle = {
  installed: true,
  can_install: false,
  games: [{id: 'sprint', title: 'Sprint', shell: true}],
 };
 const base = fetch.getMockImplementation();
 fetch.mockImplementation(async (url, options = {}) => {
  if (url.endsWith('/arcade/external')) {
   return {ok: true, json: async () => ({services: [{id: 'sample-world', title: 'Sample World', group: 'Hosted Worlds', sso_enabled: true}]})};
  }
  if (url.endsWith('/arcade/external/sample-world/launch')) return launchResponse;
  return base(url, options);
 });
 const launchTab = {opener: window, location: {replace: vi.fn()}, close: vi.fn()};
 const openSpy = vi.spyOn(window, 'open').mockReturnValue(launchTab);
 return {launchTab, openSpy};
}

it('launches a hosted world with POST in exactly one new tab', async () => {
 const {launchTab, openSpy} = mockHostedWorldLaunch({ok: true, json: async () => ({url: 'https://world.example.test/auth/cozy?ticket=abc'})});
 renderArcade('/arcade');
 const here = window.location.href;
 fireEvent.click(await screen.findByRole('button', {name: 'Sample World'}));
 await waitFor(() => expect(launchTab.location.replace).toHaveBeenCalledWith('https://world.example.test/auth/cozy?ticket=abc'));
 expect(launchTab.location.replace).toHaveBeenCalledTimes(1);
 expect(openSpy).toHaveBeenCalledTimes(1);
 expect(launchTab.opener).toBeNull();
 expect(launchTab.close).not.toHaveBeenCalled();
 expect(window.location.href).toBe(here);
 const launchCall = fetch.mock.calls.find(([url]) => url.endsWith('/arcade/external/sample-world/launch'));
 expect(launchCall?.[1]?.method).toBe('POST');
});

it('closes the new tab when a hosted world cannot launch', async () => {
 const {launchTab} = mockHostedWorldLaunch({ok: false, status: 503, json: async () => ({detail: 'World is offline.'})});
 renderArcade('/arcade');
 fireEvent.click(await screen.findByRole('button', {name: 'Sample World'}));
 await waitFor(() => expect(launchTab.close).toHaveBeenCalledTimes(1));
 expect(launchTab.location.replace).not.toHaveBeenCalled();
});

it('falls back to viewport-fill immersive fullscreen when native fullscreen is unavailable (iPhone Safari)', async () => {
 Object.defineProperty(document, 'fullscreenEnabled', {configurable: true, value: false});
 try {
  renderArcade();
  fireEvent.click(await screen.findByRole('button', {name: 'Play'}));
  const button = await screen.findByRole('button', {name: 'Fullscreen'});
  const stage = screen.getByTitle('Sprint game').closest('.arcade-stage');
  expect(stage).not.toHaveAttribute('data-immersive');
  fireEvent.click(button);
  expect(stage).toHaveAttribute('data-immersive', 'true');
  expect(document.body.style.overflow).toBe('hidden');
  fireEvent.click(screen.getByRole('button', {name: 'Exit fullscreen'}));
  expect(stage).not.toHaveAttribute('data-immersive');
  expect(document.body.style.overflow).toBe('');
 } finally {
  delete document.fullscreenEnabled;
 }
});

it('auto-enters full-height portrait immersive mode and configures iOS PWA head tags in standalone mode', async () => {
 const iconEl = document.createElement('link');
 iconEl.rel = 'apple-touch-icon';
 iconEl.href = '/apple-touch-icon.png';
 const statusEl = document.createElement('meta');
 statusEl.name = 'apple-mobile-web-app-status-bar-style';
 statusEl.content = 'default';
 const titleEl = document.createElement('meta');
 titleEl.name = 'apple-mobile-web-app-title';
 titleEl.content = 'Cozy Commons';
 document.head.append(iconEl, statusEl, titleEl);

 Object.defineProperty(navigator, 'standalone', {configurable: true, value: true});
 shared.bundle = {
  installed: true,
  can_install: false,
  games: [{id: 'sprint', title: 'Sprint', shell: true}],
 };
 const base = fetch.getMockImplementation();
 fetch.mockImplementation(async (url, options = {}) => url.endsWith('/sessions')
  ? {ok: true, json: async () => ({id: 'launch-ios', game: 'blocks-shell', title: 'Tetris Friends'})}
  : base(url, options));

 try {
  const view = renderArcade('/arcade?game=rstris');
  expect(iconEl.getAttribute('href')).toBe('/arcade-icon.png');
  expect(statusEl.getAttribute('content')).toBe('black-translucent');
  expect(titleEl.getAttribute('content')).toBe('Cozy Arcade');

  fireEvent.click(await screen.findByRole('button', {name: 'Play Tetris Friends'}));
  const frame = await screen.findByTitle('Tetris Friends game');
  const stage = frame.closest('.arcade-stage');
  await waitFor(() => expect(stage).toHaveAttribute('data-immersive', 'true'));
  expect(stage).toHaveAttribute('data-portrait-fill', 'true');
  expect(screen.getByRole('button', {name: '← Games'})).toBeInTheDocument();
  expect(screen.queryByRole('button', {name: 'Exit fullscreen'})).toBeNull();

  fireEvent.click(screen.getByRole('button', {name: '← Games'}));
  await waitFor(() => expect(screen.queryByTitle('Tetris Friends game')).not.toBeInTheDocument());

  view.unmount();
  expect(iconEl.getAttribute('href')).toBe('/apple-touch-icon.png');
  expect(statusEl.getAttribute('content')).toBe('default');
  expect(titleEl.getAttribute('content')).toBe('Cozy Commons');
 } finally {
  delete navigator.standalone;
  iconEl.remove();
  statusEl.remove();
  titleEl.remove();
 }
});

it('pins the staged catalog and launch while Exit preview keeps the game', async () => {
 const version = 'a'.repeat(64);
 const answer = fetch.getMockImplementation();
 fetch.mockImplementation((url, options) => url.endsWith('/arcade/package?v=' + version)
  ? Promise.resolve({ok: true, json: async () => ({...shared.bundle, version, staged: true, preview_digest: version})})
  : answer(url, options));
 renderArcade('/arcade?game=sprint&v=' + version);
 expect(await screen.findByText('aaaaaaaa')).toBeVisible();
 expect(screen.getByRole('link', {name: 'Exit preview'})).toHaveAttribute('href', '/arcade?game=sprint');
 expect(screen.getByRole('link', {name: 'All games'})).toHaveAttribute('href', '/arcade?v=' + version);
 fireEvent.click(await screen.findByRole('button', {name: 'Play'}));
 await screen.findByTitle('Sprint game');
 const call = fetch.mock.calls.find(([url]) => url.endsWith('/arcade/sessions'));
 expect(JSON.parse(call[1].body)).toMatchObject({game: 'sprint', version});
});

it('offers a way back to live games when preview access is refused', async () => {
 const base = fetch.getMockImplementation();
 fetch.mockImplementation((url, options) => url.includes('/package?v=')
  ? Promise.resolve({ok: false, status: 403, json: async () => ({detail: 'Admin only'})})
  : base(url, options));
 renderArcade('/arcade?game=sprint&v=' + 'a'.repeat(64));
 const exit = await screen.findByRole('link', {name: 'Exit preview'});
 expect(exit).toHaveAttribute('href', '/arcade?game=sprint');
 expect(exit.closest('aside')).not.toHaveClass('commons-theme');
});

it('traps gamepad focus inside cabinet drawers and dismisses the refocus overlay on any gamepad A or Start', async () => {
 const rafQueue = [];
 let nowMs = 1000;
 let pads = [{index: 0, id: 'Pad 1', connected: true, buttons: Array.from({length: 16}, () => ({pressed: false, value: 0})), axes: [0, 0, 0, 0]}];
 const origGetGamepads = navigator.getGamepads;
 Object.defineProperty(navigator, 'getGamepads', {configurable: true, value: () => pads});
 const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => { rafQueue.push(cb); return rafQueue.length; });
 const cafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
 const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
 const makePad = (index, pressed = {}) => ({
  index, id: `Pad ${index + 1}`, connected: true,
  buttons: Array.from({length: 16}, (_, i) => ({pressed: Boolean(pressed[i]), value: pressed[i] ? 1 : 0})),
  axes: [0, 0, 0, 0],
 });
 const step = (dt = 200) => {
  nowMs += dt;
  const queued = rafQueue.splice(0, rafQueue.length);
  act(() => { for (const cb of queued) cb(nowMs); });
 };
 try {
  renderArcade();
  const settingsBtn = await screen.findByRole('button', {name: 'Settings'});
  fireEvent.click(settingsBtn);
  const drawer = document.querySelector('.arcade-drawer');
  expect(drawer).toBeTruthy();

  // D-pad Down stays inside the drawer, and B closes it and restores focus to Settings toggle.
  pads = [makePad(0, {13: true})];
  step(200);
  expect(drawer.contains(document.activeElement)).toBe(true);
  pads = [makePad(0, {1: true})];
  step(50);
  expect(document.querySelector('.arcade-drawer')).toBeNull();
  expect(settingsBtn).toHaveFocus();

  // Start the game and trigger the refocus overlay while a header button holds focus.
  pads = [makePad(0), null, makePad(2)];
  fireEvent.click(await screen.findByRole('button', {name: 'Play'}));
  const frame = await screen.findByTitle('Sprint game');
  const focusGame = vi.spyOn(frame.contentWindow, 'focus').mockImplementation(() => {});
  fireEvent(window, new MessageEvent('message', {origin: 'http://localhost:8000', source: frame.contentWindow, data: {type: 'arcade-input-ready'}}));
  await waitFor(() => expect(focusGame).toHaveBeenCalled());
  const modesBtn = screen.getByRole('button', {name: '← Modes'});
  // The overlay shows just before its controller polling starts, which marks the page.
  delete document.documentElement.dataset.couch;
  modesBtn.focus();
  await screen.findByRole('button', {name: /Click to keep playing/});
  await waitFor(() => expect(document.documentElement.dataset.couch).toBe('true'));
  focusGame.mockClear();

  // Pad 2 (slot 3, not Pad 0) presses A -> dismisses refocus overlay & focuses game without clicking ← Modes!
  step(50);
  pads = [makePad(0), null, makePad(2, {0: true})];
  step(50);
  expect(focusGame).toHaveBeenCalled();
  expect(document.activeElement).toBe(frame);
  expect(screen.getByTitle('Sprint game')).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByRole('button', {name: /Click to keep playing/})).not.toBeInTheDocument());
 } finally {
  rafSpy.mockRestore();
  cafSpy.mockRestore();
  perfSpy.mockRestore();
  Object.defineProperty(navigator, 'getGamepads', {configurable: true, value: origGetGamepads});
 }
});
