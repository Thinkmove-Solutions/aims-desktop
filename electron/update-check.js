'use strict';

/**
 * "A new version is available" — notice only. Nothing is downloaded or
 * installed in the background and the app never restarts itself, so an update
 * can't interrupt someone in the middle of a busy shift. They choose when to
 * download and run the installer.
 *
 *   - Checks GitHub's latest release shortly after start, then every few hours.
 *   - A new version shows one quiet desktop notification, and stays in the tray
 *     menu until the app is updated. No dialog opens by itself.
 *   - "Check for updates…" in the tray runs a check on demand and answers.
 */
const { app, net, dialog, shell, Notification } = require('electron');
const Store = require('electron-store');
const { isNewer, pickDownload } = require('./update-version');

const REPO            = 'Thinkmove-Solutions/aims-desktop';
const FIRST_CHECK_MS  = 60 * 1000;            // don't compete with startup
const CHECK_EVERY_MS  = 6 * 60 * 60 * 1000;
const REQUEST_TIMEOUT = 10 * 1000;

const memory = new Store({ name: 'aims-update' });

let available = null; // { version, url, direct, notes } while a newer release exists
let onChange = () => {};
let timer = null;
let checking = false;

// AIMS_UPDATE_TEST_VERSION lets you try the notice from a dev build.
const currentVersion = () => process.env.AIMS_UPDATE_TEST_VERSION || app.getVersion();

async function fetchLatest() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);
  try {
    const res = await net.fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'aims-desktop' },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timeout);
  }
}

/** Returns 'available' | 'current' | 'failed'. Never throws. */
async function check({ manual = false } = {}) {
  if (checking) return available ? 'available' : 'current';
  checking = true;
  try {
    const release = await fetchLatest();
    const version = String(release.tag_name || '').replace(/^v/, '');
    const download = isNewer(version, currentVersion()) ? pickDownload(release, process.platform) : null;

    if (!download) {
      setAvailable(null);
      return 'current';
    }
    setAvailable({ version, ...download, notes: String(release.body || '').trim() });
    // One quiet notification per version — never a dialog nobody asked for.
    if (!manual && memory.get('notifiedVersion') !== version) {
      memory.set('notifiedVersion', version);
      notify();
    }
    return 'available';
  } catch (err) {
    console.warn(`[update] check failed: ${err.message}`); // offline is normal in a shop
    return 'failed';
  } finally {
    checking = false;
  }
}

function setAvailable(info) {
  available = info;
  onChange(info);
}

function notify() {
  if (!available || !Notification.isSupported()) return;
  const n = new Notification({
    title: `AIMS ${available.version} is available`,
    body: 'Update when it suits you — click to see more. Nothing changes until you do.',
    silent: true,
  });
  n.on('click', () => promptToDownload());
  n.show();
}

/** Asks, then opens the download. Only ever runs because someone clicked. */
async function promptToDownload() {
  if (!available) return;
  const notes = available.notes ? `\n\n${available.notes.slice(0, 600)}` : '';
  const { response } = await dialog.showMessageBox({
    type: 'info',
    title: 'AIMS update',
    message: `AIMS ${available.version} is available`,
    detail:
      `You have ${currentVersion()}.\n\n` +
      'Finish what you are doing first. Download the installer, quit AIMS from the tray ' +
      `menu, then run it. Your settings are kept.${notes}`,
    buttons: ['Download', 'Not now'],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 0) shell.openExternal(available.url);
}

/** Tray → "Check for updates…" */
async function checkNow() {
  const result = await check({ manual: true });
  if (result === 'available') return promptToDownload();
  return dialog.showMessageBox({
    type: result === 'failed' ? 'warning' : 'info',
    title: 'AIMS update',
    message: result === 'failed' ? 'Could not check for updates' : 'AIMS is up to date',
    detail: result === 'failed'
      ? 'Check the internet connection and try again.'
      : `You have the latest version (${currentVersion()}).`,
    buttons: ['OK'],
  });
}

/** `listener(info|null)` is told whenever the available update changes. */
function start(listener) {
  onChange = listener;
  if (!app.isPackaged && !process.env.AIMS_UPDATE_TEST_VERSION) return; // dev runs: manual only
  setTimeout(() => check(), FIRST_CHECK_MS).unref?.();
  timer = setInterval(() => check(), CHECK_EVERY_MS);
  timer.unref?.();
}

module.exports = { start, check, checkNow, promptToDownload, getAvailable: () => available };
