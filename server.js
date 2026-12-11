const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123'; // <-- isse badlo!
const R_URL = process.env.UPSTASH_REDIS_REST_URL, R_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const tokens = new Set();
const today = () => new Date().toISOString().slice(0, 10);
const lastDays = n => [...Array(n)].map((_, i) => new Date(Date.now() - (n - 1 - i) * 864e5).toISOString().slice(0, 10));
const mkStats = (total, attempts, counts, days) => {
  const dd = days.map((d, i) => ({ day: d, count: +counts[i] || 0 }));
  return { total: +total || 0, today: dd[dd.length - 1].count, days: dd, attempts: +attempts || 0 };
};

const cleanName = n => String(n || '').trim().replace(/\s+/g, ' ').slice(0, 40);
const ukey = n => 'u:' + n.toLowerCase();
const userUpdate = (u, name) => {
  const now = new Date().toISOString();
  u = u || { name, count: 0, first: now, times: [] };
  u.name = name; u.count++; u.last = now; u.times.push(now);
  if (u.times.length > 100) u.times = u.times.slice(-100);
  return u;
};
const byLast = (a, b) => (b.last || '').localeCompare(a.last || '');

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
  async visit(name) {
    await rc(['INCR', 'visits:total']); await rc(['HINCRBY', 'visits:days', today(), 1]);
    if (name) { const k = ukey(name), v = await rc(['HGET', 'users', k]); await rc(['HSET', 'users', k, JSON.stringify(userUpdate(v ? JSON.parse(v) : null, name))]); }
  },
  async users() { const a = await rc(['HGETALL', 'users']) || [], o = []; for (let i = 0; i < a.length; i += 2) o.push(JSON.parse(a[i + 1])); return o.sort(byLast); },
  async stats() {
    const days = lastDays(7);
    const [t, a, c] = await Promise.all([rc(['GET', 'visits:total']), rc(['GET', 'attempts']), rc(['HMGET', 'visits:days', ...days])]);
    return mkStats(t, a, c, days);
  }
};

// ---------- Storage 2: local file (sirf testing ke liye, deploy par mit sakti hai) ----------
const DB = path.join(__dirname, 'data.json');
const load = () => fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB)) : { quizzes: [], results: [], visits: { total: 0, days: {} } };
const save = d => fs.writeFileSync(DB, JSON.stringify(d, null, 1));
const file = {
  async quizzes() { return load().quizzes; },
  async quiz(id) { return load().quizzes.find(x => x.id === id) || null; },
  async putQuiz(q) { const d = load(), i = d.quizzes.findIndex(x => x.id === q.id); if (i < 0) d.quizzes.push(q); else d.quizzes[i] = q; save(d); },
  async delQuiz(id) { const d = load(); d.quizzes = d.quizzes.filter(x => x.id !== id); d.results = d.results.filter(x => x.quizId !== id); save(d); },
  async addResult(r) { const d = load(); d.results.push(r); save(d); },
  async results(id) { return load().results.filter(x => x.quizId === id).reverse(); },
  async visit(name) {
    const d = load(); d.visits = d.visits || { total: 0, days: {} }; d.visits.total++; d.visits.days[today()] = (d.visits.days[today()] || 0) + 1;
    if (name) { d.users = d.users || {}; const k = ukey(name); d.users[k] = userUpdate(d.users[k], name); }
    save(d);
  },
  async users() { return Object.values(load().users || {}).sort(byLast); },
  async stats() { const d = load(), v = d.visits || { total: 0, days: {} }, days = lastDays(7); return mkStats(v.total, d.results.length, days.map(x => v.days[x]), days); }
};
const db = (R_URL && R_TOKEN) ? redis : file;

// ---------- Helpers ----------
const clean = b => {
  const questions = (b.questions || []).map(q => ({
    text: String(q.text || '').slice(0, 500),
    options: (q.options || []).map(o => String(o).slice(0, 200)).filter(Boolean),
    answer: Number(q.answer) || 0
  })).filter(q => q.text && q.options.length >= 2 && q.answer < q.options.length);
  return { title: String(b.title || '').slice(0, 120), description: String(b.description || '').slice(0, 500), questions };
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

  if (m === 'GET' && p === '/api/quizzes')
    return send(res, 200, (await db.quizzes()).map(q => ({ id: q.id, title: q.title, description: q.description, count: q.questions.length })));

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
    const score = review.filter(v => v.chosen === v.correct).length;
    await db.addResult({ quizId: q.id, name: String(body.name || 'Anonymous').slice(0, 60), score, total: q.questions.length, at: new Date().toISOString() });
    return send(res, 200, { score, total: q.questions.length, review });
  }

  if (m === 'POST' && p === '/api/visit') { await db.visit(cleanName(body.name)); return send(res, 200, { ok: true }); }

  if (m === 'POST' && p === '/api/admin/login') {
    if (body.password !== ADMIN_PASSWORD) return send(res, 401, { error: 'Galat password' });
    const t = crypto.randomBytes(24).toString('hex'); tokens.add(t);
    return send(res, 200, { token: t });
  }
  if (!p.startsWith('/api/admin/')) return send(res, 404, { error: 'Not found' });
  if (!tokens.has(req.headers['x-token'])) return send(res, 401, { error: 'Unauthorized' });

  if (m === 'GET' && p === '/api/admin/users') return send(res, 200, await db.users());
  if (m === 'GET' && p === '/api/admin/stats') return send(res, 200, await db.stats());
  if (m === 'GET' && p === '/api/admin/quizzes') return send(res, 200, await db.quizzes());

  if (m === 'POST' && p === '/api/admin/quizzes') {
    const q = { id: crypto.randomBytes(4).toString('hex'), created: Date.now(), ...clean(body) };
    if (!q.title || !q.questions.length) return send(res, 400, { error: 'Title aur kam se kam 1 valid question chahiye' });
    await db.putQuiz(q); return send(res, 200, q);
  }
  if (m === 'PUT' && (r = p.match(/^\/api\/admin\/quizzes\/(\w+)$/))) {
    const old = await db.quiz(r[1]);
    if (!old) return send(res, 404, { error: 'Not found' });
    const q = { id: r[1], created: old.created, ...clean(body) };
    if (!q.title || !q.questions.length) return send(res, 400, { error: 'Title aur kam se kam 1 valid question chahiye' });
    await db.putQuiz(q); return send(res, 200, q);
  }
  if (m === 'DELETE' && (r = p.match(/^\/api\/admin\/quizzes\/(\w+)$/))) { await db.delQuiz(r[1]); return send(res, 200, { ok: true }); }
  if (m === 'GET' && (r = p.match(/^\/api\/admin\/results\/(\w+)$/))) return send(res, 200, await db.results(r[1]));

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
