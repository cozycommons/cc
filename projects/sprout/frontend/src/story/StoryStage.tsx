import { lessonOf } from "./lessons";
import { StoryPlayer, type StoryPlayerProps } from "./StoryPlayer";

export interface StoryStageProps extends Omit<StoryPlayerProps, "lesson"> {
  storyId: string;
}

/** Opens one story over Home. */
export function StoryStage({ storyId, ...player }: StoryStageProps) {
  return <StoryPlayer key={`${player.lane}-${storyId}`} lesson={lessonOf(storyId)} {...player} />;
}
