'use strict';
// node test/update-version.test.js — pure logic, no Electron needed.
const assert = require('assert');
const { parseVersion, isNewer, pickDownload, isGithubHttps } = require('../electron/update-version');

assert.deepStrictEqual(parseVersion('v1.0.10'), [1, 0, 10]);
assert.strictEqual(parseVersion('latest'), null);
assert(isNewer('v1.0.7', '1.0.6'));
assert(isNewer('1.0.10', '1.0.9'), 'numeric, not alphabetical');
assert(isNewer('1.1.0', '1.0.99'));
assert(isNewer('2.0.0', '1.9.9'));
assert(!isNewer('1.0.6', '1.0.6'), 'same version');
assert(!isNewer('1.0.5', '1.0.6'), 'older release');
assert(!isNewer('garbage', '1.0.6') && !isNewer('1.0.7', 'garbage'));

const release = {
  html_url: 'https://github.com/o/r/releases/tag/v1',
  assets: [
    { name: 'RELEASES', browser_download_url: 'https://github.com/o/r/x/RELEASES' },
    { name: 'aims-Setup.exe', browser_download_url: 'https://github.com/o/r/x/aims-Setup.exe' },
    { name: 'AIMS.dmg', browser_download_url: 'https://github.com/o/r/x/AIMS.dmg' },
  ],
};
assert.deepStrictEqual(pickDownload(release, 'win32'), { url: 'https://github.com/o/r/x/aims-Setup.exe', direct: true });
assert.strictEqual(pickDownload(release, 'darwin').url, 'https://github.com/o/r/x/AIMS.dmg');
assert.deepStrictEqual(pickDownload(release, 'linux'), { url: release.html_url, direct: false });
assert.deepStrictEqual(pickDownload({ ...release, assets: [] }, 'win32'), { url: release.html_url, direct: false }, 'no installer yet → release page');
assert.strictEqual(pickDownload({ html_url: 'http://evil.example/x', assets: [] }, 'win32'), null, 'refuses non-GitHub links');
assert(!isGithubHttps('https://github.com.evil.com/x') && !isGithubHttps('http://github.com/x'));
console.log('update-version: all passed');
