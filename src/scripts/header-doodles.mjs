const hover = window.matchMedia('(hover: hover)');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

function milliseconds(styles, property, fallback) {
  const value = styles.getPropertyValue(property).trim();
  const duration = Number.parseFloat(value) * (value.endsWith('ms') ? 1 : 1000);
  return Number.isFinite(duration) && duration >= 0 ? duration : fallback;
}

function leftToRight(drawings) {
  return drawings.map(svg => {
    const box = svg.getBoundingClientRect();
    return { svg, x: box.left + box.width / 2, y: box.top };
  }).sort((a, b) => Math.abs(a.x - b.x) > 1 ? a.x - b.x : a.y - b.y).map(item => item.svg);
}

const finished = animations => Promise.all(animations.map(animation => animation.finished.catch(() => {})));

// The header stays mounted during navigation. Each word owns an independent sequence.
for (const word of document.querySelectorAll('.site-header .header-doodle')) {
  const drawings = [...word.querySelectorAll('.header-doodle-svg')];
  const orderedDrawings = () => word.dataset.doodleOrder === 'markup' ? drawings : leftToRight(drawings);
  let generation = 0;
  let hideTimer;

  function reset() {
    for (const svg of drawings) {
      for (const element of [svg, ...svg.querySelectorAll('path')]) {
        element.getAnimations().forEach(animation => animation.cancel());
      }
      svg.style.opacity = '0';
    }
  }

  async function show(token) {
    const styles = getComputedStyle(word);
    const defaultDrawDuration = milliseconds(styles, '--header-doodle-draw-duration', 600);
    const appearDuration = milliseconds(styles, '--ids__duration-fast', 100);
    for (const svg of orderedDrawings()) {
      if (token !== generation) return;
      if (reducedMotion.matches) { svg.style.opacity = '1'; continue; }
      const drawDuration = milliseconds(getComputedStyle(svg), '--draw-time', defaultDrawDuration);
      const animations = [svg.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: appearDuration, fill: 'both'
      })];
      if (svg.dataset.doodleReveal === 'trace') {
        // Reveal each original filled stroke along its own centreline, in order.
        const traces = [...svg.querySelectorAll('[data-doodle-trace]')];
        const strokeDuration = drawDuration / Math.max(1, traces.length);
        traces.forEach((path, index) => {
          animations.push(path.animate([{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], {
            duration: strokeDuration,
            delay: index * strokeDuration,
            easing: 'linear',
            fill: 'both'
          }));
        });
      } else if (svg.dataset.doodleReveal === 'wipe') {
        // Filled outlines cannot use stroke-dashoffset; preserve their shape with a reveal mask.
        animations.push(svg.animate([
          { clipPath: 'inset(-10% 100% -10% -10%)' },
          { clipPath: 'inset(-10% -10% -10% -10%)' }
        ], { duration: drawDuration, easing: 'ease-out', fill: 'both' }));
      } else {
        for (const path of svg.querySelectorAll('path[stroke]')) {
          animations.push(path.animate([{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], {
            duration: drawDuration, easing: 'ease-out', fill: 'both'
          }));
        }
      }
      await finished(animations);
    }
  }

  async function hide(token) {
    const styles = getComputedStyle(word);
    const duration = milliseconds(styles, '--header-doodle-fade-duration', 800);
    for (const svg of orderedDrawings()) {
      if (token !== generation) return;
      const opacity = Number.parseFloat(getComputedStyle(svg).opacity);
      if (opacity <= 0) continue;
      if (reducedMotion.matches) { svg.style.opacity = '0'; continue; }
      await finished([svg.animate([{ opacity }, { opacity: 0 }], {
        duration, easing: 'ease-out', fill: 'both'
      })]);
    }
  }

  word.addEventListener('pointerenter', () => {
    if (!hover.matches) return;
    const token = ++generation;
    clearTimeout(hideTimer);
    reset();
    void show(token);
  });

  word.addEventListener('pointerleave', () => {
    // Let the active SVG finish, but do not start the next one after leaving the word.
    const token = ++generation;
    clearTimeout(hideTimer);
    const delay = milliseconds(getComputedStyle(word), '--header-doodle-hold-duration', 1000);
    hideTimer = setTimeout(() => { void hide(token); }, delay);
  });
}
