'use strict';

/**
 * Manual printing of a PDF from the web app (receipts, estimated bills).
 *
 * Why not window.print() on the PDF: Chromium's PDF printing fits the page to
 * the paper chosen in the dialog and centres it vertically, so a 72 x 150 mm
 * receipt on 80 x 260 mm paper gets a big blank band on top. Here the paper
 * size is taken from the PDF itself, with zero margins, so the receipt starts
 * at the top of the roll. The OS print dialog still opens.
 */
const { BrowserWindow } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MICRONS_PER_POINT = 25400 / 72;

/** First page's /MediaBox in points. reportlab writes it uncompressed. */
function pageSizeOf(buffer) {
  const text = buffer.toString('latin1');
  const m = /\/MediaBox\s*\[\s*([\d.\-]+)\s+([\d.\-]+)\s+([\d.\-]+)\s+([\d.\-]+)\s*\]/.exec(text);
  if (!m) return null;
  const width = Math.abs(m[3] - m[1]);
  const height = Math.abs(m[4] - m[2]);
  return width > 0 && height > 0 ? { width, height } : null;
}

function printPdf(bytes, deviceName) {
  return new Promise((resolve) => {
    const buffer = Buffer.from(bytes);
    const size = pageSizeOf(buffer);
    const file = path.join(os.tmpdir(), `aims-print-${Date.now()}.pdf`);
    fs.writeFileSync(file, buffer);

    const win = new BrowserWindow({ show: false, webPreferences: { plugins: true, sandbox: false } });
    const done = (result) => {
      if (!win.isDestroyed()) win.destroy();
      fs.unlink(file, () => {});
      resolve(result);
    };

    win.webContents.once('did-fail-load', (_e, _c, reason) => done({ ok: false, error: reason }));
    win.webContents.once('did-finish-load', () => {
      // Give the PDF viewer a moment to lay the document out before printing.
      setTimeout(() => {
        const options = {
          silent: false,
          printBackground: true,
          margins: { marginType: 'none' },
          deviceName: deviceName || '',
        };
        if (size) {
          options.pageSize = {
            width: Math.round(size.width * MICRONS_PER_POINT),
            height: Math.round(size.height * MICRONS_PER_POINT),
          };
        }
        win.webContents.print(options, (success, failureReason) => {
          // Cancelling the dialog also reports failure — not an error for the user.
          done({ ok: success, cancelled: !success && /cancel/i.test(failureReason || '') });
        });
      }, 400);
    });
    win.loadFile(file).catch((err) => done({ ok: false, error: String(err) }));
  });
}

module.exports = { printPdf, pageSizeOf };
