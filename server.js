const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123'; // <-- isse badlo!
const R_URL = process.env.UPSTASH_REDIS_REST_URL, R_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const adminTokens = new Set();
const today = () => new Date().toISOString().slice(0, 10);
const lastDays = n => [...Array(n)].map((_, i) => new Date(Date.now() - (n - 1 - i) * 864e5).toISOString().slice(0, 10));
const mkStats = (total, attempts, counts, days) => {
  const dd = days.map((d, i) => ({ day: d, count: +counts[i] || 0 }));
  return { total: +total || 0, today: dd[dd.length - 1].count, days: dd, attempts: +attempts || 0 };
};

// ---------- Helpers ----------
const cleanName = n => String(n || '').trim().replace(/\s+/g, ' ').slice(0, 40);
const SECRET = process.env.SESSION_SECRET || (ADMIN_PASSWORD + '|karma-quiz');
const hashPw = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw, salt, 32, (e, k) => e ? rej(e) : res(k.toString('hex'))));
const sign = p => crypto.createHmac('sha256', SECRET).update(p).digest('hex');
const makeToken = key => { const p = Buffer.from(key).toString('base64url') + '.' + (Date.now() + 30 * 864e5); return p + '.' + sign(p); };
const readToken = t => {
  if (typeof t !== 'string') return null;
  const [b, exp, sig] = t.split('.'); if (!sig) return null;
  const ok = sign(b + '.' + exp);
  if (sig.length !== ok.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(ok))) return null;
  return +exp > Date.now() ? Buffer.from(b, 'base64url').toString() : null;
};
const ukey = n => 'n:' + n.toLowerCase();
const newPasskey = () => String(crypto.randomInt(100000, 1000000));
const touch = acc => { acc.count = (acc.count || 0) + 1; acc.last = new Date().toISOString(); acc.times = (acc.times || []).concat(acc.last).slice(-100); return acc; };
const byLast = (a, b) => (b.last || b.created || '').localeCompare(a.last || a.created || '');
const fails = new Map();
const blocked = k => { const f = fails.get(k); return f && f.n >= 8 && Date.now() - f.t < 15 * 60e3; };
const addFail = k => { const f = fails.get(k) || { n: 0, t: 0 }; f.n = Date.now() - f.t > 15 * 60e3 ? 1 : f.n + 1; f.t = Date.now(); fails.set(k, f); };

// ---------- Storage 1: Upstash Redis (permanent) ----------
const rc = async cmd => {
  const r = await fetch(R_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + R_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
  const j = await r.json(); if (j.error) throw new Error(j.error); return j.result;
};
const redis = {
  async quizzes() { const a = await rc(['HGETALL', 'quizzes']) || [], o = []; for (let i = 0; i < a.length; i += 2) o.push(JSON.parse(a[i + 1])); return o.sort((x, y) => (x.created || 0) - (y.created || 0)); },
  async quiz(id) { const v = await rc(['HGET', 'quizzes', id]); return v ? JSON.parse(v) : null; },
  async putQuiz(q) { await rc(['HSET', 'quizzes', q.id, JSON.stringify(q)]); },
  async delQuiz(id) { await rc(['HDEL', 'quizzes', id]); await rc(['DEL', 'results:' + id]); },
  async addResult(r) { await rc(['RPUSH', 'results:' + r.quizId, JSON.stringify(r)]); await rc(['INCR', 'attempts']); },
  async results(id) { return ((await rc(['LRANGE', 'results:' + id, 0, -1])) || []).map(x => JSON.parse(x)).reverse(); },
  async account(k) { const v = await rc(['HGET', 'accounts', k]); return v ? JSON.parse(v) : null; },
  async putAccount(a) { await rc(['HSET', 'accounts', ukey(a.name), JSON.stringify(a)]); },
  async accounts() { const a = await rc(['HGETALL', 'accounts']) || [], o = []; for (let i = 0; i < a.length; i += 2) o.push(JSON.parse(a[i + 1])); return o; },
  async putImage(id, v) { await rc(['SET', 'img:' + id, v]); },
  async getImage(id) { return rc(['GET', 'img:' + id]); },
  async visit() { await rc(['INCR', 'visits:total']); await rc(['HINCRBY', 'visits:days', today(), 1]); },
  async stats() {
    const days = lastDays(7);
    const [t, a, c] = await Promise.all([rc(['GET', 'visits:total']), rc(['GET', 'attempts']), rc(['HMGET', 'visits:days', ...days])]);
    return mkStats(t, a, c, days);
  }
};

// ---------- Storage 2: local file (sirf testing ke liye, deploy par mit sakti hai) ----------
const DB = path.join(__dirname, 'data.json');
const load = () => fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB)) : { quizzes: [], results: [], visits: { total: 0, days: {} }, accounts: {} };
const save = d => fs.writeFileSync(DB, JSON.stringify(d, null, 1));
const file = {
  async quizzes() { return load().quizzes; },
  async quiz(id) { return load().quizzes.find(x => x.id === id) || null; },
  async putQuiz(q) { const d = load(), i = d.quizzes.findIndex(x => x.id === q.id); if (i < 0) d.quizzes.push(q); else d.quizzes[i] = q; save(d); },
  async delQuiz(id) { const d = load(); d.quizzes = d.quizzes.filter(x => x.id !== id); d.results = d.results.filter(x => x.quizId !== id); save(d); },
  async addResult(r) { const d = load(); d.results.push(r); save(d); },
  async results(id) { return load().results.filter(x => x.quizId === id).reverse(); },
  async account(k) { return (load().accounts || {})[k] || null; },
  async putAccount(a) { const d = load(); d.accounts = d.accounts || {}; d.accounts[ukey(a.name)] = a; save(d); },
  async accounts() { return Object.values(load().accounts || {}); },
  async putImage(id, v) { const d = load(); d.images = d.images || {}; d.images[id] = v; save(d); },
  async getImage(id) { return (load().images || {})[id] || null; },
  async visit() { const d = load(); d.visits = d.visits || { total: 0, days: {} }; d.visits.total++; d.visits.days[today()] = (d.visits.days[today()] || 0) + 1; save(d); },
  async stats() { const d = load(), v = d.visits || { total: 0, days: {} }, days = lastDays(7); return mkStats(v.total, d.results.length, days.map(x => v.days[x]), days); }
};
const db = (R_URL && R_TOKEN) ? redis : file;

// ---------- Helpers ----------
const SUBJECTS = ['PHYSICS', 'CHEMISTRY', 'MATH', 'BIOLOGY'];
const clean = b => {
  const questions = (b.questions || []).map(q => ({
    text: String(q.text || '').slice(0, 500),
    img: /^\/img\/[a-f0-9]{16}$/.test(q.img || '') ? q.img : '',
    options: (q.options || []).map(o => String(o).slice(0, 200)).filter(Boolean),
    answer: Number(q.answer) || 0
  })).filter(q => (q.text || q.img) && q.options.length >= 2 && q.answer < q.options.length);
  const type = b.type === 'mock' ? 'mock' : 'quiz';
  return { type, duration: type === 'mock' ? Math.min(600, Math.max(1, Number(b.duration) || 60)) : 0, subject: SUBJECTS.includes(b.subject) ? b.subject : '', title: String(b.title || '').slice(0, 120), description: String(b.description || '').slice(0, 500), questions };
};
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const readBody = req => new Promise(resolve => {
  let s = ''; req.on('data', c => { s += c; if (s.length > 1e6) req.destroy(); });
  req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { resolve({}); } });
});
// ---------- API ----------
async function api(req, res, url) {
  const m = req.method, p = url.pathname;
  const body = (m === 'POST' || m === 'PUT') ? await readBody(req) : {};
  let r;

  if (m === 'POST' && p === '/api/register') {
    const name = cleanName(body.name), pw = String(body.password || '');
    if (name.length < 2) return send(res, 400, { error: 'Naam kam se kam 2 akshar ka likho' });
    if (pw.length < 4 || pw.length > 100) return send(res, 400, { error: 'Password kam se kam 4 akshar ka rakho' });
    if (await db.account(ukey(name))) return send(res, 409, { error: 'Ye naam pehle se hai. Login karo ya doosra naam chuno.' });
    const salt = crypto.randomBytes(16).toString('hex');
    await db.putAccount({ name, salt, hash: await hashPw(pw, salt), passkey: newPasskey(), created: new Date().toISOString(), count: 0, times: [], attempts: [] });
    return send(res, 200, { token: makeToken(ukey(name)), name });
  }
  if (m === 'POST' && p === '/api/login') {
    const name = cleanName(body.name), k = ukey(name);
    if (blocked(k)) return send(res, 429, { error: 'Bahut galat koshish. 15 minute baad try karo.' });
    const a = await db.account(k);
    if (!a || (await hashPw(String(body.password || ''), a.salt)) !== a.hash) { addFail(k); return send(res, 401, { error: 'Naam ya password galat hai' }); }
    return send(res, 200, { token: makeToken(k), name: a.name });
  }

  // --- admin login ---
  if (m === 'POST' && p === '/api/admin/login') {
    if (blocked('admin')) return send(res, 429, { error: 'Bahut galat koshish. 15 minute baad try karo.' });
    if (body.password !== ADMIN_PASSWORD) { addFail('admin'); return send(res, 401, { error: 'Galat password' }); }
    const t = crypto.randomBytes(24).toString('hex'); adminTokens.add(t);
    return send(res, 200, { token: t });
  }

  // --- admin ---
  if (p.startsWith('/api/admin/')) {
    if (!adminTokens.has(req.headers['x-token'])) return send(res, 401, { error: 'Unauthorized' });
    if (m === 'GET' && p === '/api/admin/stats') return send(res, 200, await db.stats());
    if (m === 'POST' && p === '/api/admin/image') {
      const d = String(body.data || '');
      if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(d) || d.length > 450000) return send(res, 400, { error: 'Photo bahut badi hai ya format sahi nahi' });
      const id = crypto.randomBytes(8).toString('hex'); await db.putImage(id, d);
      return send(res, 200, { url: '/img/' + id });
    }
    if (m === 'GET' && p === '/api/admin/users')
      return send(res, 200, (await db.accounts()).map(({ salt, hash, ...u }) => ({ ...u, key: ukey(u.name) })).sort(byLast));
    if (m === 'POST' && p === '/api/admin/users/passkey') {
      const a = await db.account(String(body.key || ''));
      if (!a) return send(res, 404, { error: 'User nahi mila' });
      const pk = String(body.passkey || '').trim() || newPasskey();
      if (pk.length < 4 || pk.length > 20) return send(res, 400, { error: 'Passkey 4 se 20 akshar ki ho' });
      a.passkey = pk; await db.putAccount(a); return send(res, 200, { passkey: pk });
    }
    if (m === 'POST' && p === '/api/admin/users/reset') {
      const a = await db.account(String(body.key || '')), pw = String(body.password || '');
      if (!a) return send(res, 404, { error: 'User nahi mila' });
      if (pw.length < 4) return send(res, 400, { error: 'Password kam se kam 4 akshar ka ho' });
      a.salt = crypto.randomBytes(16).toString('hex'); a.hash = await hashPw(pw, a.salt);
      await db.putAccount(a); return send(res, 200, { ok: true });
    }
    if (m === 'GET' && p === '/api/admin/quizzes') return send(res, 200, await db.quizzes());
    if (m === 'POST' && p === '/api/admin/quizzes') {
      const q = { id: crypto.randomBytes(4).toString('hex'), created: Date.now(), ...clean(body) };
      if (q.type === 'quiz' && !q.subject) return send(res, 400, { error: 'Subject chuno (Physics/Chemistry/Math/Biology)' });
      if (!q.title || !q.questions.length) return send(res, 400, { error: 'Title aur kam se kam 1 valid question chahiye' });
      await db.putQuiz(q); return send(res, 200, q);
    }
    if (m === 'PUT' && (r = p.match(/^\/api\/admin\/quizzes\/(\w+)$/))) {
      const old = await db.quiz(r[1]);
      if (!old) return send(res, 404, { error: 'Not found' });
      const q = { id: r[1], created: old.created, ...clean(body) };
      if (q.type === 'quiz' && !q.subject) return send(res, 400, { error: 'Subject chuno (Physics/Chemistry/Math/Biology)' });
      if (!q.title || !q.questions.length) return send(res, 400, { error: 'Title aur kam se kam 1 valid question chahiye' });
      await db.putQuiz(q); return send(res, 200, q);
    }
    if (m === 'DELETE' && (r = p.match(/^\/api\/admin\/quizzes\/(\w+)$/))) { await db.delQuiz(r[1]); return send(res, 200, { ok: true }); }
    if (m === 'GET' && (r = p.match(/^\/api\/admin\/results\/(\w+)$/))) return send(res, 200, await db.results(r[1]));
    return send(res, 404, { error: 'Not found' });
  }

  // --- logged-in users only ---
  const key = readToken(req.headers['x-user']);
  const me = key ? await db.account(key) : null;
  if (!me) return send(res, 401, { error: 'Pehle login karo' });
  const passOk = () => !!me.passkey && String(req.headers['x-pass'] || '') === me.passkey;
  const needPass = () => send(res, 403, { error: 'PASSKEY' });
  const brief = q => ({ id: q.id, type: q.type || 'quiz', subject: q.subject || '', duration: q.duration || 0, title: q.title, description: q.description, count: q.questions.length });

  if (m === 'POST' && p === '/api/visit') {
    if (body.count) { await db.visit(); await db.putAccount(touch(me)); }
    return send(res, 200, { name: me.name });
  }
  if (m === 'POST' && p === '/api/mockpass') {
    if (blocked('pk:' + key)) return send(res, 429, { error: 'Bahut galat koshish. 15 minute baad try karo.' });
    if (!me.passkey || String(body.passkey || '').trim() !== me.passkey) { addFail('pk:' + key); return send(res, 422, { error: 'Passkey galat hai. Admin se sahi passkey lo.' }); }
    return send(res, 200, { ok: true });
  }
  if (m === 'GET' && p === '/api/quizzes') return send(res, 200, (await db.quizzes()).filter(q => q.type !== 'mock').map(brief));
  if (m === 'GET' && p === '/api/mocks') {
    if (!passOk()) return needPass();
    return send(res, 200, (await db.quizzes()).filter(q => q.type === 'mock').map(brief));
  }
  if (m === 'GET' && (r = p.match(/^\/api\/quizzes\/(\w+)$/))) {
    const q = await db.quiz(r[1]);
    if (!q) return send(res, 404, { error: 'Quiz nahi mila' });
    if (q.type === 'mock' && !passOk()) return needPass();
    return send(res, 200, { id: q.id, type: q.type || 'quiz', duration: q.duration || 0, title: q.title, description: q.description, questions: q.questions.map(({ text, img, options }) => ({ text, img: img || '', options })) });
  }
  if (m === 'POST' && (r = p.match(/^\/api\/quizzes\/(\w+)\/submit$/))) {
    const q = await db.quiz(r[1]);
    if (!q) return send(res, 404, { error: 'Quiz nahi mila' });
    const mock = q.type === 'mock';
    if (mock && !passOk()) return needPass();
    const answers = Array.isArray(body.answers) ? body.answers : [];
    const review = q.questions.map((x, i) => ({ correct: x.answer, chosen: Number.isInteger(answers[i]) ? answers[i] : null }));
    const total = q.questions.length, correct = review.filter(v => v.chosen === v.correct).length;
    const attempted = review.filter(v => v.chosen !== null).length, wrong = attempted - correct;
    const marks = mock ? correct * 4 - wrong : correct, max = mock ? total * 4 : total, at = new Date().toISOString();
    await db.addResult({ quizId: q.id, name: me.name, score: marks, total: max, mock, correct, wrong, at });
    me.attempts = (me.attempts || []).concat({ quiz: q.title, mock, score: marks, total: max, correct, wrong, at }).slice(-100);
    await db.putAccount(me);
    return send(res, 200, { score: marks, total: max, mock, marks, max, correct, wrong, attempted, unattempted: total - attempted, review });
  }
  send(res, 404, { error: 'Not found' });
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const im = url.pathname.match(/^\/img\/([a-f0-9]{16})$/);
  if (im) return db.getImage(im[1]).then(v => {
    const x = v && v.match(/^data:(image\/\w+);base64,(.+)$/);
    if (!x) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': x[1], 'Cache-Control': 'public, max-age=31536000' }); res.end(Buffer.from(x[2], 'base64'));
  }).catch(() => { res.writeHead(500); res.end(); });
  if (url.pathname.startsWith('/api/')) return api(req, res, url).catch(e => { console.error(e); send(res, 500, { error: 'Server error' }); });
  const f = [path.join(__dirname, 'public', 'index.html'), path.join(__dirname, 'index.html')].find(x => fs.existsSync(x)) || '';
  fs.readFile(f, (err, data) => {
    if (err) { res.writeHead(500); return res.end('index.html nahi mila'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(data);
  });
}).listen(process.env.PORT || 3000, () => console.log('Running | storage: ' + (db === redis ? 'Upstash Redis (permanent)' : 'local file (temporary)')));
