// Serialized into the Harness model picker. Keep the native range for keys
// and assistive technology, but preview pointer motion independently of RPCs.
function HLabsEffort({ react, choices, current, busy, change, label }) {
  const h = react.createElement;
  const index = choices.findIndex((c) => c.effort === current);
  const last = choices.length - 1;
  const valid = last > 0 && index >= 0;
  const [preview, setPreview] = react.useState(null);
  const level = valid ? Math.min(preview ?? index, last) : 0;
  const root = react.useRef(null);
  const drag = react.useRef(null);
  const motion = react.useRef(null);
  const previewLabel = valid && preview !== null ? choices[level].label : null;
  react.useLayoutEffect(() => {
    // Show the preview over the native row without touching its committed text.
    const caption = root.current?.previousElementSibling?.querySelector('[class$="_cellValue"]');
    if (!caption || previewLabel === null) return;
    caption.dataset.hlPreview = previewLabel;
    return () => {
      delete caption.dataset.hlPreview;
    };
  }, [previewLabel]);

  react.useLayoutEffect(() => {
    if (!valid) return;
    const el = root.current;
    const cursor = el.querySelector('.hl-effort-cursor');
    const thumb = el.querySelector('.hl-effort-knob');
    const fill = el.querySelector('.hl-effort-fill');
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    let x = level / last,
      target = x,
      speed = 0,
      stretch = 0,
      spring = 0;
    let frame = 0,
      time = 0;
    function paint() {
      // No reads or style changes affecting layout during the frame.
      cursor.style.transform = 'translate3d(' + x * 100 + '%,0,0)';
      fill.style.transform = 'scaleX(' + x + ')';
      thumb.style.transform = 'scale(' + (1 + stretch) + ',' + 1 / (1 + stretch) + ')';
    }
    function tick(now) {
      frame = 0;
      const dt = Math.min(0.04, Math.max(0, (now - time) / 1000));
      time = now;
      const tracking = !!drag.current?.moving;
      // A fast critically damped follower while held, a soft snap on release.
      for (let t = dt; t > 0; t -= 0.004) {
        const step = Math.min(t, 0.004);
        speed += ((target - x) * (tracking ? 14400 : 860) - speed * (tracking ? 235 : 44)) * step;
        x += speed * step;
        if (x < 0 || x > 1) {
          x = Math.max(0, Math.min(1, x));
          speed = 0;
        }
        const length = Math.min(0.28, Math.abs(speed) * 0.048);
        spring += ((length - stretch) * 1100 - spring * 23) * step;
        stretch = Math.max(-0.14, Math.min(0.29, stretch + spring * step));
      }
      if (
        reduced.matches ||
        (Math.abs(target - x) < 0.0003 &&
          Math.abs(speed) < 0.008 &&
          Math.abs(stretch) < 0.001 &&
          Math.abs(spring) < 0.02)
      ) {
        x = target;
        speed = stretch = spring = 0;
      } else frame = requestAnimationFrame(tick);
      paint();
    }
    motion.current = (position, release = false) => {
      if (position === target && !release) return;
      target = position;
      if (reduced.matches) {
        x = target;
        speed = stretch = spring = 0;
        paint();
        return;
      }
      if (release) spring = -6.8;
      if (!frame) {
        time = performance.now();
        frame = requestAnimationFrame(tick);
      }
    };
    paint();
    return () => {
      cancelAnimationFrame(frame);
      drag.current = null;
      motion.current = null;
    };
  }, [valid, last]);

  react.useLayoutEffect(() => {
    if (!valid || drag.current || busy) return;
    setPreview(null);
    motion.current(index / last);
  }, [valid, index, last, busy]);
  if (!valid) return null;

  function commit(next, release) {
    motion.current(next / last, release);
    if (busy || next === index) {
      setPreview(null);
      motion.current(index / last);
      return;
    }
    // Keep the preview while the native store awaits the chosen model.
    setPreview(next);
    change(choices[next].effort);
  }
  function position(event, d) {
    return Math.max(0, Math.min(1, (event.clientX - d.left - d.offset) / d.width));
  }
  function point(event) {
    const d = drag.current;
    if (!d || event.pointerId !== d.id) return;
    if (Math.abs(event.clientX - d.start) > 2) d.moving = true;
    const value = position(event, d);
    motion.current(value);
    const next = Math.round(value * last);
    if (next !== d.level) {
      d.level = next;
      setPreview(next);
    }
  }
  function cancel() {
    if (!drag.current) return;
    drag.current = null;
    setPreview(null);
    motion.current(index / last);
  }
  const maximum = level === last;
  return h(
    'div',
    {
      className: 'hl-effort',
      ref: root,
      'data-max': maximum,
      style: { '--levels': choices.length },
    },
    h(
      'div',
      { className: 'hl-effort-rail', 'aria-hidden': true },
      h('div', { className: 'hl-effort-fill' }),
      h(
        'div',
        { className: 'hl-effort-stops' },
        choices.map((c) => h('div', { key: c.key }))
      ),
      h('div', { className: 'hl-effort-cursor' }, h('div', { className: 'hl-effort-knob' }))
    ),
    h(
      'div',
      { className: 'hl-effort-labels', 'aria-hidden': true },
      choices.map((c, i) =>
        h(
          'div',
          { key: c.key, 'data-selected': i === level, style: { left: (100 * i) / last + '%' } },
          c.label
        )
      )
    ),
    h('input', {
      type: 'range',
      min: 0,
      max: last,
      step: 1,
      value: level,
      'aria-label': label,
      'aria-valuetext': choices[level].label,
      'aria-disabled': busy,
      onPointerDown(e) {
        e.preventDefault();
        if (!e.isPrimary || e.button !== 0 || busy) return;
        root.current.dataset.pointer = 'true';
        const input = e.currentTarget;
        input.focus({ preventScroll: true });
        input.setPointerCapture(e.pointerId);
        const rect = input.getBoundingClientRect();
        const radius = root.current.querySelector('.hl-effort-knob').offsetWidth / 2;
        const width = Math.max(1, rect.width - 2 * radius);
        const left = rect.left + radius;
        const offset = e.clientX - left - (width * level) / last;
        drag.current = {
          id: e.pointerId,
          start: e.clientX,
          width,
          left,
          level,
          offset: Math.abs(offset) < radius ? offset : 0,
        };
        point(e);
      },
      onPointerMove: point,
      onPointerUp(e) {
        const d = drag.current;
        if (!d || e.pointerId !== d.id) return;
        drag.current = null;
        commit(Math.round(position(e, d) * last), d.moving);
      },
      onPointerCancel: cancel,
      onLostPointerCapture: cancel,
      onBlur() {
        cancel();
        if (root.current) delete root.current.dataset.pointer;
      },
      onChange(e) {
        if (!drag.current && !busy) commit(e.currentTarget.valueAsNumber, false);
      },
      onKeyDown(e) {
        delete root.current.dataset.pointer;
        if (e.key.startsWith('Arrow') || ['Home', 'End', 'PageUp', 'PageDown'].includes(e.key))
          e.stopPropagation();
      },
    })
  );
}
module.exports = HLabsEffort;
