import { Group, Vector3 } from 'three';
import { expect, it } from 'vitest';
import { orchard } from './rhinoChallenge';
import { conversation, quests, resumeStage } from './rhinoStory';

it('gives all five trail stages a conversation and a clue after the quest', () => {
  expect(quests).toHaveLength(5);
  quests.forEach(({ name, task, clue }, i) => {
    const lines = conversation(i + 1, false);
    expect(lines[0][0]).toBe(name);
    expect(lines.at(-1)[1]).toContain(task);
    expect(conversation(i + 1, true)[0]).toEqual([name, clue]);
  });
});

it.each([
  [3, 3],
  [6, 7],
  [9, 10],
])('restores or retires the hunt at level %i', (level, next) => {
  expect(resumeStage({ chapterSize: 5, hunt: true, level })).toBe(next);
});
it('moves old maze saves to level eight', () => {
  expect(resumeStage({ level: 11, maze: true })).toBe(8);
});
it('gives players 30 seconds to gather ten apples', () => {
  const required = 10,
    seconds = 30;
  const noop = () => {};
  const hunt = orchard(new Group(), { tree: noop, grass: noop, biome: noop }, () => new Group());
  const advance = (dt) => hunt.step(dt, new Vector3(), 0, 0, { play: noop });
  expect(advance(1)).toMatchObject({ required, seconds, phase: 'ready' });
  hunt.begin();
  expect(advance(seconds - 1 / 60).phase).toBe('running');
  expect(advance(1 / 60)).toMatchObject({ seconds: 0, phase: 'lost' });
});

it('moves the earlier five-stage preview maze from six to eight', () => {
  expect(resumeStage({ chapterSize: 5, level: 6, maze: true })).toBe(8);
  expect(resumeStage({ chapterSize: 5, level: 6 })).toBe(6);
});
