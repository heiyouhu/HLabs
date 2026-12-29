// The native range owns the selected level. Only the decorative thumb has inertia.
(() => {
  'use strict';
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const controls = new WeakMap();
  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

  function attach(input) {
    const scale = input.closest('.depth-scale');
    if (!scale || controls.has(input)) return;
    const text = scale.parentElement.querySelector('.effort-detail, .current-model small');
    const fraction = () =>
      (input.valueAsNumber - Number(input.min)) / (Number(input.max) - Number(input.min) || 1);
    let x = fraction(),
      target = x,
      speed = 0,
      strain = 0,
      bounce = 0;
    let frame = 0,
      last = 0,
      drag = null,
      pulse;
    function paint() {
      scale.style.setProperty('--depth-progress', String(x));
      scale.style.setProperty('--depth-stretch', String(1 + strain));
      scale.style.setProperty('--depth-squash', String(1 / (1 + strain)));
    }
    function tick(now) {
      frame = 0;
      if (!input.isConnected) return;
      const dt = clamp((now - last) / 1000, 0, 0.04);
      last = now;
      // Preserve velocity across rapid reversals. Integrate in short substeps so
      // 60 Hz and 120 Hz displays get the same damped motion.
      const follow = drag?.moving;
      for (let t = dt; t > 0; t -= 0.004) {
        const h = Math.min(t, 0.004);
        speed += ((target - x) * (follow ? 3900 : 490) - speed * (follow ? 115 : 32)) * h;
        x = clamp(x + speed * h, -0.013, 1.013);
        const stretch = Math.min(0.24, Math.abs(speed) * 0.045);
        bounce += ((stretch - strain) * 1050 - bounce * 18) * h;
        strain = clamp(strain + bounce * h, -0.13, 0.26);
      }
      if (
        reduced.matches ||
        (Math.abs(target - x) < 0.0004 &&
          Math.abs(speed) < 0.01 &&
          Math.abs(strain) < 0.001 &&
          Math.abs(bounce) < 0.02)
      ) {
        x = target;
        speed = strain = bounce = 0;
      } else frame = requestAnimationFrame(tick);
      paint();
    }
    function move(value) {
      if (target === value) return;
      target = value;
      if (reduced.matches) {
        x = value;
        paint();
      } else if (!frame) {
        last = performance.now();
        frame = requestAnimationFrame(tick);
      }
    }
    let selected = x;
    function update() {
      const value = fraction();
      if (!drag?.moving) move(value);
      if (value !== selected && !reduced.matches && text?.animate) {
        pulse?.cancel();
        pulse = text.animate(
          [
            { transform: 'translateY(2px) scale(.96)' },
            { transform: 'translateY(-1px) scale(1.035)', offset: 0.48 },
            { transform: 'none' },
          ],
          { duration: 270, easing: 'ease-out' }
        );
      }
      selected = value;
    }
    paint();
    scale.classList.add('depth-motion');
    input.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !event.isPrimary) return;
      input.setPointerCapture(event.pointerId);
      drag = { id: event.pointerId, start: event.clientX, bounds: input.getBoundingClientRect() };
    });
    input.addEventListener('pointermove', (event) => {
      if (!drag || event.pointerId !== drag.id || !(event.buttons & 1)) return;
      if (!drag.moving && Math.abs(event.clientX - drag.start) < 3) return;
      drag.moving = true;
      const rect = drag.bounds;
      move(clamp((event.clientX - rect.left - 13.5) / Math.max(1, rect.width - 27), 0, 1));
    });
    function settle(event) {
      if (!drag || (event.pointerId !== undefined && event.pointerId !== drag.id)) return;
      const moved = drag.moving;
      drag = null;
      if (moved && !reduced.matches) {
        bounce -= 3.6;
        if (!frame) {
          last = performance.now();
          frame = requestAnimationFrame(tick);
        }
      }
      update();
    }
    for (const name of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur'])
      input.addEventListener(name, settle);
    input.addEventListener('input', update);
    input.addEventListener('change', update);
    controls.set(input, update);
  }

  function watch(root) {
    const selector = '.depth-scale input[type=range]';
    const sync = (input) => (controls.has(input) ? controls.get(input)() : attach(input));
    root.querySelectorAll(selector).forEach(sync);
    new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'attributes') {
          if (record.target.matches(selector)) sync(record.target);
          continue;
        }
        for (const node of record.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.matches(selector)) sync(node);
          else node.querySelectorAll(selector).forEach(sync);
        }
      }
    }).observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['value', 'max', 'aria-valuetext'],
    });
  }
  const start = () => watch(document.getElementById('mode-control-menu') || document.body);
  if (document.readyState === 'loading')
    document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
