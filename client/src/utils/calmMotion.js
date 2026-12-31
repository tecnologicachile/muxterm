/**
 * On a phone, endless animations move in steps instead of on every frame.
 *
 * One spinner makes the whole view be drawn again up to 120 times a second:
 * measured in the Android app, 167% of a core with the "working" marks
 * turning, 35% without. CSS steps() does not help much, the engine still
 * wakes on each frame (116%). So they are paused and moved by a slow clock.
 *
 * It takes them from the page rather than from a list, so a new spinner is
 * covered without having to remember this.
 */
const EVERY_MS = 500;
const STEPS = 8;

function step() {
  if (document.hidden) return;
  for (const a of document.getAnimations()) {
    const t = a.effect && a.effect.getComputedTiming();
    if (!t || t.iterations !== Infinity || !(t.duration > 0)) continue;
    if (a.playState !== 'paused') a.pause();
    a.currentTime = (Number(a.currentTime) || 0) % (t.duration * 2) + t.duration / STEPS;
  }
}

export function startCalmMotion() {
  if (!document.getAnimations || !window.matchMedia || !window.matchMedia('(pointer: coarse)').matches) return;
  setInterval(() => { try { step(); } catch (e) { /* cosmetic */ } }, EVERY_MS);
}
