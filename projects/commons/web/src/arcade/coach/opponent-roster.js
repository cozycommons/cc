export const OPPONENTS = {
  sprinter: {name: 'Sprinter', description: 'Stacks for four-line clears. Sometimes overshoots a column.',
    pps: 1.58, jitter: 0.21, pace: 40, mistake: 0.24, tetris: 5, spin: 0, chain: 0.4, counter: 1, holeLimit: 2},
  architect: {name: 'Architect', description: 'Builds T-spin slots. Sometimes hangs on to the setup too long.',
    pps: 1.34, jitter: 0.16, pace: 55, mistake: 0.16, tetris: 4, spin: 5, chain: 0.1, counter: 1, holeLimit: 4},
  scrapper: {name: 'Scrapper', description: 'Counters garbage in bursts. Sometimes grabs a single too soon.',
    pps: 1.54, jitter: 0.3, pace: 50, mistake: 0.15, tetris: 4, spin: 0, chain: 2, counter: 4, holeLimit: 2},
};
