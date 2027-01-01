import { setWorkoutAccount } from '../../src/workout/account';
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Button } from '@ui-sdk/react/button';
import WorkoutApp from '../../src/workout/App';
import ActiveWorkoutFlow from '../../src/workout/ActiveWorkoutFlow';
import { peek, prime } from '../../src/workout/queryCache';
import { MOCK_SESSION } from '../../src/workout/constants';
import { createAgent } from '@ui-sdk/react/agent';
import { registerWorkoutTools } from '../../src/workout/webmcp';
import { FinishWorkoutModal, AddExerciseModal } from '../../src/workout/components/ActiveWorkoutScreen';
import { ExerciseLibrarySearch } from '../../src/workout/ExerciseLibrary';
import { ExerciseOptionsMenu } from '../../src/workout/components/ExerciseBlock';
import '../../src/index.css';
import '../../src/workout/workout-theme.css';
window.pilotAgent = createAgent({allow:step=>!step.confirm || window.pilotAllow===true});
registerWorkoutTools();
function Harness() {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState([]);
  const [action, setAction] = useState('');
  const [finishing, setFinishing] = useState(false);
  const [finishResult, setFinishResult] = useState('');
  const [libraryQuery, setLibraryQuery] = useState('');
  return <main className="jk-workout" style={{padding:24}}>
    <Button id="add-workout-exercise" onClick={() => setOpen(true)}>Add exercise</Button>
    <ExerciseOptionsMenu exerciseName="Bench Press" options={{canMoveUp:false,canMoveDown:true,canDelete:true,onMoveUp:()=>setAction('up'),onMoveDown:()=>setAction('down'),onDelete:()=>setAction('delete'),onAddSet:()=>setAction('add')}} />
    <Button id="finish-workout" onClick={()=>setFinishing(true)}>Review workout completion</Button>
    <FinishWorkoutModal open={finishing} onSave={()=>{setFinishResult("saved");setFinishing(false);}} onDiscard={()=>{setFinishResult("discarded");setFinishing(false);}} onKeepGoing={()=>setFinishing(false)} />
    <output aria-label="Finish result">{finishResult}</output>
    <ExerciseLibrarySearch value={libraryQuery} onValueChange={setLibraryQuery} />
    <output aria-label="Library search value">{libraryQuery}</output>
    <output aria-label="Last action">{action}</output>
    <output aria-label="Selected exercises">{selected.join(',')}</output>
    <AddExerciseModal open={open} excludedExerciseIds={new Set(selected)} onClose={()=>setOpen(false)} onSelect={exercise=>{setSelected([...selected,exercise.id]);setOpen(false);}} />
  </main>;
}
const fixtureUser = { id: '00000000-0000-4000-8000-000000000001' };
setWorkoutAccount(fixtureUser.id);
if (new URLSearchParams(location.search).has('calendarCache')) {
  window.evictCalendarMarkers = key => {
    const before = peek(fixtureUser.id, key).hasData;
    for (let month = 1; month <= 12; month++) {
      prime(fixtureUser.id, `calendarMonth:2020-${String(month).padStart(2, '0')}`, { days: [] });
    }
    return { before, after: peek(fixtureUser.id, key).hasData };
  };
}
createRoot(document.getElementById('root')).render(new URLSearchParams(location.search).has('app') ? <WorkoutApp user={fixtureUser} /> : new URLSearchParams(location.search).has('activeSession') ? <main className="jk-workout"><ActiveWorkoutFlow session={MOCK_SESSION} onExit={() => {}} /></main> : <Harness />);
