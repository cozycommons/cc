import { Button } from "@ui-sdk/react/button";
import { Volume2 } from "lucide-react";
import type { LaneType } from "../../../src/contracts/watch.ts";
import { playPhraseAudio } from "../speech";
import { timeOfDayOf } from "./timeOfDay";
import "./bubble.css";

export interface Saying {
  text: string;
  reading: string;
  english: string;
}

type Moment = "morning" | "day" | "praise";

const sayings: Record<LaneType, Record<Moment, Saying>> = {
  cantonese: {
    morning: { text: "早晨！", reading: "zou2 san4", english: "Good morning!" },
    day: { text: "食咗飯未呀？", reading: "sik6 zo2 faan6 mei6 aa3", english: "Have you eaten yet?" },
    praise: { text: "好叻呀！", reading: "hou2 lek1 aa3", english: "You did great!" },
  },
  mandarin: {
    morning: { text: "早安！", reading: "zǎo ān", english: "Good morning!" },
    day: { text: "吃飽了沒？", reading: "chī bǎo le méi", english: "Have you eaten yet?" },
    praise: { text: "好棒！", reading: "hǎo bàng", english: "You did great!" },
  },
};

export const greeting = (lane: LaneType, hour = new Date().getHours()) =>
  sayings[lane][timeOfDayOf(hour) === "morning" ? "morning" : "day"];
export const praise = (lane: LaneType) => sayings[lane].praise;

export function Bubble({ lane, saying: { text, reading, english } }: { lane: LaneType; saying: Saying }) {
  return (
    <Button
      key={text}
      className="cr-bubble"
      aria-label={`Hear ${text} ${english}`}
      onClick={() => void playPhraseAudio(undefined, text, lane)}
    >
      <small>{reading}</small>
      <strong lang={lane === "cantonese" ? "zh-HK" : "zh-TW"}>{text}</strong>
      <span>{english} <Volume2 size={14} aria-hidden="true" /></span>
    </Button>
  );
}
