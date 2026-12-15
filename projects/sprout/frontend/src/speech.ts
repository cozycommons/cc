export type SpeechLane = "cantonese" | "mandarin";

let activeAudio: HTMLAudioElement | null = null;

export function speechSupported(): boolean {
  return typeof window !== "undefined" && "speechSynthesis" in window && "SpeechSynthesisUtterance" in window;
}

export function stopSpeaking(): void {
  if (activeAudio) {
    activeAudio.pause();
    activeAudio.currentTime = 0;
    activeAudio = null;
  }
  if (!speechSupported()) return;
  window.speechSynthesis.cancel();
}

export function speakPhrase(text: string, lane: SpeechLane, rate = 0.92): Promise<void> {
  if (!speechSupported() || !text.trim()) return Promise.resolve();
  return new Promise((resolve) => {
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    const langTag = lane === "cantonese" ? "zh-HK" : "zh-TW";
    utterance.lang = langTag;
    utterance.rate = rate;
    const voices = window.speechSynthesis.getVoices();
    const exact = voices.find((v) => v.lang.toLowerCase() === langTag.toLowerCase());
    const fallback = voices.find((v) =>
      lane === "cantonese"
        ? /zh[-_]hk|yue/i.test(v.lang)
        : /zh[-_]tw|zh[-_]cn/i.test(v.lang),
    );
    if (exact ?? fallback) utterance.voice = exact ?? fallback ?? null;
    utterance.onend = () => resolve();
    utterance.onerror = () => resolve();
    window.speechSynthesis.speak(utterance);
  });
}

export function playPhraseAudio(
  audioUrl: string | undefined,
  text: string,
  lane: SpeechLane,
  rate = 0.92,
): Promise<void> {
  stopSpeaking();
  if (!audioUrl || typeof Audio === "undefined") {
    return speakPhrase(text, lane, rate);
  }
  return new Promise((resolve) => {
    const audio = new Audio(audioUrl);
    audio.playbackRate = rate;
    activeAudio = audio;
    const finish = () => {
      if (activeAudio === audio) activeAudio = null;
      resolve();
    };
    audio.onended = finish;
    audio.onerror = () => {
      if (activeAudio === audio) activeAudio = null;
      void speakPhrase(text, lane, rate).then(resolve);
    };
    void audio.play().catch(() => {
      if (activeAudio === audio) activeAudio = null;
      void speakPhrase(text, lane, rate).then(resolve);
    });
  });
}
