'use strict';

// npm test — drives the real preload in a real Electron window with real
// (synthesised) wheel and touch input, sandboxed exactly like the main window.

const { app, BrowserWindow } = require('electron');
const assert = require('assert');
const http = require('http');
const path = require('path');
const { forwardScrollRelease } = require('../electron/swipe-release');

const PAGE = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;height:3000px} div{position:absolute;left:0;width:600px;height:100px}
#row{top:100px;overflow-x:auto} #row i{display:block;width:2000px;height:100px}
#drag{top:250px;touch-action:none;background:#ddd}</style>
<div id="row"><i></i></div><div id="drag"></div>`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let win;
let pageUrl;
const run = (code) => win.webContents.executeJavaScript(code);
const cdp = (method, params) => win.webContents.debugger.sendCommand(method, params);

/** A page with one step of history to go back to. */
async function freshPage() {
  await sleep(100);
  await win.loadURL(pageUrl); // also drops any gesture a case left unfinished
  await run(`history.replaceState({ n: 1 }, ''); history.pushState({ n: 2 }, ''); true`);
}

async function wentBack() {
  await sleep(150);
  return (await run('history.state.n')) === 1;
}

/** What main.js sends when a touchpad gesture ends. */
const release = () => win.webContents.send('swipe-back:release');

/**
 * Touchpad: a run of small deltas. Chromium: negative deltaX pulls the page right.
 * Synthesised wheel events carry no finger phase, so the release is sent by hand.
 */
async function pad({ x = 100, y = 500, dx = -40, dy = 0, steps = 10, modifiers = 0, lift = true } = {}) {
  for (let i = 0; i < steps; i += 1) {
    await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: dx, deltaY: dy, modifiers });
    await sleep(16);
  }
  if (lift) release();
}

/** The indicator while a gesture is still down. */
const indicator = () => run(`(() => { const el = document.getElementById('aims-swipe-back');
  if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, width: r.width }; })()`);

/** Touchscreen: each finger is [fromX, fromY, toX, toY]; `back` drags home before lifting. */
async function fingers(paths, { back = false, whileDown, oneFirst = false } = {}) {
  const at = (t) => paths.map(([x1, y1, x2, y2], id) => ({ x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t, id }));
  await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(0) });
  const steps = [0.2, 0.4, 0.6, 0.8, 1, ...(back ? [0.6, 0.3, 0.05] : [])];
  for (const t of steps) {
    await cdp('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(t) });
    await sleep(30);
  }
  if (whileDown) await whileDown();
  if (oneFirst) { // lift one finger, hold the other a while
    await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: at(1).slice(0, 1) });
    await sleep(300);
    assert.strictEqual(await run('history.state.n'), 2, 'went back with a finger still down');
  }
  await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

/** One finger along a series of points. */
async function trace(points) {
  const at = ([x, y]) => [{ x, y, id: 0 }];
  await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(points[0]) });
  for (const point of points.slice(1)) {
    await cdp('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(point) });
    await sleep(30);
  }
  await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

/** Two fingers, the second landing a moment after the first. */
async function staggered(paths) {
  const [first] = paths;
  await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: first[0], y: first[1], id: 0 }] });
  await sleep(40);
  await fingers(paths);
}

/** Fingers resting on the glass: nothing may happen, and the tab sits on the edge. */
async function heldStill() {
  await sleep(700);
  assert.strictEqual(await run('history.state.n'), 2, 'went back with the fingers still down');
  const tab = await indicator();
  assert.ok(tab && tab.left === 0 && tab.width > 0 && tab.width <= 40, `tab: ${JSON.stringify(tab)}`);
}

const two = (x1, x2, y = 500) => [[x1, y, x2, y], [x1 + 60, y + 40, x2 + 60, y + 40]];

const cases = [
  ['touchpad pull goes back', true, () => pad()],
  ['touchpad: short pull', false, () => pad({ steps: 3 })],
  ['touchpad: nothing happens while the fingers rest, then goes back on lift', true, async () => {
    await pad({ lift: false });
    await heldStill();
    release();
  }],
  ['touchpad: pushed back before lifting stays', false, async () => {
    await pad({ steps: 20, lift: false }); // far past the distance
    await pad({ dx: 40, steps: 3 });
  }],
  ['touchpad: pushed back, then pulled again goes back', true, async () => {
    await pad({ lift: false });
    await pad({ dx: 40, steps: 3, lift: false });
    await pad({ steps: 4 });
  }],
  ['touchpad: never lifted, never goes back', false, () => pad({ steps: 40, lift: false })],
  ['touchpad: a cancelled swipe does not add to the next', false, async () => {
    await pad({ steps: 3 });
    await sleep(400);
    await pad({ steps: 3 });
  }],
  ['touchpad: a real gesture end from Chromium goes back', true, async () => {
    // The whole chain, with main.js's own forwarding: one phased scroll gesture.
    forwardScrollRelease(win.webContents);
    await cdp('Input.synthesizeScrollGesture', { x: 300, y: 500, xDistance: 320, gestureSourceType: 'mouse' });
    await sleep(300);
    win.webContents.removeAllListeners('input-event');
  }],
  ['touchpad: other direction', false, () => pad({ dx: 40 })],
  ['touchpad: vertical scroll', false, () => pad({ dx: -10, dy: 40 })],
  ['touchpad: pinch', false, () => pad({ modifiers: 2 })],
  ['touchpad: sideways scroller keeps it', false, async () => {
    await run(`document.getElementById('row').scrollLeft = 150; true`);
    await sleep(100);
    await pad({ y: 150 }); // scrolls to the left edge and keeps going
  }],
  ['touchpad: scroller already at its left edge', true, () => pad({ y: 150 })],
  ['touchpad: popup open', false, async () => {
    await run(`document.body.insertAdjacentHTML('beforeend', '<div role="dialog" aria-modal="true">x</div>'); true`);
    await pad();
  }],
  // Touchscreen: one finger, from anywhere, as in Chrome.
  ['one finger from the left edge goes back', true, () => fingers([[20, 500, 260, 500]])],
  ['one finger from the middle of the screen goes back', true, () => fingers([[400, 600, 640, 620]])],
  ['one finger: held still on the screen, then lifted', true, () => fingers([[300, 500, 540, 500]], { whileDown: heldStill })],
  ['one finger: too short', false, () => fingers([[300, 500, 370, 500]])],
  ['one finger: dragged back', false, () => fingers([[300, 500, 540, 500]], { back: true })],
  ['one finger: swiping left', false, () => fingers([[600, 500, 300, 500]])],
  ['one finger: vertical scroll', false, () => fingers([[300, 700, 320, 400]])],
  ['one finger: starts as a scroll, then goes sideways', false,
    () => trace([[300, 600], [300, 580], [300, 560], [400, 560], [500, 560], [600, 560]])],
  ['one finger on a drag area', false, () => fingers([[20, 300, 260, 300]])],
  ['one finger: sideways scroller keeps it', false, async () => {
    await run(`document.getElementById('row').scrollLeft = 400; true`);
    await sleep(100);
    await fingers([[100, 150, 340, 150]]);
  }],
  ['one finger: scroller already at its left edge', true, () => fingers([[100, 150, 340, 150]])],
  ['one finger: popup open', false, async () => {
    await run(`document.body.insertAdjacentHTML('beforeend', '<div role="dialog" aria-modal="true">x</div>'); true`);
    await fingers([[300, 500, 540, 500]]);
  }],
  ['three fingers', false, () => fingers([[20, 500, 260, 500], [80, 540, 320, 540], [140, 580, 380, 580]])],

  // Touchscreen: two fingers still work, also from anywhere.
  ['two fingers from the left edge go back', true, () => fingers(two(20, 260))],
  ['two fingers away from the edge go back', true, () => fingers(two(300, 540))],
  ['two fingers: second finger lands a moment later', true, () => staggered(two(300, 540))],
  ['two fingers: held still on the screen, then lifted', true, () => fingers(two(20, 260), { whileDown: heldStill })],
  ['two fingers: waits for the second finger to lift', true, () => fingers(two(20, 260), { oneFirst: true })],
  ['two fingers: too short', false, () => fingers(two(20, 90))],
  ['two fingers: dragged back', false, () => fingers(two(20, 260), { back: true })],
  ['two fingers: pinch', false, () => fingers([[40, 500, 30, 500], [110, 500, 400, 500]])],
  ['two fingers: vertical', false, () => fingers([[20, 700, 30, 450], [80, 740, 90, 490]])],
  ['two fingers on a drag area', false, () => fingers(two(20, 260, 270))],
  ['two fingers: sideways scroller keeps it', false, async () => {
    await run(`document.getElementById('row').scrollLeft = 400; true`);
    await sleep(100);
    await fingers(two(20, 260, 120));
  }],
  ['two fingers: popup open', false, async () => {
    await run(`document.body.insertAdjacentHTML('beforeend', '<div role="dialog" aria-modal="true">x</div>'); true`);
    await fingers(two(20, 260));
  }],
];

app.whenReady().then(async () => {
  const server = http.createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGE));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  win = new BrowserWindow({
    show: false, width: 900, height: 800,
    webPreferences: {
      preload: path.join(__dirname, '..', 'electron', 'swipe-back.js'),
      contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    },
  });
  const errors = [];
  win.webContents.on('preload-error', (_e, _p, error) => errors.push(error));
  pageUrl = `http://127.0.0.1:${server.address().port}/`;
  await win.loadURL(pageUrl);
  win.webContents.debugger.attach();
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });

  let failed = 0;
  for (const [name, expected, gesture] of cases) {
    await freshPage();
    await gesture();
    const got = await wentBack();
    if (got !== expected) failed += 1;
    console.log(`${got === expected ? 'ok  ' : 'FAIL'} ${name}${got === expected ? '' : ` (went back: ${got})`}`);
  }

  assert.deepStrictEqual(errors, []);
  console.log(`${cases.length - failed}/${cases.length} passed`);
  server.close();
  app.exit(failed ? 1 : 0);
}).catch((error) => { console.error(error); app.exit(1); });
