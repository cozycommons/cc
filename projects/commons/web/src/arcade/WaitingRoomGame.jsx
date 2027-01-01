import React, {useEffect, useRef} from 'react';
import {mountToy} from '../../../backend/arcade/game_web/cozy-toy.mjs';

// The same meadow that `cozy-load.js` shows in a game's own page.
export default function WaitingRoomGame({muted = false}) {
  const place = useRef(null);
  const toy = useRef(null);
  useEffect(() => {
    toy.current = mountToy(place.current);
    return () => toy.current.destroy();
  }, []);
  useEffect(() => toy.current.mute(muted), [muted]);
  return <section ref={place} className="cozy-toy" aria-label="Play while you wait" tabIndex={0} />;
}
