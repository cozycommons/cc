import {useState} from 'react';

// The picture answers 404 until the player has dressed a character.
export default function PlayerCharacter({url, size, priority = false, children}) {
  const [missing, setMissing] = useState(null);
  if (!url || missing === url) return children;
  return <img className="player-character" src={url} alt="" width={size} height={size}
    {...(priority ? {loading: 'eager', fetchPriority: 'high'} : {loading: 'lazy'})}
    decoding="async"
    onError={() => setMissing(url)} />;
}
