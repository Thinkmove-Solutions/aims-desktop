'use strict';

/** Pure helpers for the update notice — no Electron here, so they can be unit-tested. */

/** "v1.0.10" / "1.0.10-beta.1" → [1, 0, 10], or null when it isn't a version. */
function parseVersion(text) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(text || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** True when `latest` is a higher version than `current`. Unparseable → false. */
function isNewer(latest, current) {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

/**
 * What to open for the Download button: the installer for this platform if the
 * release has one, otherwise the release page. Only https GitHub links are used.
 */
function pickDownload(release, platform) {
  const wanted = platform === 'win32' ? /Setup\.exe$/i : platform === 'darwin' ? /\.dmg$/i : null;
  const asset = wanted && (release.assets || []).find((a) => wanted.test(a.name || ''));
  const url = asset?.browser_download_url || release.html_url;
  return isGithubHttps(url) ? { url, direct: !!asset } : null;
}

function isGithubHttps(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (u.hostname === 'github.com' || u.hostname.endsWith('.github.com'));
  } catch {
    return false;
  }
}

module.exports = { parseVersion, isNewer, pickDownload, isGithubHttps };
