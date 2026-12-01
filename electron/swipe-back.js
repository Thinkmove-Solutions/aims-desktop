'use strict';

/**
 * Two-finger swipe right = Back, as in a browser. Chrome's version is part of
 * the browser itself, so Electron doesn't have it. Preload of the main window.
 *
 * Nothing navigates while the fingers are down. Pull far enough (the edge tab
 * turns orange) and let go to go back; push it back before letting go to stay.
 *
 *   Touchpad    — horizontal `wheel` events. The page can't see the fingers
 *                 lift, so the main process reports it (swipe-release.js).
 *   Touchscreen — two fingers starting near the left edge; released once both
 *                 are off the screen.
 *
 * It never takes over from sideways scrolling, pinch-zoom, dragging or an open
 * popup. Unsent carts are the web app's job: its navigation blocker sees this
 * history.back() like any other Back.
 *
 * Sandboxed preload: only require('electron') works here.
 */

const { ipcRenderer, contextBridge } = require('electron');

// Lets the web app print PDFs through Electron (see pdf-print.js).
contextBridge.exposeInMainWorld('aimsDesktop', {
  printPdf: (arrayBuffer) => ipcRenderer.invoke('print-pdf', arrayBuffer),
});

// Tuning knobs — adjust on the real POS screen.
const WHEEL_DISTANCE  = 200;    // touchpad pull needed for Back, in wheel pixels
const TOUCH_EDGE      = 120;    // the left finger must start this close to the edge, px
const TOUCH_DISTANCE  = 120;    // finger travel needed for Back, px
const PINCH_SLACK     = 60;     // more change than this in finger spacing = pinch
// A pull stops counting past 125% of the distance, so pushing back a quarter of
// it cancels however far past the fingers went.
const OVERPULL        = 1.25;
const MOMENTUM_EVENTS = 3;      // this many shrinking deltas in a row = macOS inertia, i.e. fingers are off
const RELEASE_GRACE   = 250;    // ms; some touchpads report an "end" mid-swipe and carry on
const STALE_GESTURE   = 10_000; // ms of silence with no release: forget it, don't navigate

const clamp = (value, max) => Math.max(0, Math.min(value, max));

function canGoBack() {
  return window.navigation ? window.navigation.canGoBack : window.history.length > 1;
}

function popupOpen() {
  const popups = document.querySelectorAll('.MuiModal-root, [aria-modal="true"], dialog[open]');
  return Array.from(popups).some((el) => el.checkVisibility({ visibilityProperty: true }));
}

/** Does something under the finger need this movement for itself? */
function claimed(target) {
  for (let el = target instanceof Element ? target : target?.parentElement; el; el = el.parentElement) {
    if (el.matches('input[type="range"], canvas, [draggable="true"], [data-no-swipe-back]')) return true;
    const style = getComputedStyle(el);
    if (style.touchAction === 'none') return true;
    // Can still scroll towards its left edge: the swipe belongs to it.
    const scrollsX = /(auto|scroll)/.test(style.overflowX) || el === document.scrollingElement;
    if (scrollsX && el.scrollWidth > el.clientWidth && el.scrollLeft > 0) return true;
  }
  return false;
}

const allowed = (...targets) => canGoBack() && !popupOpen() && !targets.some(claimed);

// ── Edge indicator ──────────────────────────────────────────────────────────
// A half-disc fixed to the left edge, as in Chrome: it swells out of the edge
// as you pull and sinks back into it, never coming away from the edge.
const TAB_WIDTH = 40;
const TAB_HEIGHT = 80;
let tab = null;

function showTab(progress) {
  if (!tab) {
    tab = document.createElement('div');
    tab.id = 'aims-swipe-back';
    tab.setAttribute('aria-hidden', 'true');
    tab.textContent = '\u2190';
    Object.assign(tab.style, {
      position: 'fixed', left: '0', top: `calc(50% - ${TAB_HEIGHT / 2}px)`, width: '0',
      height: `${TAB_HEIGHT}px`, borderRadius: '0 100% 100% 0 / 0 50% 50% 0', // a smooth curve at every width
      display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden',
      font: '700 22px sans-serif', color: '#fff', boxShadow: '0 2px 10px rgba(0,0,0,.3)',
      pointerEvents: 'none', zIndex: '2147483647',
    });
    document.documentElement.appendChild(tab);
  }
  const p = clamp(progress, 1);
  tab.style.transition = 'background-color .12s'; // the width follows the fingers directly
  tab.style.width = `${p * TAB_WIDTH}px`;
  tab.style.backgroundColor = p >= 1 ? '#E07A1F' : 'rgba(75,85,99,.9)'; // orange = let go to go back
  tab.style.color = `rgba(255,255,255,${p})`;
}

/** Sinks back into the edge. */
function hideTab() {
  if (!tab) return;
  const leaving = tab;
  tab = null;
  leaving.removeAttribute('id');
  leaving.style.transition = 'width .15s ease-out';
  leaving.style.width = '0';
  setTimeout(() => leaving.remove(), 180);
}

function goBack() {
  window.history.back();
}

// ── Touchpad ────────────────────────────────────────────────────────────────
let wheel = null; // { x, y, rejected } for the gesture in progress
let releaseTimer = null;
let releasedAt = 0;
let staleTimer = null;

function endWheel() {
  clearTimeout(releaseTimer);
  clearTimeout(staleTimer);
  wheel = null;
  releasedAt = 0;
  hideTab();
}

function rejectWheel() {
  wheel.rejected = true;
  hideTab();
}

function onWheel(event) {
  // Movement made after a release means the gesture carries on. An older event
  // that merely arrived late must not keep a released gesture open.
  if (event.timeStamp > releasedAt) clearTimeout(releaseTimer);
  clearTimeout(staleTimer);
  staleTimer = setTimeout(endWheel, STALE_GESTURE);

  // Decided once, on the gesture's first event — before the page scrolls, so a
  // swipe that began as scrolling never turns into Back when the scroll ends.
  if (!wheel) wheel = { x: 0, y: 0, rejected: !allowed(event.target) };
  if (wheel.rejected) return;

  // ctrlKey = pinch zoom; shiftKey and line deltas = a mouse wheel.
  if (event.ctrlKey || event.shiftKey || event.deltaMode !== 0 || event.defaultPrevented) {
    rejectWheel();
    return;
  }

  // Positive = pulling the page to the right.
  wheel.x = clamp(wheel.x - event.deltaX, WHEEL_DISTANCE * OVERPULL);

  // Don't wait for Chromium's gestureScrollEnd: on macOS it comes only after the
  // inertia has coasted to a stop, so Back felt slow and uneven. Past the
  // distance, a run of shrinking deltas (inertia) means the fingers are off. Silence
  // alone proves nothing: fingers resting still send no events.
  const mag = Math.abs(event.deltaX);
  wheel.shrinking = mag < (wheel.lastMag ?? Infinity) ? (wheel.shrinking || 0) + 1 : 0;
  wheel.lastMag = mag;
  if (wheel.x >= WHEEL_DISTANCE) {
    if (wheel.shrinking >= MOMENTUM_EVENTS) { onWheelRelease(); return; }
  }
  wheel.y += Math.abs(event.deltaY);
  // Mostly vertical from the start: a scroll. Once clearly sideways, it stays a swipe.
  if (!wheel.sideways && wheel.y > Math.max(30, wheel.x * 0.6)) {
    rejectWheel();
    return;
  }
  if (wheel.x >= 40) wheel.sideways = true;
  if (wheel.sideways) showTab(wheel.x / WHEEL_DISTANCE);
}

/** The main process says the scroll gesture ended: the fingers are off. */
function onWheelRelease() {
  if (!wheel) return;
  if (!wheel.rejected && wheel.x >= WHEEL_DISTANCE) {
    endWheel();
    if (!popupOpen()) goBack();
    return;
  }
  releasedAt = performance.now();
  clearTimeout(releaseTimer);
  releaseTimer = setTimeout(endWheel, RELEASE_GRACE);
}

// ── Touchscreen ─────────────────────────────────────────────────────────────
let touch = null; // { start: Map(id -> {x, y}), spread, lastX, pull, ready, lifted }

const spreadOf = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);

function cancelTouch() {
  touch = null;
  hideTab();
}

function onTouchStart(event) {
  if (event.touches.length !== 2 || touch) { cancelTouch(); return; }
  const [a, b] = event.touches;
  if (Math.min(a.clientX, b.clientX) > TOUCH_EDGE || !allowed(a.target, b.target)) return;
  touch = {
    start: new Map([a, b].map((t) => [t.identifier, { x: t.clientX, y: t.clientY }])),
    spread: spreadOf(a, b),
    lastX: 0,
    pull: 0,
    ready: false,
    lifted: false,
  };
}

function onTouchMove(event) {
  // Once one finger is up, the swipe is decided; the other may slide as it leaves.
  if (!touch || touch.lifted || event.touches.length !== 2) return;
  const [a, b] = event.touches;
  if (!touch.start.has(a.identifier) || !touch.start.has(b.identifier)) { cancelTouch(); return; }

  const moved = [a, b].map((t) => {
    const from = touch.start.get(t.identifier);
    return { x: t.clientX - from.x, y: t.clientY - from.y };
  });
  const x = (moved[0].x + moved[1].x) / 2;
  const y = Math.abs(moved[0].y + moved[1].y) / 2;

  if (Math.abs(spreadOf(a, b) - touch.spread) > PINCH_SLACK || y > Math.max(40, Math.abs(x) * 0.6)) {
    cancelTouch();
    return;
  }
  touch.pull = clamp(touch.pull + (x - touch.lastX), TOUCH_DISTANCE * OVERPULL);
  touch.lastX = x;
  // Both fingers have to travel: one resting while the other moves isn't a swipe.
  const together = Math.min(moved[0].x, moved[1].x) >= TOUCH_DISTANCE / 2;
  touch.ready = together && touch.pull >= TOUCH_DISTANCE;
  showTab(together ? touch.pull / TOUCH_DISTANCE : Math.min(touch.pull / TOUCH_DISTANCE, 0.5));
}

function onTouchEnd(event) {
  if (!touch) return;
  if (event.touches.length > 0) { touch.lifted = true; return; } // wait for the last finger
  const go = touch.ready;
  cancelTouch();
  if (go && !popupOpen()) goBack();
}

ipcRenderer.on('swipe-back:release', onWheelRelease);

const passive = { passive: true }; // only watches; never blocks scrolling
window.addEventListener('wheel', onWheel, passive);
window.addEventListener('touchstart', onTouchStart, passive);
window.addEventListener('touchmove', onTouchMove, passive);
window.addEventListener('touchend', onTouchEnd, passive);
window.addEventListener('touchcancel', cancelTouch, passive);
