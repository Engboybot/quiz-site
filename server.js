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

  // --- public ---
  if (m === 'POST' && p === '/api/visit') { if (body.count) await db.visit(); return send(res, 200, { ok: true }); }
  if (m === 'GET' && p === '/api/quizzes')
    return send(res, 200, (await db.quizzes()).map(q => ({ id: q.id, type: q.type || 'quiz', subject: q.subject || '', duration: q.duration || 0, title: q.title, description: q.description, count: q.questions.length })));
  if (m === 'GET' && (r = p.match(/^\/api\/quizzes\/(\w+)$/))) {
    const q = await db.quiz(r[1]);
    if (!q) return send(res, 404, { error: 'Quiz nahi mila' });
    return send(res, 200, { id: q.id, type: q.type || 'quiz', duration: q.duration || 0, title: q.title, description: q.description, questions: q.questions.map(({ text, img, options }) => ({ text, img: img || '', options })) });
  }
  if (m === 'POST' && (r = p.match(/^\/api\/quizzes\/(\w+)\/submit$/))) {
    const q = await db.quiz(r[1]);
    if (!q) return send(res, 404, { error: 'Quiz nahi mila' });
    const answers = body.answers || [];
    const review = q.questions.map((x, i) => ({ correct: x.answer, chosen: answers[i] ?? null }));
    const score = review.filter(v => v.chosen === v.correct).length;
    await db.addResult({ quizId: q.id, name: cleanName(body.name) || 'Anonymous', score, total: q.questions.length, at: new Date().toISOString() });
    return send(res, 200, { score, total: q.questions.length, review });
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
