// A deliberately tiny, READ-ONLY IMAP4rev1 client (zero dependencies).
// Hopps only ever LOGINs, SELECTs (EXAMINE — read-only), SEARCHes and FETCHes
// with BODY.PEEK, so it can never mark, move or delete your mail.
import tls from 'node:tls';

const quote = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

export class Imap {
  constructor({ host, port = 993, timeout = 60_000 }) {
    this.host = host; this.port = port; this.timeout = timeout;
    this.buf = Buffer.alloc(0); this.n = 0; this.waiters = [];
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.sock = tls.connect({ host: this.host, port: this.port, servername: this.host }, () => {});
      this.sock.setTimeout(this.timeout, () => this.sock.destroy(new Error('IMAP timeout')));
      this.sock.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this.pump(); });
      this.sock.on('error', (e) => { reject(e); for (const w of this.waiters) w.reject(e); this.waiters = []; });
      this.sock.on('close', () => { for (const w of this.waiters) w.reject(new Error('IMAP connection closed')); this.waiters = []; });
      // greeting is an untagged response
      this.waiters.push({ tag: '*', resps: [], resolve, reject });
    });
  }

  // Pull one complete response (text + literals) off the buffer, or null.
  take() {
    let pos = 0; const parts = []; const literals = [];
    for (;;) {
      const crlf = this.buf.indexOf('\r\n', pos);
      if (crlf < 0) return null;
      const line = this.buf.subarray(pos, crlf).toString('utf8');
      const m = /\{(\d+)\}$/.exec(line);
      if (m) {
        const n = Number(m[1]);
        if (this.buf.length < crlf + 2 + n) return null;
        parts.push(line);
        literals.push(this.buf.subarray(crlf + 2, crlf + 2 + n));
        pos = crlf + 2 + n;
        continue;
      }
      parts.push(line);
      pos = crlf + 2;
      break;
    }
    const resp = { text: parts.join(''), literals: literals.map((b) => Buffer.from(b)) };
    this.buf = this.buf.subarray(pos);
    return resp;
  }

  pump() {
    let r;
    while ((r = this.take())) {
      const w = this.waiters[0];
      if (!w) continue;
      if (w.tag === '*') { this.waiters.shift(); w.resolve(r); continue; }
      if (r.text.startsWith(`${w.tag} `)) {
        this.waiters.shift();
        if (/^\S+ OK/i.test(r.text)) w.resolve({ status: r.text, resps: w.resps });
        else w.reject(new Error(`IMAP: ${r.text.replace(/LOGIN.*/i, 'LOGIN …')}`));
      } else w.resps.push(r);
    }
  }

  cmd(command) {
    // A dropped connection emits 'close' once: a command queued after it would never settle.
    if (!this.sock || this.sock.destroyed || this.sock.writableEnded) return Promise.reject(new Error('IMAP connection closed'));
    const tag = `h${++this.n}`;
    return new Promise((resolve, reject) => {
      this.waiters.push({ tag, resps: [], resolve, reject });
      this.sock.write(`${tag} ${command}\r\n`);
    });
  }

  login(user, pass) { return this.cmd(`LOGIN ${quote(user)} ${quote(pass)}`); }

  async examine(mailbox = 'INBOX') {
    const r = await this.cmd(`EXAMINE ${quote(mailbox)}`);
    const uv = r.resps.map((x) => /UIDVALIDITY (\d+)/i.exec(x.text)?.[1]).find(Boolean);
    return { uidValidity: uv || null };
  }

  async search(criteria) {
    const r = await this.cmd(`UID SEARCH ${criteria}`);
    return r.resps.filter((x) => /^\* SEARCH/i.test(x.text)).flatMap((x) => x.text.replace(/^\* SEARCH/i, '').trim().split(/\s+/)).filter(Boolean).map(Number);
  }

  // Returns [{uid, literals: [Buffer…]}]
  async fetch(uids, items) {
    if (!uids.length) return [];
    const r = await this.cmd(`UID FETCH ${uids.join(',')} (UID ${items})`);
    return r.resps.filter((x) => /^\* \d+ FETCH/i.test(x.text)).map((x) => ({ uid: Number(/UID (\d+)/i.exec(x.text)?.[1]), literals: x.literals }));
  }

  async logout() { try { await this.cmd('LOGOUT'); } catch { /* closing */ } this.sock?.end(); }
}

export const imapDate = (d) => {
  const m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${d.getUTCDate()}-${m[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
};
