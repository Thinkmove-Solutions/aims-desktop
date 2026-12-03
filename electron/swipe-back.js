'use strict';

/**
 * Swipe right = Back, as in a browser. Chrome's version is part of
 * the browser itself, so Electron doesn't have it. Preload of the main window.
 *
 * Nothing navigates while the fingers are down. Pull far enough (the edge tab
 * turns orange) and let go to go back; push it back before letting go to stay.
 *
 *   Touchpad    — two-finger horizontal `wheel` events. The page can't see the
 *                 fingers lift, so the main process reports it (swipe-release.js).
 *   Touchscreen — one finger (or two) from anywhere on the screen, as in Chrome;
 *                 released once every finger is off the screen.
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
const TOUCH_DISTANCE  = 120;    // finger travel needed for Back, px
const TOUCH_SLOP      = 15;     // px a finger moves before the gesture's direction is decided
const TOUCH_ANGLE     = 0.6;    // at that point, vertical/horizontal above this = scrolling, not Back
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
    const scrollsX = /(auto|scroll)/.test(style.overflowX) || el === document.scrollingElement
      || el.matches('input, textarea'); // a long value scrolls inside the field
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
// As in Chrome: one finger (or two) swiped to the right, starting anywhere.
// The first few pixels decide what the gesture is. Mostly sideways and to the
// right = a Back swipe; anything else (scrolling, a leftward swipe) is left to
// the page for the rest of the touch.
let touch = null;          // { start: Map(id -> {x, y}), spread, lastX, pull, sideways, ready, lifted }
let touchBlocked = false;  // a rejected gesture's fingers are still on the screen

const spreadOf = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);

function cancelTouch() {
  touch = null;
  hideTab();
}

/** Not a Back swipe: ignore it until every finger is off the screen. */
function rejectTouch() {
  cancelTouch();
  touchBlocked = true;
}

function beginTouch(fingers) {
  if (!allowed(...fingers.map((t) => t.target))) { rejectTouch(); return; }
  touch = {
    start: new Map(fingers.map((t) => [t.identifier, { x: t.clientX, y: t.clientY }])),
    spread: fingers.length === 2 ? spreadOf(fingers[0], fingers[1]) : 0,
    lastX: 0,
    pull: 0,
    sideways: false,
    ready: false,
    lifted: false,
  };
}

function onTouchStart(event) {
  const fingers = Array.from(event.touches);
  // Two fingers never land at exactly the same moment: a second finger before
  // the first has moved makes it a two-finger swipe.
  if (touch && !touch.sideways && touch.start.size === 1 && fingers.length === 2) {
    beginTouch(fingers);
    return;
  }
  if (touch || touchBlocked || fingers.length !== 1) { rejectTouch(); return; }
  beginTouch(fingers);
}

function onTouchMove(event) {
  // Once one finger is up, the swipe is decided; the other may slide as it leaves.
  if (!touch || touch.lifted) return;
  const fingers = Array.from(event.touches);
  if (fingers.length !== touch.start.size || fingers.some((t) => !touch.start.has(t.identifier))) {
    rejectTouch();
    return;
  }

  const moved = fingers.map((t) => {
    const from = touch.start.get(t.identifier);
    return { x: t.clientX - from.x, y: t.clientY - from.y };
  });
  const x = moved.reduce((sum, m) => sum + m.x, 0) / moved.length;
  const y = Math.abs(moved.reduce((sum, m) => sum + m.y, 0) / moved.length);

  if (!touch.sideways) {
    if (Math.hypot(x, y) < TOUCH_SLOP) return; // too early to tell
    if (x <= 0 || y > x * TOUCH_ANGLE) { rejectTouch(); return; } // scrolling, or swiping left
    touch.sideways = true;
  }

  const pinching = fingers.length === 2 && Math.abs(spreadOf(fingers[0], fingers[1]) - touch.spread) > PINCH_SLACK;
  if (pinching || y > Math.max(60, Math.abs(x))) { rejectTouch(); return; } // swerved off sideways

  touch.pull = clamp(touch.pull + (x - touch.lastX), TOUCH_DISTANCE * OVERPULL);
  touch.lastX = x;
  // With two fingers, both have to travel: one resting while the other moves isn't a swipe.
  const together = Math.min(...moved.map((m) => m.x)) >= TOUCH_DISTANCE / 2;
  touch.ready = together && touch.pull >= TOUCH_DISTANCE;
  showTab(together ? touch.pull / TOUCH_DISTANCE : Math.min(touch.pull / TOUCH_DISTANCE, 0.5));
}

function onTouchEnd(event) {
  if (event.touches.length === 0) touchBlocked = false;
  if (!touch) return;
  if (event.touches.length > 0) { touch.lifted = true; return; } // wait for the last finger
  const go = touch.ready;
  cancelTouch();
  if (go && !popupOpen()) goBack();
}

function onTouchCancel(event) {
  cancelTouch();
  touchBlocked = event.touches.length > 0;
}

ipcRenderer.on('swipe-back:release', onWheelRelease);

const passive = { passive: true }; // only watches; never blocks scrolling
window.addEventListener('wheel', onWheel, passive);
window.addEventListener('touchstart', onTouchStart, passive);
window.addEventListener('touchmove', onTouchMove, passive);
window.addEventListener('touchend', onTouchEnd, passive);
window.addEventListener('touchcancel', onTouchCancel, passive);
