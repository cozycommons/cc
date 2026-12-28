import React from 'react';
import { mountWithCanvas } from '@cozy/canvas/mount';
import { registerWorkoutTools } from './workout/webmcp';
import { createRoot } from 'react-dom/client';
import WorkoutApp from './workout/App';
import './index.css';
import { api, subscribeAuthFailure } from './api';
import { getWorkoutAccount, setWorkoutAccount } from './workout/account';
import { isAccountEpoch } from './workout/queryCache';
import { invalidateProfileDependentQueries, primeBootstrapData } from './workout/api';
import {
  getWorkoutProfileSettings, normalizeBackendWorkoutProfileSettings, replaceWorkoutProfileSettings,
  sameWorkoutProfileSettings,
} from './workout/store';
const container = document.getElementById('root');

void mountWithCanvas({
  root: container,
  loadCanvas: () => import('./workout/workout.canvas.js'),
  renderApp: () => {
    registerWorkoutTools();
    const root = createRoot(container);
    root.render(<WorkoutApp user={null} authLoading />);

    subscribeAuthFailure(({ accountId, epoch }) => {
      if (!accountId || getWorkoutAccount() !== accountId || !isAccountEpoch(accountId, epoch)) return;
      setWorkoutAccount(null);
      root.render(<WorkoutApp user={null} />);
    });

    async function startWorkout() {
      try {
        const bootstrap = await api.get('/workout/bootstrap').catch(error => {
          if (error.status === 404 && !error.isAuthError) return api.get('/workout/health');
          throw error;
        });
        const id = typeof bootstrap?.user_id === 'string' ? bootstrap.user_id.trim() : '';
        if (!id) throw new Error('Missing workout account');
        setWorkoutAccount(id);
        primeBootstrapData(id, bootstrap);
        if (bootstrap.settings) {
          const previous = getWorkoutProfileSettings();
          const settings = replaceWorkoutProfileSettings(normalizeBackendWorkoutProfileSettings(bootstrap.settings));
          if (!sameWorkoutProfileSettings(previous, settings)) invalidateProfileDependentQueries(id);
        }
        root.render(<WorkoutApp key={id} user={{ id }} initialBootstrap={bootstrap} />);
      } catch {
        setWorkoutAccount(null);
        root.render(<WorkoutApp user={null} />);
      }
    }

    void startWorkout();
  },
});
