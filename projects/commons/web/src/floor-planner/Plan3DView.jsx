import { useEffect, useRef, useState } from 'react';
import StudioControls from '@cozy/apartment-3d/StudioControls.jsx';
import { Button } from '@/components/ui/button';

export default function Plan3DView({ scene, selectedId, onSelect, onBack }) {
  const container = useRef(null);
  const engine = useRef(null);
  const props = useRef(null);
  props.current = { scene, selectedId, onSelect };
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState('loading');
  const [rooms, setRooms] = useState([]);

  useEffect(() => {
    let active = true;
    import('./plan3DScene.js').then(({ mountPlan3D }) => {
      if (!active) return;
      engine.current = mountPlan3D(container.current, props.current, {
        onSelect: (id) => props.current.onSelect?.(id),
        onRooms: setRooms,
        onContextLost: () => setStatus('lost'),
        onContextRestored: () => setStatus('ready'),
      });
      setStatus('ready');
    }).catch(() => {
      if (active) setStatus('unavailable');
    });
    return () => {
      active = false;
      engine.current?.dispose();
      engine.current = null;
    };
  }, [attempt]);

  useEffect(() => { engine.current?.update({ scene, selectedId }); }, [scene, selectedId]);
  return (
    <section className="fp-model" aria-label="3D plan viewer">
      <div ref={container} className="fp-model-canvas" tabIndex={0} role="region"
        aria-label="3D plan. Drag or use arrow keys to orbit. Scroll or use plus and minus to zoom. Press F to fit." />
      {(status === 'ready' || status === 'lost') && (
        <StudioControls Button={Button} engine={engine} rooms={rooms} hidden={status === 'lost'}
          onFocus={selectedId ? () => engine.current?.focusSelected() : null} />
      )}
      {status !== 'ready' && (
        <div role="status" className="fp-model-status">
          {status === 'loading' ? 'Building 3D plan…' : <>
            <p>{status === 'lost' ? '3D rendering was interrupted.' : '3D rendering is unavailable.'}</p>
            <Button size="sm" onClick={() => { setStatus('loading'); setAttempt((n) => n + 1); }}>Retry</Button>
            <Button variant="ghost" size="sm" onClick={onBack}>Back to 2D plan</Button>
          </>}
        </div>
      )}
    </section>
  );
}
