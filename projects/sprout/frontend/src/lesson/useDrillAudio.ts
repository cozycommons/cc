import { useCallback, useEffect, useRef, useState } from "react";
import { fetchFridgeBlob } from "../watch/fridgeBlob";

export function useDrillAudio(libraryId: string) {
  const player = useRef<HTMLAudioElement | null>(null);
  const files = useRef(new Map<string, Promise<string>>());
  const leaving = useRef(new AbortController());
  const turn = useRef(0);
  const [playing, setPlaying] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const loaded = new Map<string, Promise<string>>();
    leaving.current = controller;
    files.current = loaded;
    return () => {
      turn.current += 1;
      controller.abort();
      player.current?.pause();
      for (const file of loaded.values()) file.then(URL.revokeObjectURL, () => undefined);
    };
  }, [libraryId]);

  const load = useCallback(
    (path: string) => {
      const held = files.current.get(path);
      if (held) return held;
      const loaded = files.current;
      const file = fetchFridgeBlob(libraryId, path, leaving.current.signal).then((blob) => URL.createObjectURL(blob));
      loaded.set(path, file);
      file.catch(() => loaded.delete(path));
      return file;
    },
    [libraryId],
  );

  const stop = useCallback(() => {
    turn.current += 1;
    player.current?.pause();
    setPlaying(null);
  }, []);

  const play = useCallback(
    async (path: string, rate = 1) => {
      stop();
      const mine = turn.current;
      const audio = (player.current ??= new Audio());
      setPlaying(path);
      setProblem(null);
      try {
        const url = await load(path);
        if (turn.current !== mine) return;
        audio.src = url;
        audio.playbackRate = rate;
        audio.onended = () => {
          if (turn.current === mine) setPlaying(null);
        };
        await audio.play();
      } catch (error) {
        if (turn.current !== mine) return;
        setPlaying(null);
        const blocked = error instanceof DOMException && error.name === "NotAllowedError";
        if (!blocked) setProblem("The recording did not load. Tap play to try again.");
      }
    },
    [load, stop],
  );

  return { load, play, stop, playing, problem };
}
