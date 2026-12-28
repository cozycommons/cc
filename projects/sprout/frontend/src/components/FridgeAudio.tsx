import { useRef } from "react";
import { useNativePlayback, type NativeTrack } from "../nativePlayback";

interface FridgeAudioProps extends Pick<NativeTrack, "id" | "title" | "artist" | "onRemote" | "startNow"> {
  src: string;
  onError: () => void;
}

export function FridgeAudio({ src, onError, ...track }: FridgeAudioProps) {
  const audioRef = useRef<HTMLAudioElement>(null);
  useNativePlayback(audioRef, { ...track, kind: "episode" });
  return (
    <audio
      ref={audioRef}
      className="sp-fridge-audio"
      src={src}
      controls
      crossOrigin="anonymous"
      preload="metadata"
      onError={onError}
      data-testid="sprout-fridge-audio"
    />
  );
}
