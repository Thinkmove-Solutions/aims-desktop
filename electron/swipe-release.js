'use strict';

/**
 * Tells swipe-back.js when a touchpad gesture ends. A web page only sees `wheel`
 * events and cannot tell "fingers resting" from "fingers lifted"; Chromium's
 * gestureScrollEnd, visible only in the main process, can.
 *
 * Run with AIMS_SWIPE_DEBUG=1 to log what a particular touchpad really sends.
 */
function forwardScrollRelease(webContents) {
  webContents.on('input-event', (_event, input) => {
    if (process.env.AIMS_SWIPE_DEBUG && /^(gesture(Scroll(Begin|End)|Fling)|touch(Start|End|Cancel))/.test(input.type)) {
      console.log(`[swipe] ${Date.now()} ${input.type}`);
    }
    if (input.type === 'gestureScrollEnd') webContents.send('swipe-back:release');
  });
}

module.exports = { forwardScrollRelease };
