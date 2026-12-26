import { Group, Vector3 } from 'three';
import { expect, it } from 'vitest';
import { orchard } from './rhinoChallenge';
import { conversation, quests } from './rhinoStory';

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
  [3, 10, 30],
  [6, 12, 82],
  [9, 14, 84],
])('times the apple hunt after level %i', (level, required, seconds) => {
  const noop = () => {};
  const hunt = orchard(new Group(), { tree: noop, grass: noop, biome: noop }, () => new Group(), level);
  const advance = (dt) => hunt.step(dt, new Vector3(), 0, 0, { play: noop });
  expect(advance(1)).toMatchObject({ required, seconds, phase: 'ready' });
  hunt.begin();
  expect(advance(seconds - 1 / 60).phase).toBe('running');
  expect(advance(1 / 60)).toMatchObject({ seconds: 0, phase: 'lost' });
});
