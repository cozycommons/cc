import React from 'react';
import { createRoot } from 'react-dom/client';
import { initCanvasFrameRuntime, parseCanvasParams } from '@cozy/canvas/runtime.js';
import WorkoutApp from '../../../../workout/frontend/src/workout/App.jsx';
import { workoutCanvasUser } from '../../../../workout/frontend/src/workout/workout.canvas.js';
import '../../../../workout/frontend/src/index.css';

const params = parseCanvasParams();
const root = createRoot(document.getElementById('root'));
if (params?.screenId === 'workout.app' && ['workout.signed-in', 'workout.signed-out'].includes(params.fixtureId)
    && initCanvasFrameRuntime({ fixtureOnly: true })) {
  const user = params.fixtureId === 'workout.signed-in' ? workoutCanvasUser : null;
  root.render(<WorkoutApp user={user} initialBootstrap={{ active: null }} />);
} else {
  root.render(<p>Open a Workout artboard from Canvas to see the preview.</p>);
}
