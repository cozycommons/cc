import { useMemo, useState } from "react";
import { Button } from "@ui-sdk/react/button";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import { ArrowRight, AudioWaveform, Blocks, Check, Image, RotateCcw } from "lucide-react";
import type { AvatarId } from "../../../src/contracts/table.ts";
import type { LaneType } from "../../../src/contracts/watch.ts";
import type { DisplayOpts, ReadingMode } from "../../../src/contracts/words.ts";
import { companionOf } from "../Avatar";
import { Critter, type CritterMood } from "../critters/Critter";
import type { ShellProps } from "../shell";
import { ContourSvg } from "../tone/ContourSvg";
import { toneColor, toneInfo } from "../tone/palette";
import { RubyText, RubyWord } from "../tone/RubyText";
import { orderRounds, pictureRounds, toneRounds, type OrderRound, type PictureRound, type ToneRound } from "./data";
import { PictureSvg } from "./pictures";
import "./kids.css";

const games = ["picture", "tone", "order"] as const;
type GameKey = (typeof games)[number];

export function PlayCorner({ lane, prefs }: ShellProps) {
  const [game, setGame] = useState<GameKey>("picture");
  const companion = companionOf(prefs);
  const pictures = useMemo(() => pictureRounds(lane), [lane]);
  const tonesList = useMemo(() => toneRounds(lane), [lane]);
  const orders = useMemo(() => orderRounds(lane), [lane]);

  return (
    <section className="kd-corner" aria-labelledby="kd-heading" data-lane={lane}>
      <div className="kd-head">
        <div className="kd-head-title">
          <h2 id="kd-heading">Play corner</h2>
        </div>
      </div>
      <Tabs
        value={game}
        onValueChange={(value) => {
          const next = games.find((key) => key === value);
          if (next) setGame(next);
        }}
      >
        <TabsList className="kd-tabs" aria-label="Kids games">
          <TabsTab value="picture">
            <Image size={18} aria-hidden="true" />
            <span>Pictures</span>
          </TabsTab>
          <TabsTab value="tone">
            <AudioWaveform size={18} aria-hidden="true" />
            <span>Tones</span>
          </TabsTab>
          <TabsTab value="order">
            <Blocks size={18} aria-hidden="true" />
            <span>Order</span>
          </TabsTab>
        </TabsList>
        <TabsPanel value="picture">
          <PictureGame
            key={`pic-${lane}`}
            lane={lane}
            companion={companion}
            opts={prefs.display_opts}
            readingMode={prefs.reading_mode}
            rounds={pictures}
          />
        </TabsPanel>
        <TabsPanel value="tone">
          <ToneGame
            key={`tone-${lane}`}
            lane={lane}
            companion={companion}
            rounds={tonesList}
          />
        </TabsPanel>
        <TabsPanel value="order">
          <OrderGame
            key={`order-${lane}`}
            lane={lane}
            companion={companion}
            opts={prefs.display_opts}
            readingMode={prefs.reading_mode}
            rounds={orders}
          />
        </TabsPanel>
      </Tabs>
    </section>
  );
}

function PictureGame({
  lane,
  companion,
  opts,
  readingMode,
  rounds,
}: {
  lane: LaneType;
  companion: AvatarId;
  opts: DisplayOpts;
  readingMode: ReadingMode;
  rounds: readonly PictureRound[];
}) {
  const [index, setIndex] = useState(0);
  const [solved, setSolved] = useState(false);
  const [tried, setTried] = useState<string[]>([]);
  const round = rounds[index];
  const mood: CritterMood = solved ? "cheer" : tried.length > 0 ? "check" : "idle";

  function pick(choiceId: string) {
    if (solved) return;
    if (choiceId === round.target.id) {
      setSolved(true);
    } else if (!tried.includes(choiceId)) {
      setTried((current) => [...current, choiceId]);
    }
  }

  function next() {
    setIndex((current) => (current + 1) % rounds.length);
    setSolved(false);
    setTried([]);
  }

  return (
    <div className="kd-stage">
      <div className="kd-hero">
        <span className="kd-buddy"><Critter id={companion} mood={mood} /></span>
        <div className="kd-picture-box">
          <PictureSvg id={round.picture} label={round.target.english} />
        </div>
      </div>

      <div className="kd-choices" role="group" aria-label="Word choices">
        {round.choices.map((choice) => {
          const isRight = solved && choice.id === round.target.id;
          const isTried = tried.includes(choice.id);
          return (
            <Button
              key={choice.id}
              className="kd-card"
              data-state={isRight ? "right" : isTried ? "tried" : undefined}
              aria-pressed={isRight}
              onClick={() => pick(choice.id)}
            >
              <RubyText opts={opts} readingMode={readingMode}>
                <RubyWord lane={lane} word={choice} />
              </RubyText>
              {isRight && <Check size={18} strokeWidth={3} aria-hidden="true" />}
            </Button>
          );
        })}
      </div>

      <div className="kd-foot">
        <p className="kd-status" role="status" aria-live="polite">
          {solved ? round.target.english : tried.length > 0 ? "Try another" : ""}
        </p>
        <div className="kd-actions">
          <span className="kd-count">{index + 1} / {rounds.length}</span>
          {solved && (
            <Button className="sf-btn" onClick={next}>
              <span>Next</span>
              <ArrowRight size={18} aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function ToneGame({
  lane,
  companion,
  rounds,
}: {
  lane: LaneType;
  companion: AvatarId;
  rounds: readonly ToneRound[];
}) {
  const [index, setIndex] = useState(0);
  const [solved, setSolved] = useState(false);
  const [tried, setTried] = useState<number[]>([]);
  const round = rounds[index];
  const mood: CritterMood = solved ? "cheer" : tried.length > 0 ? "check" : "idle";
  const lang = lane === "cantonese" ? "zh-HK" : "zh-TW";

  function pick(tone: number) {
    if (solved) return;
    if (tone === round.targetTone) {
      setSolved(true);
    } else if (!tried.includes(tone)) {
      setTried((current) => [...current, tone]);
    }
  }

  function next() {
    setIndex((current) => (current + 1) % rounds.length);
    setSolved(false);
    setTried([]);
  }

  return (
    <div className="kd-stage">
      <div className="kd-hero">
        <span className="kd-buddy"><Critter id={companion} mood={mood} /></span>
        <div className="kd-prompt-card">
          <div className="kd-word-big" lang={lang}>
            {round.syllables.map((syllable, i) => (
              <span
                key={`${syllable.char}-${i}`}
                className={syllable.char === round.targetChar ? "kd-char-focus" : undefined}
              >
                {syllable.char}
              </span>
            ))}
          </div>
          <span
            className="kd-reading-plain"
            style={solved ? { color: toneColor(lane, round.targetTone) } : undefined}
          >
            {round.targetReading}
          </span>
          <p className="kd-gloss">{round.english}</p>
        </div>
      </div>

      <div className="kd-choices kd-tone-choices" role="group" aria-label="Tone shapes">
        {round.options.map((tone) => {
          const info = toneInfo(lane, tone);
          const isRight = solved && tone === round.targetTone;
          const isTried = tried.includes(tone);
          return (
            <Button
              key={tone}
              className="kd-card kd-tone-card"
              data-state={isRight ? "right" : isTried ? "tried" : undefined}
              aria-pressed={isRight}
              aria-label={info ? info.name : `Tone ${tone}`}
              onClick={() => pick(tone)}
            >
              <ContourSvg lane={lane} tone={tone} size="legend" />
              <span className="kd-tone-name">{info?.name ?? ""}</span>
            </Button>
          );
        })}
      </div>

      {solved && (
        <div className="kd-pair-note">
          <span className="kd-pair-side">
            <ContourSvg lane={lane} tone={round.targetTone} size="legend" />
            <strong lang={lang}>{round.word}</strong>
            <span>{round.english}</span>
          </span>
          <span className="kd-pair-side">
            <ContourSvg lane={lane} tone={round.partnerTone} size="legend" />
            <strong lang={lang}>{round.partnerWord}</strong>
            <span>{round.partnerEnglish}</span>
          </span>
        </div>
      )}

      <div className="kd-foot">
        <p className="kd-status" role="status" aria-live="polite">
          {solved ? (toneInfo(lane, round.targetTone)?.name ?? "Nice") : tried.length > 0 ? "Try another shape" : ""}
        </p>
        <div className="kd-actions">
          <span className="kd-count">{index + 1} / {rounds.length}</span>
          {solved && (
            <Button className="sf-btn" onClick={next}>
              <span>Next</span>
              <ArrowRight size={18} aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function OrderGame({
  lane,
  companion,
  opts,
  readingMode,
  rounds,
}: {
  lane: LaneType;
  companion: AvatarId;
  opts: DisplayOpts;
  readingMode: ReadingMode;
  rounds: readonly OrderRound[];
}) {
  const [index, setIndex] = useState(0);
  const [placed, setPlaced] = useState<string[]>([]);
  const round = rounds[index];
  const tileById = new Map(round.answer.map((tile) => [tile.id, tile]));
  const placedTiles = placed.flatMap((id) => {
    const tile = tileById.get(id);
    return tile ? [tile] : [];
  });
  const full = placedTiles.length === round.answer.length;
  const solved = full && placedTiles.map((tile) => tile.text).join("") === round.text;
  const mood: CritterMood = solved ? "cheer" : full ? "check" : "idle";
  const remaining = round.bank.filter((tile) => !placed.includes(tile.id));
  const emptyCount = round.answer.length - placedTiles.length;

  function place(id: string) {
    if (solved || placed.includes(id)) return;
    setPlaced((current) => [...current, id]);
  }

  function remove(id: string) {
    if (solved) return;
    setPlaced((current) => current.filter((entry) => entry !== id));
  }

  function next() {
    setIndex((current) => (current + 1) % rounds.length);
    setPlaced([]);
  }

  return (
    <div className="kd-stage">
      <div className="kd-hero">
        <span className="kd-buddy"><Critter id={companion} mood={mood} /></span>
        <div className="kd-prompt-card">
          {round.picture && (
            <span className="kd-picture-sm">
              <PictureSvg id={round.picture} />
            </span>
          )}
          <p className="kd-gloss">{round.english}</p>
        </div>
      </div>

      <div className="kd-tray" data-solved={solved} role="group" aria-label="Your sentence">
        {placedTiles.map((tile, spot) => (
          <Button
            key={tile.id}
            className="kd-tile"
            data-spot={full && tile.text === round.answer[spot]?.text ? "right" : undefined}
            disabled={solved}
            aria-label={`Remove ${tile.text}`}
            onClick={() => remove(tile.id)}
          >
            <RubyText opts={opts} readingMode={readingMode}>
              <RubyWord lane={lane} word={tile} />
            </RubyText>
          </Button>
        ))}
        {Array.from({ length: emptyCount }, (_, slot) => (
          <span key={slot} className="kd-slot" aria-hidden="true" />
        ))}
      </div>

      <div className="kd-bank" role="group" aria-label="Word tiles">
        {remaining.map((tile) => (
          <Button
            key={tile.id}
            className="kd-tile"
            aria-label={`Place ${tile.text}`}
            onClick={() => place(tile.id)}
          >
            <RubyText opts={opts} readingMode={readingMode}>
              <RubyWord lane={lane} word={tile} />
            </RubyText>
          </Button>
        ))}
      </div>

      <div className="kd-foot">
        <p className="kd-status" role="status" aria-live="polite">
          {solved ? "Nice!" : full ? "Tap a tile to swap" : ""}
        </p>
        <div className="kd-actions">
          {placed.length > 0 && !solved && (
            <Button className="kd-ghost" onClick={() => setPlaced([])}>
              <RotateCcw size={16} aria-hidden="true" />
              <span>Reset</span>
            </Button>
          )}
          <span className="kd-count">{index + 1} / {rounds.length}</span>
          {solved && (
            <Button className="sf-btn" onClick={next}>
              <span>Next</span>
              <ArrowRight size={18} aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
