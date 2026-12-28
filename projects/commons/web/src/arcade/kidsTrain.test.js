// @vitest-environment node
import {describe, expect, it} from 'vitest';
import {pickTrain, today} from './kidsTrain.js';

const cars = (count) => Array.from({length: count}, (_, i) => ({key: `g${i}`}));
const keys = (train) => train.cars.map(({key}) => key);

describe('pickTrain', () => {
  it.each([9, 10, 12, 20, 34, 40])('reaches every one of %i games within two weeks, seven different ones a day', (count) => {
    const seen = new Set();
    for (let day = 20000; day < 20014; day++) {
      const train = keys(pickTrain(cars(count), {plays: {}, favourites: []}, day));
      expect(new Set(train).size).toBe(7);
      train.forEach((key) => seen.add(key));
    }
    expect(seen.size).toBe(count);
  });

  it('seats the most played games and leaves the others where they were', () => {
    const first = pickTrain(cars(34), {plays: {g1: 9, g2: 8, g3: 7, g4: 6}, favourites: []}, 1);
    expect(first.favourites).toEqual(['g1', 'g2', 'g3', 'g4']);
    const plays = {g1: 9, g2: 8, g3: 7, g4: 6, g30: 20};
    expect(pickTrain(cars(34), {plays, day: 1, favourites: first.favourites}, 1).favourites).toEqual(first.favourites);
    expect(pickTrain(cars(34), {plays, day: 1, favourites: first.favourites}, 2).favourites).toEqual(['g1', 'g2', 'g3', 'g30']);
  });

  it('keeps Powder Sandbox in the first car, whatever else is played', () => {
    const shown = [...cars(37), {key: 'element-sandbox'}];
    const seen = new Set();
    let memory = {plays: {g1: 9, g2: 8, g3: 7, g4: 6}, day: 19999, favourites: ['g1', 'g2', 'g3', 'g4']};
    for (let day = 20000; day < 20014; day++) {
      const train = pickTrain(shown, memory, day);
      expect(keys(train).slice(0, 4)).toEqual(['element-sandbox', 'g1', 'g2', 'g3']);
      expect(new Set(keys(train)).size).toBe(7);
      keys(train).forEach((key) => seen.add(key));
      memory = {...memory, day, favourites: train.favourites};
    }
    expect(seen.size).toBe(38);
  });

  it('replaces a favourite that a grown-up has hidden, the same day', () => {
    const shown = cars(34).filter(({key}) => key !== 'g2');
    const {favourites} = pickTrain(shown, {plays: {g1: 9, g2: 8, g3: 7, g4: 6, g5: 5}, day: 1, favourites: ['g1', 'g2', 'g3', 'g4']}, 1);
    expect(favourites).toEqual(['g1', 'g5', 'g3', 'g4']);
  });

  it('migrates four saved favourites down to three when Powder Sandbox moves to the lead car', () => {
    const shown = [...cars(12), {key: 'element-sandbox'}];
    const train = pickTrain(
      shown,
      {plays: {'element-sandbox': 10, g1: 9, g2: 8, g3: 7}, day: 1, favourites: ['element-sandbox', 'g1', 'g2', 'g3']},
      1,
    );
    expect(train.cars.every(Boolean)).toBe(true);
    expect(train.favourites).toEqual(['g3', 'g1', 'g2']);
    expect(keys(train).slice(0, 4)).toEqual(['element-sandbox', 'g3', 'g1', 'g2']);
  });

  it('heals duplicate saved favourites without leaving empty seats', () => {
    const train = pickTrain(
      cars(12),
      {plays: {g1: 9, g2: 8, g3: 7, g4: 6}, day: 1, favourites: ['g1', 'g1', 'g2', 'g3']},
      1,
    );
    expect(train.cars.every(Boolean)).toBe(true);
    expect(new Set(train.favourites).size).toBe(4);
    expect(train.favourites).toEqual(['g1', 'g4', 'g2', 'g3']);
  });

  it('changes the day at local midnight', () => {
    expect(today(new Date(2026, 11, 27, 0, 1)) - today(new Date(2026, 11, 26, 23, 59))).toBe(1);
  });
});
