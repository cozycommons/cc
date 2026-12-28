import type { ReactNode } from "react";
import { homeScenes } from "./scenesHome";
import { streetScenes } from "./scenesStreet";
import { tiles } from "./tiles";
import "./art.css";

const scenes = { ...streetScenes, ...homeScenes };

export type SceneId = keyof typeof scenes;
export type TileId = keyof typeof tiles;
export type PictureId = SceneId | TileId;

const drawings: Record<string, ReactNode> = { ...scenes, ...tiles };

export const pictureIds = Object.keys(drawings) as PictureId[];
export const isPicture = (id: string): id is PictureId => Object.hasOwn(drawings, id);
const isTile = (id: PictureId): id is TileId => Object.hasOwn(tiles, id);

interface PictureProps {
  id: PictureId;
  /** Read aloud by a screen reader. Leave it out when words beside the picture already say it. */
  label?: string;
  className?: string;
}

/** One drawing from the story book: a scene is 4 by 3, a picture answer is square. */
export function Picture({ id, label, className }: PictureProps) {
  const tile = isTile(id);
  return (
    <svg
      className={["st-picture", className].filter(Boolean).join(" ")}
      data-shape={tile ? "tile" : "scene"}
      viewBox={tile ? "0 0 120 120" : "0 0 320 240"}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
    >
      {drawings[id]}
    </svg>
  );
}
