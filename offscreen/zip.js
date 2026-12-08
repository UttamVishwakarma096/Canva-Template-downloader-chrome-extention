// Hidden page: reads stored files, builds one ZIP and gives back a link to it.
// A service worker cannot make blob links, so this page does it.
import { listFiles } from '../lib/fileStore.js';
import { buildZip, uniqueNames } from '../lib/zip.js';

// The ZIP writer has no ZIP64 support, so one ZIP must stay under 4 GB.
// Videos are big: stop adding files before this size; the rest go in the next ZIP.
const MAX_ZIP_BYTES = 3.5 * 1024 ** 3;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen' || msg.type !== 'BUILD_ZIP') return;
  (async () => {
    const all = await listFiles(msg.limit);
    if (!all.length) return { error: 'no files to pack' };
    const files = [];
    let total = 0;
    for (const f of all) {
      if (files.length && total + f.blob.size > MAX_ZIP_BYTES) break;
      files.push(f);
      total += f.blob.size;
    }
    const names = uniqueNames(files.map((f) => f.name));
    const zip = await buildZip(files.map((f, i) => ({ name: names[i], blob: f.blob })));
    return { url: URL.createObjectURL(zip), keys: files.map((f) => f.jobId) };
  })()
    .then(sendResponse)
    .catch((e) => sendResponse({ error: e.message }));
  return true;
});
