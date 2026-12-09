/** Best-effort Safari fallback for installed PWAs; ordinary scrolling stays native. */
export function installMobileZoomGuards(win = window, doc = document) {
  const isStandalone = () => win.navigator.standalone === true ||
    win.matchMedia('(display-mode: standalone)').matches ||
    win.matchMedia('(display-mode: fullscreen)').matches;
  const shouldBlock = () => isStandalone() &&
    (win.navigator.maxTouchPoints > 0 || win.matchMedia('(pointer: coarse)').matches);
  const preventGesture = (event) => {
    if (shouldBlock() && event.cancelable) event.preventDefault();
  };
  const preventPinch = (event) => {
    if (event.touches.length > 1) preventGesture(event);
  };
  const preventDoubleTap = (event) => {
    // Preserve text selection and editing gestures inside controls.
    if (event.target?.closest?.('input, textarea, select, [contenteditable]')) return;
    preventGesture(event);
  };
  const options = { passive: false, capture: true };
  const listeners = [
    ['gesturestart', preventGesture],
    ['gesturechange', preventGesture],
    ['gestureend', preventGesture],
    ['touchmove', preventPinch],
    ['dblclick', preventDoubleTap],
  ];
  for (const [type, handler] of listeners) doc.addEventListener(type, handler, options);
  return () => {
    for (const [type, handler] of listeners) doc.removeEventListener(type, handler, options);
  };
}
