import { createAgent, registerTools } from '@ui-sdk/react/agent';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import './style.css';

if ('modelContext' in document) registerTools(createAgent(), { allow: (step) => !step.confirm || window.confirm(step.confirm) });
const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
