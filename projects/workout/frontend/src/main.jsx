import React from 'react';
import { createRoot } from 'react-dom/client';
import WorkoutApp from './workout/App';
import './index.css';
import { api } from './api';
import { setWorkoutAccount } from './workout/account';
import { installMobileZoomGuards } from './mobileZoom';
installMobileZoomGuards();
const root = createRoot(document.getElementById('root'));
root.render(<WorkoutApp user={null} authLoading />);

async function startWorkout() {
  try {
    const { user_id: id } = await api.get('/workout/health');
    if (typeof id !== 'string' || !id) throw new Error('Missing workout account');
    setWorkoutAccount(id);
    root.render(<WorkoutApp key={id} user={{ id }} />);
  } catch {
    root.render(<WorkoutApp user={null} />);
  }
}

void startWorkout();
