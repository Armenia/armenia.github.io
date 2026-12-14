// Renders src/animation.html to PNG frames with headless Chrome (DevTools protocol,
// no npm packages). Encode the frames with ffmpeg afterwards:
//
//   node src/render.mjs --frames=/tmp/php2shell-frames
//   ffmpeg -y -framerate 30 -i /tmp/php2shell-frames/f_%05d.png \
//          -c:v libx264 -pix_fmt yuv420p -crf 16 -movflags +faststart php2shell-exploitation.mp4
//
// Options: --fps=30  --frames=DIR  --only=2,14.5,51 (single stills)  --port=9333  --chrome=PATH
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import os from 'node:os';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).map(a => {
  const [k, v] = a.replace(/^--/, '').split('=');
  return [k, v ?? '1'];
}));
const fps = Number(args.fps || 30);
const outDir = path.resolve(args.frames || path.join(os.tmpdir(), 'php2shell-frames'));
const only = args.only ? args.only.split(',').map(Number) : null;
const port = Number(args.port || 9333);
const url = pathToFileURL(path.join(here, 'animation.html')).href + '?manual=1';

mkdirSync(outDir, { recursive: true });
const profile = path.join(os.tmpdir(), 'php2shell-chrome-' + process.pid);
const chrome = spawn(args.chrome || 'google-chrome', [
  '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  '--window-size=1920,1080', '--hide-scrollbars', '--force-device-scale-factor=1',
  '--disable-gpu', '--no-first-run', '--no-default-browser-check', url,
], { stdio: 'ignore' });

async function pageSocket() {
  for (let i = 0; i < 150; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = list.find(p => p.type === 'page' && p.url.startsWith('file:'));
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* Chrome is still starting */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('Chrome did not expose the page on port ' + port);
}

let exitCode = 0;
try {
  const ws = new WebSocket(await pageSocket());
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('DevTools socket failed')); });
  let id = 0;
  const pending = new Map();
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    const p = m.id && pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    m.error ? p.rej(new Error(m.error.message)) : p.res(m.result);
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const i = ++id;
    pending.set(i, { res, rej });
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  const evaluate = async expression => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('page error: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };

  await send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  for (let i = 0; i < 100 && (await evaluate('typeof window.setTime')) !== 'function'; i++) await new Promise(r => setTimeout(r, 100));
  await evaluate('document.fonts.ready.then(() => true)');
  const duration = await evaluate('window.DURATION');
  const times = only || Array.from({ length: Math.round(duration * fps) }, (_, i) => i / fps);

  let n = 0;
  for (const t of times) {
    await evaluate(`setTime(${t})`);
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    const name = only ? `t_${String(t).replace('.', '_')}.png` : `f_${String(n).padStart(5, '0')}.png`;
    writeFileSync(path.join(outDir, name), Buffer.from(shot.data, 'base64'));
    if (++n % 300 === 0) console.log(`${n}/${times.length}`);
  }
  ws.close();
  console.log(`frames=${n} duration=${duration}s fps=${fps} dir=${outDir}`);
} catch (e) {
  console.error(String(e.stack || e));
  exitCode = 1;
} finally {
  chrome.kill();
  // Chrome may still be writing its profile while it shuts down.
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* leave it in the temp dir */ }
}
process.exit(exitCode);
