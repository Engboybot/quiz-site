const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123'; // <-- isse badlo!
const SECRET = process.env.SESSION_SECRET || (ADMIN_PASSWORD + '|karma-quiz');
const R_URL = process.env.UPSTASH_REDIS_REST_URL, R_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const adminTokens = new Set();
const today = () => new Date().toISOString().slice(0, 10);
const lastDays = n => [...Array(n)].map((_, i) => new Date(Date.now() - (n - 1 - i) * 864e5).toISOString().slice(0, 10));
const mkStats = (total, attempts, counts, days) => {
  const dd = days.map((d, i) => ({ day: d, count: +counts[i] || 0 }));
  return { total: +total || 0, today: dd[dd.length - 1].count, days: dd, attempts: +attempts || 0 };
};

// ---------- Auth helpers ----------
const hashPw = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw, salt, 32, (e, k) => e ? rej(e) : res(k.toString('hex'))));
const sign = p => crypto.createHmac('sha256', SECRET).update(p).digest('hex');
const makeToken = phone => { const p = phone + '.' + (Date.now() + 30 * 864e5); return p + '.' + sign(p); };
const readToken = t => {
  if (typeof t !== 'string') return null;
  const [phone, exp, sig] = t.split('.'); if (!sig) return null;
  const ok = sign(phone + '.' + exp);
  if (sig.length !== ok.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(ok))) return null;
  return +exp > Date.now() ? phone : null;
};
const cleanPhone = p => { let d = String(p || '').replace(/\D/g, ''); if (d.length === 12 && d.startsWith('91')) d = d.slice(2); return /^[6-9]\d{9}$/.test(d) ? d : null; };
const cleanName = n => String(n || '').trim().replace(/\s+/g, ' ').slice(0, 40);
const fails = new Map();
const blocked = k => { const f = fails.get(k); return f && f.n >= 8 && Date.now() - f.t < 15 * 60e3; };
const addFail = k => { const f = fails.get(k) || { n: 0, t: 0 }; f.n = Date.now() - f.t > 15 * 60e3 ? 1 : f.n + 1; f.t = Date.now(); fails.set(k, f); };
const touch = acc => { acc.count = (acc.count || 0) + 1; acc.last = new Date().toISOString(); acc.times = (acc.times || []).concat(acc.last).slice(-100); return acc; };
const byLast = (a, b) => (b.last || b.created || '').localeCompare(a.last || a.created || '');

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
  async visit() { await rc(['INCR', 'visits:total']); await rc(['HINCRBY', 'visits:days', today(), 1]); },
  async account(phone) { const v = await rc(['HGET', 'accounts', phone]); return v ? JSON.parse(v) : null; },
  async putAccount(a) { await rc(['HSET', 'accounts', a.phone, JSON.stringify(a)]); },
  async accounts() { const a = await rc(['HGETALL', 'accounts']) || [], o = []; for (let i = 0; i < a.length; i += 2) o.push(JSON.parse(a[i + 1])); return o; },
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
  async visit() { const d = load(); d.visits = d.visits || { total: 0, days: {} }; d.visits.total++; d.visits.days[today()] = (d.visits.days[today()] || 0) + 1; save(d); },
  async account(phone) { return (load().accounts || {})[phone] || null; },
  async putAccount(a) { const d = load(); d.accounts = d.accounts || {}; d.accounts[a.phone] = a; save(d); },
  async accounts() { return Object.values(load().accounts || {}); },
  async stats() { const d = load(), v = d.visits || { total: 0, days: {} }, days = lastDays(7); return mkStats(v.total, d.results.length, days.map(x => v.days[x]), days); }
};
const db = (R_URL && R_TOKEN) ? redis : file;

// ---------- Helpers ----------
const SUBJECTS = ['PHYSICS', 'CHEMISTRY', 'MATH', 'BIOLOGY'];
const clean = b => {
  const questions = (b.questions || []).map(q => ({
    text: String(q.text || '').slice(0, 500),
    options: (q.options || []).map(o => String(o).slice(0, 200)).filter(Boolean),
    answer: Number(q.answer) || 0
  })).filter(q => q.text && q.options.length >= 2 && q.answer < q.options.length);
  return { subject: SUBJECTS.includes(b.subject) ? b.subject : '', title: String(b.title || '').slice(0, 120), description: String(b.description || '').slice(0, 500), questions };
};
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const readBody = req => new Promise(resolve => {
  let s = ''; req.on('data', c => { s += c; if (s.length > 1e6) req.destroy(); });
  req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { resolve({}); } });
});
const newAccount = async (name, phone, password) => {
  const salt = crypto.randomBytes(16).toString('hex');
  return { phone, name, salt, hash: await hashPw(password, salt), created: new Date().toISOString(), count: 0, times: [], attempts: [] };
};

// ---------- API ----------
async function api(req, res, url) {
  const m = req.method, p = url.pathname;
  const body = (m === 'POST' || m === 'PUT') ? await readBody(req) : {};
  let r;

  // --- register / login ---
  if (m === 'POST' && p === '/api/register') {
    const name = cleanName(body.name), phone = cleanPhone(body.phone), pw = String(body.password || '');
    if (name.length < 2) return send(res, 400, { error: 'Naam kam se kam 2 akshar ka likho' });
    if (!phone) return send(res, 400, { error: 'Sahi 10 digit mobile number likho' });
    if (pw.length < 6 || pw.length > 100) return send(res, 400, { error: 'Password kam se kam 6 akshar ka rakho' });
    if (await db.account(phone)) return send(res, 409, { error: 'Ye number pehle se registered hai. Login karo.' });
    await db.putAccount(await newAccount(name, phone, pw));
    return send(res, 200, { token: makeToken(phone), name });
  }
  if (m === 'POST' && p === '/api/login') {
    const phone = cleanPhone(body.phone), pw = String(body.password || '');
    if (!phone) return send(res, 400, { error: 'Sahi 10 digit mobile number likho' });
    if (blocked(phone)) return send(res, 429, { error: 'Bahut galat koshish. 15 minute baad try karo.' });
    const a = await db.account(phone);
    if (!a || (await hashPw(pw, a.salt)) !== a.hash) { addFail(phone); return send(res, 401, { error: 'Number ya password galat hai' }); }
    return send(res, 200, { token: makeToken(phone), name: a.name });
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
    if (m === 'GET' && p === '/api/admin/users')
      return send(res, 200, (await db.accounts()).map(({ salt, hash, ...u }) => u).sort(byLast));
    if (m === 'POST' && p === '/api/admin/users/reset') {
      const a = await db.account(cleanPhone(body.phone) || ''), pw = String(body.password || '');
      if (!a) return send(res, 404, { error: 'User nahi mila' });
      if (pw.length < 6) return send(res, 400, { error: 'Password kam se kam 6 akshar ka ho' });
      a.salt = crypto.randomBytes(16).toString('hex'); a.hash = await hashPw(pw, a.salt);
      await db.putAccount(a); return send(res, 200, { ok: true });
    }
    if (m === 'GET' && p === '/api/admin/quizzes') return send(res, 200, await db.quizzes());
    if (m === 'POST' && p === '/api/admin/quizzes') {
      const q = { id: crypto.randomBytes(4).toString('hex'), created: Date.now(), ...clean(body) };
      if (!q.subject) return send(res, 400, { error: 'Subject chuno (Physics/Chemistry/Math/Biology)' });
      if (!q.title || !q.questions.length) return send(res, 400, { error: 'Title aur kam se kam 1 valid question chahiye' });
      await db.putQuiz(q); return send(res, 200, q);
    }
    if (m === 'PUT' && (r = p.match(/^\/api\/admin\/quizzes\/(\w+)$/))) {
      const old = await db.quiz(r[1]);
      if (!old) return send(res, 404, { error: 'Not found' });
      const q = { id: r[1], created: old.created, ...clean(body) };
      if (!q.subject) return send(res, 400, { error: 'Subject chuno (Physics/Chemistry/Math/Biology)' });
      if (!q.title || !q.questions.length) return send(res, 400, { error: 'Title aur kam se kam 1 valid question chahiye' });
      await db.putQuiz(q); return send(res, 200, q);
    }
    if (m === 'DELETE' && (r = p.match(/^\/api\/admin\/quizzes\/(\w+)$/))) { await db.delQuiz(r[1]); return send(res, 200, { ok: true }); }
    if (m === 'GET' && (r = p.match(/^\/api\/admin\/results\/(\w+)$/))) return send(res, 200, await db.results(r[1]));
    return send(res, 404, { error: 'Not found' });
  }

  // --- logged-in users only ---
  const phone = readToken(req.headers['x-user']);
  const me = phone ? await db.account(phone) : null;
  if (!me) return send(res, 401, { error: 'Pehle login karo' });

  if (m === 'POST' && p === '/api/visit') {
    if (body.count) { await db.visit(); await db.putAccount(touch(me)); }
    return send(res, 200, { name: me.name });
  }
  if (m === 'GET' && p === '/api/quizzes')
    return send(res, 200, (await db.quizzes()).map(q => ({ id: q.id, subject: q.subject || '', title: q.title, description: q.description, count: q.questions.length })));

  if (m === 'GET' && (r = p.match(/^\/api\/quizzes\/(\w+)$/))) {
    const q = await db.quiz(r[1]);
    if (!q) return send(res, 404, { error: 'Quiz nahi mila' });
    return send(res, 200, { id: q.id, title: q.title, description: q.description, questions: q.questions.map(({ text, options }) => ({ text, options })) });
  }
  if (m === 'POST' && (r = p.match(/^\/api\/quizzes\/(\w+)\/submit$/))) {
    const q = await db.quiz(r[1]);
    if (!q) return send(res, 404, { error: 'Quiz nahi mila' });
    const answers = body.answers || [];
    const review = q.questions.map((x, i) => ({ correct: x.answer, chosen: answers[i] ?? null }));
    const score = review.filter(v => v.chosen === v.correct).length, at = new Date().toISOString();
    await db.addResult({ quizId: q.id, name: me.name, phone: me.phone, score, total: q.questions.length, at });
    me.attempts = (me.attempts || []).concat({ quiz: q.title, score, total: q.questions.length, at }).slice(-100);
    await db.putAccount(me);
    return send(res, 200, { score, total: q.questions.length, review });
  }
  send(res, 404, { error: 'Not found' });
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/api/')) return api(req, res, url).catch(e => { console.error(e); send(res, 500, { error: 'Server error' }); });
  const f = [path.join(__dirname, 'public', 'index.html'), path.join(__dirname, 'index.html')].find(x => fs.existsSync(x)) || '';
  fs.readFile(f, (err, data) => {
    if (err) { res.writeHead(500); return res.end('index.html nahi mila'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(data);
  });
}).listen(process.env.PORT || 3000, () => console.log('Running | storage: ' + (db === redis ? 'Upstash Redis (permanent)' : 'local file (temporary)')));
