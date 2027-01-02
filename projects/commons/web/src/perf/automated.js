// Agents and test browsers say that they are automated. Their loads and play are not what players see, so Arcade does not
// report them. Page visits still are, marked `automated` (analytics/visit.js).
export const isAutomated = () => typeof navigator !== 'undefined' && navigator.webdriver === true;
