import React from 'react';
import CanvasHost from '@cozy/canvas/CanvasHost.jsx';
import { DiceCanvasProject } from '../dice/dice.canvas.js';

export default function CanvasEntry() {
  return <CanvasHost projects={[DiceCanvasProject]} />;
}
