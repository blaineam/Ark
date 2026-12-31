import { spawn } from 'node:child_process'; import { writeFileSync, mkdirSync } from 'node:fs';
mkdirSync('shots', { recursive: true });
const chrome = spawn('google-chrome', ['--headless=new', '--no-sandbox', '--remote-debugging-port=9333', '--user-data-dir=/tmp/cprof', 'about:blank'], { stdio: 'ignore' });
let t; for (let i = 0; i < 50 && !t; i++) { await new Promise((r) => setTimeout(r, 200)); t = await fetch('http://127.0.0.1:9333/json').then((r) => r.json()).then((x) => x.find((y) => y.type === 'page')).catch(() => null); }
const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r) => { ws.onopen = r; }); let n = 0; const w = new Map(); const errs = [];
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (w.has(d.id)) { w.get(d.id)(d.result); w.delete(d.id); } if (d.method === 'Runtime.exceptionThrown') errs.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text); };
const c = (method, params = {}) => new Promise((r) => { w.set(++n, r); ws.send(JSON.stringify({ id: n, method, params })); });
const ev = async (e) => (await c('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true })).result.value;
await c('Runtime.enable'); await c('Page.enable');
for (const [name, width, dark] of [['desktop-light', 1280, false], ['desktop-dark', 1280, true], ['phone-light', 390, false]]) {
  await c('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 2, mobile: width < 500 });
  await c('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }] });
  await c('Page.navigate', { url: `http://127.0.0.1:8899/?${name}#/security` }); await new Promise((r) => setTimeout(r, 1800));
  if (name !== 'desktop-dark') await ev(`document.querySelectorAll('.qa-card details').forEach((d, i) => { if (i < 2) d.open = true; })`);
  console.log(name, await ev(`JSON.stringify({ h1: document.querySelector('h1')?.textContent, cards: document.querySelectorAll('.qa-card').length, badge: document.querySelector('[data-badge=securityRed]')?.textContent, over: document.documentElement.scrollWidth - innerWidth, wide: [...document.querySelectorAll('.qa-card *')].filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline').map((e) => e.className || e.tagName).slice(0, 5) })`));
  const h = await ev('document.documentElement.scrollHeight'); await c('Emulation.setDeviceMetricsOverride', { width, height: Math.min(h, 3400), deviceScaleFactor: width < 500 ? 2 : 1, mobile: width < 500 });
  await new Promise((r) => setTimeout(r, 400)); { const b = (await c('Page.captureScreenshot', { format: 'jpeg', quality: 72 })).data; for (let i = 0; i < b.length; i += 4000) console.log(`IMG ${name} ${b.slice(i, i + 4000)}`); }
}
console.log('page errors:', JSON.stringify(errs)); chrome.kill(); process.exit(errs.length ? 1 : 0);
