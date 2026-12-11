import {chooseOpponentMove} from './opponents.js';

self.onmessage = event => {
  // The dedicated worker's implicit MessagePort has no Window origin/source.
  if (event.origin !== '' || event.source !== null || !event.isTrusted) return;
  const {serial, style, spawn} = event.data;
  const move = chooseOpponentMove(style, spawn);
  if (!move) return; // The movie takes over if the piece can't be planned.
  const {actions, delay, pace} = move;
  self.postMessage({serial, actions, delay, pace});
};
