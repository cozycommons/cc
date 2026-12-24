const LEAD_MS = 30;
const TAIL_MS = 60;

export interface Snippet {
  url: string;
  fromMs?: number;
  toMs?: number;
  rate?: number;
}

export function createSnippetPlayer() {
  let audio: HTMLAudioElement | null = null;
  let frame = 0;
  let turn = 0;

  function stop() {
    turn += 1;
    cancelAnimationFrame(frame);
    audio?.pause();
  }

  async function play({ url, fromMs = 0, toMs, rate = 1 }: Snippet): Promise<void> {
    stop();
    const current = turn;
    const player = (audio ??= new Audio());
    const from = Math.max(0, fromMs - LEAD_MS) / 1000;
    if (player.getAttribute("src") !== url) player.src = url;
    player.defaultPlaybackRate = rate;
    player.playbackRate = rate;
    player.currentTime = from;
    if (player.readyState < HTMLMediaElement.HAVE_METADATA) {
      player.addEventListener("loadedmetadata", () => { if (turn === current) player.currentTime = from; }, { once: true });
    }
    if (toMs !== undefined) {
      const until = (toMs + TAIL_MS) / 1000;
      const watch = () => {
        if (player.ended) return;
        if (player.currentTime >= until) player.pause();
        else frame = requestAnimationFrame(watch);
      };
      frame = requestAnimationFrame(watch);
    }
    try {
      await player.play();
    } catch (error) {
      if (turn === current) throw error;
    }
  }

  return { play, stop };
}
