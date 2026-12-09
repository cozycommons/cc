export const PRACTICE_FOCUSES = {
  balanced: 'Balanced',
  clean: 'Clean stacking',
  tspin: 'T-spins',
  downstack: 'Dig out',
};

export const isPracticeFocus = focus => Object.prototype.hasOwnProperty.call(PRACTICE_FOCUSES, focus);
