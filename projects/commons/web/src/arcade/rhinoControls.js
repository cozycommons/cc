function pointerControl(move, reset) {
  let id, x, y, element;
  function release(event) {
    if (!element || (event && id !== event.pointerId)) return;
    reset?.(element);
    element = null;
    id = undefined;
  }
  return {
    release,
    handlers: {
      onPointerDown(e) {
        if (element === e.currentTarget) return;
        release();
        element = e.currentTarget;
        id = e.pointerId;
        element.setPointerCapture(id);
        x = e.clientX;
        y = e.clientY;
        move(e, 0, 0);
      },
      onPointerMove(e) {
        if (e.pointerId !== id) return;
        if (e.currentTarget !== element) return release();
        move(e, e.clientX - x, e.clientY - y);
        x = e.clientX;
        y = e.clientY;
      },
      onPointerUp: release,
      onPointerCancel: release,
      onLostPointerCapture: release,
      onTouchCancel(e) {
        if (!e.targetTouches.length) release();
      },
    },
  };
}

export function rhinoControls(game) {
  const look = pointerControl((_, dx, dy) => {
    if (dx || dy) game.current?.look(dx, dy);
  });
  const stick = pointerControl(
    (e) => {
      if (!game.current) return;
      const box = e.currentTarget.getBoundingClientRect();
      const x = e.clientX - box.left - box.width / 2;
      const y = e.clientY - box.top - box.height / 2;
      const distance = Math.hypot(x, y);
      const radius = box.width * 0.3;
      const dead = radius * 0.16;
      const scale = distance <= dead ? 0 : Math.min(1, (distance - dead) / (radius - dead)) / distance;
      const stick = game.current.stick;
      stick.x = x * scale;
      stick.y = y * scale;
      e.currentTarget.firstChild.style.transform = `translate(${radius * stick.x}px,${radius * stick.y}px)`;
    },
    (element) => {
      if (game.current) game.current.stick.x = game.current.stick.y = 0;
      element.firstChild.style.transform = '';
    },
  );
  return {
    look: look.handlers,
    stick: {
      ...stick.handlers,
      ref(node) {
        if (!node) stick.release();
      },
    },
    release() {
      look.release();
      stick.release();
    },
  };
}
