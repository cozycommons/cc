import { useState } from 'react';
import { Button } from '@/components/ui/button';
import './studio.css';

export default function StudioControls({ engine, rooms, onFocus, hidden }) {
  const [full, setFull] = useState(false);
  const preset = (id) => engine.current?.setCameraPreset(id);
  function toggle() {
    engine.current?.setCutaway(full ? 'auto' : 'full');
    setFull(!full);
  }
  return (
    <div className="studio-controls" role="group" aria-label="3D camera" hidden={hidden}>
      <Button variant="ghost" size="sm" onClick={() => preset('overview')} title="Overview (1)">Overview</Button>
      <Button variant="ghost" size="sm" onClick={() => preset('top')} title="Top (2)">Top</Button>
      <Button variant="ghost" size="sm" onClick={() => engine.current?.fitBounds()} title="Fit (F)">Fit</Button>
      {rooms.length > 0 && <select aria-label="Focus room" value="" onChange={(event) => preset(event.target.value)}>
        <option value="" disabled>Rooms</option>
        {rooms.map((room) => <option key={room.id} value={room.id}>{room.name}</option>)}
      </select>}
      <Button variant="ghost" size="sm" onClick={toggle} aria-pressed={full}
        title={full ? 'Automatically lower camera-facing walls' : 'Show all walls at full height'}>
        Walls: {full ? 'Full' : 'Auto'}
      </Button>
      {onFocus && <Button variant="ghost" size="sm" onClick={onFocus}>Focus selected</Button>}
    </div>
  );
}
