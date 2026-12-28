import { getLanguage, type LanguageId } from "./languages";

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

/** The device's voices for a language, its own accent first. Empty when it would have to read the words in another language. */
export function voicesFor(lane: LanguageId): SpeechSynthesisVoice[] {
  if (!speechSupported()) return [];
  const { bcp47, ttsVoiceHint } = getLanguage(lane);
  const own = (voice: SpeechSynthesisVoice) => voice.lang.toLowerCase() === bcp47.toLowerCase();
  const voices = window.speechSynthesis.getVoices().filter((voice) => own(voice) || new RegExp(ttsVoiceHint, "i").test(voice.lang));
  return voices.sort((a, b) => Number(own(b)) - Number(own(a)));
}

const VOICES_WAIT_MS = 2_000;

/** Browsers load their voices after the page. Resolves with whether this device can read the language aloud. */
export async function canSpeak(lane: LanguageId): Promise<boolean> {
  const until = Date.now() + VOICES_WAIT_MS;
  while (voicesFor(lane).length === 0 && speechSupported() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100));
  return voicesFor(lane).length > 0;
}

/** Some browsers never say that a phrase ended. */
const longestMs = (text: string, rate: number) => 3_000 + ([...text].length * (/\p{Script=Han}/u.test(text) ? 450 : 110)) / rate;

function speak(text: string, setUp: (utterance: SpeechSynthesisUtterance) => void): Promise<void> {
  if (!speechSupported() || !text.trim()) return Promise.resolve();
  return new Promise((resolve) => {
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    setUp(utterance);
    const timer = setTimeout(resolve, longestMs(text, utterance.rate || 1));
    const end = () => {
      clearTimeout(timer);
      resolve();
    };
    utterance.onend = end;
    utterance.onerror = end;
    window.speechSynthesis.speak(utterance);
  });
}

/** `other` reads it in a second voice, or in a higher one when the device has only one. */
export function speakPhrase(text: string, lane: LanguageId, rate = 0.92, other = false): Promise<void> {
  return speak(text, (utterance) => {
    const [first, second] = voicesFor(lane);
    utterance.lang = getLanguage(lane).bcp47;
    utterance.rate = rate;
    utterance.voice = (other ? second : undefined) ?? first ?? null;
    if (other && !second) utterance.pitch = 1.35;
  });
}

export function speakEnglish(text: string): Promise<void> {
  return speak(text, (utterance) => {
    utterance.lang = "en-US";
  });
}

/** A recording that has not begun by now may never begin. */
const SLOW_AUDIO_MS = 4_000;

export function playPhraseAudio(
  audioUrl: string | undefined,
  text: string,
  lane: LanguageId,
  rate = 0.92,
  other = false,
): Promise<void> {
  stopSpeaking();
  if (!audioUrl || typeof Audio === "undefined") {
    return speakPhrase(text, lane, rate, other);
  }
  return new Promise((resolve) => {
    const audio = new Audio(audioUrl);
    audio.playbackRate = rate;
    activeAudio = audio;
    const release = () => {
      clearTimeout(slow);
      if (activeAudio === audio) activeAudio = null;
    };
    /** The device voice says it instead, unless something else has started since. */
    const instead = () => {
      const wanted = activeAudio === audio;
      release();
      if (wanted) void speakPhrase(text, lane, rate, other).then(resolve);
      else resolve();
    };
    const slow = setTimeout(() => {
      audio.pause();
      instead();
    }, SLOW_AUDIO_MS);
    audio.onended = () => {
      release();
      resolve();
    };
    audio.onerror = instead;
    void audio.play().then(() => clearTimeout(slow), instead);
  });
}
