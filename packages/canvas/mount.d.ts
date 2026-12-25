import type { Project } from './index.d.ts';

export function mountWithCanvas(options: {
  root?: HTMLElement | null;
  renderApp: () => void;
  loadCanvas: () => Promise<{ default?: Project; canvasProject?: Project; [key: string]: unknown }>;
}): Promise<void>;
