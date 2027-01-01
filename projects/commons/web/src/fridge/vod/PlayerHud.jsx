import React, { useEffect, useState } from 'react';
import {
  Bookmark,
  Captions,
  FastForward,
  Gauge,
  Pause,
  Play,
  RectangleHorizontal,
  Rewind,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
} from 'lucide-react';

const HUD_DURATION_MS = 1100;

const ICONS = {
  play: Play,
  pause: Pause,
  rewind: Rewind,
  forward: FastForward,
  volume: Volume2,
  mute: VolumeX,
  speed: Gauge,
  captions: Captions,
  bookmark: Bookmark,
  theater: RectangleHorizontal,
  prev: SkipBack,
  next: SkipForward,
};

const PlayerHud = React.memo(function PlayerHud({ event, durationMs = HUD_DURATION_MS }) {
  const [visible, setVisible] = useState(false);

  const eventId = event?.id ?? null;

  useEffect(() => {
    if (eventId === null) {
      setVisible(false);
      return undefined;
    }
    setVisible(true);
    const timer = setTimeout(() => setVisible(false), durationMs);
    return () => clearTimeout(timer);
  }, [eventId, durationMs]);

  if (!visible || !event?.label) return null;

  const Icon = event.icon ? ICONS[event.icon] : null;

  return (
    <div className="fridge-hud" aria-hidden="true" data-testid="player-hud">
      <div className="fridge-hud__pill">
        {Icon && <Icon className="fridge-hud__icon" aria-hidden="true" />}
        <span className="fridge-hud__label">{event.label}</span>
        {event.detail && <span className="fridge-hud__detail">{event.detail}</span>}
      </div>
    </div>
  );
});

export default PlayerHud;
