export type SpeechLane = "cantonese" | "mandarin";

export function speechSupported(): boolean {
  return typeof window !== "undefined" && "speechSynthesis" in window && "SpeechSynthesisUtterance" in window;
}

export function stopSpeaking(): void {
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
