const hover = window.matchMedia('(hover: hover)');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
let cleanup = () => {};

function bindHero(card) {
  const events = new AbortController();
  const paths = [...card.querySelectorAll('[data-hero-drawing] path')];
  const drawings = [...card.querySelectorAll('[data-hero-drawing]')];
  let animations = [];
  let totalDuration = 0;
  let hideTimer;
  let erasing = false;
  let keyboardFocus = false;
  let pointerInside = false;

  function time(property, fallback) {
    const value = getComputedStyle(card).getPropertyValue(property).trim();
    const duration = Number.parseFloat(value) * (value.endsWith('ms') ? 1 : 1000);
    return Number.isFinite(duration) && duration >= 0 ? duration : fallback;
  }

  function reset() {
    animations.forEach(animation => animation.cancel());
    animations = [];
    erasing = false;
    paths.forEach(path => {
      path.style.strokeDashoffset = '1.25';
      path.style.visibility = 'hidden';
    });
  }

  function start() {
    clearTimeout(hideTimer);
    reset();
    if (reducedMotion.matches) {
      paths.forEach(path => {
        path.style.strokeDashoffset = '0';
        path.style.visibility = 'visible';
      });
      return;
    }

    const geometry = card.dataset.heroAnimation === 'geometry';
    const segments = paths.map(path => ({
      path,
      length: path.getTotalLength(),
      start: Number(path.dataset.startDistance || 0),
      line: drawings.indexOf(path.closest('[data-hero-drawing]'))
    }));
    const distance = Math.max(1, ...segments.map(segment => segment.start + segment.length));
    totalDuration = geometry ? time('--hero-geometry-time', 800)
      : time('--hero-writing-line-time', 400) * drawings.length;
    const startedAt = document.timeline.currentTime;

    for (const segment of segments) {
      const start = geometry ? segment.start / distance : segment.line / drawings.length;
      const end = geometry ? (segment.start + segment.length) / distance : (segment.line + 1) / drawings.length;
      // Move the entire round cap into the longer dash gap while the stroke is idle.
      // Offset 1 alone leaves a small round dot at the endpoint in some browsers.
      const strokeWidth = Number.parseFloat(getComputedStyle(segment.path).strokeWidth) || 0;
      const hiddenOffset = 1 + Math.max(.02, (strokeWidth + 2) / Math.max(1, segment.length));
      segment.path.style.visibility = 'visible';
      // Every path uses the same full timeline, including the waits before and after its stroke.
      // Reversing it restores the exact order of lines and branching points, even mid-drawing.
      const animation = segment.path.animate([
        { offset: 0, strokeDashoffset: hiddenOffset },
        { offset: start, strokeDashoffset: hiddenOffset },
        { offset: start + (end - start) * .000001, strokeDashoffset: 1 },
        { offset: end, strokeDashoffset: 0 },
        { offset: 1, strokeDashoffset: 0 }
      ], { duration: totalDuration, easing: 'linear', fill: 'both' });
      if (startedAt !== null) animation.startTime = startedAt;
      animations.push(animation);
    }
  }

  function erase() {
    if (erasing) return;
    const eraseDuration = time('--hero-erase-time', 600);
    if (reducedMotion.matches || totalDuration === 0 || eraseDuration === 0 || !animations.length) {
      reset();
      return;
    }
    erasing = true;
    const position = animations[0].currentTime ?? 0;
    for (const animation of animations) {
      animation.currentTime = position;
      animation.reverse();
      animation.updatePlaybackRate(-totalDuration / eraseDuration);
    }
  }

  function leave() {
    if (pointerInside || keyboardFocus) return;
    clearTimeout(hideTimer);
    hideTimer = setTimeout(erase, time('--hero-hold-time', 1000));
  }

  card.addEventListener('pointerenter', () => {
    if (!hover.matches) return;
    pointerInside = true;
    start();
  }, { signal: events.signal });
  card.addEventListener('pointerleave', () => {
    pointerInside = false;
    leave();
  }, { signal: events.signal });
  card.addEventListener('focusin', event => {
    if (!event.target.matches(':focus-visible')) return;
    keyboardFocus = true;
    start();
  }, { signal: events.signal });
  card.addEventListener('focusout', event => {
    if (card.contains(event.relatedTarget)) return;
    keyboardFocus = false;
    leave();
  }, { signal: events.signal });

  return () => { clearTimeout(hideTimer); events.abort(); reset(); };
}

function mount() {
  cleanup();
  const stops = [...document.querySelectorAll('[data-hero-animation]')].map(bindHero);
  cleanup = () => stops.forEach(stop => stop());
}

document.addEventListener('page:before-change', () => cleanup());
document.addEventListener('page:change', mount);
mount();
