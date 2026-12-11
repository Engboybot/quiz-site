const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const DB = path.join(__dirname, 'data.json');
const load = () => fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB)) : { quizzes: [], results: [] };
const save = d => fs.writeFileSync(DB, JSON.stringify(d, null, 1));
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123'; // <-- isse badlo!
const tokens = new Set();

const clean = b => {
  const questions = (b.questions || []).map(q => ({
    text: String(q.text || '').slice(0, 500),
    options: (q.options || []).map(o => String(o).slice(0, 200)).filter(Boolean),
    answer: Number(q.answer) || 0
  })).filter(q => q.text && q.options.length >= 2 && q.answer < q.options.length);
  return { title: String(b.title || '').slice(0, 120), description: String(b.description || '').slice(0, 500), questions };
};

const send = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
};

const readBody = req => new Promise(resolve => {
  let s = '';
  req.on('data', c => { s += c; if (s.length > 1e6) req.destroy(); });
  req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { resolve({}); } });
});

async function api(req, res, url) {
  const m = req.method, p = url.pathname, d = load();
  const body = (m === 'POST' || m === 'PUT') ? await readBody(req) : {};
  let r;

  // ---------- Public ----------
  if (m === 'GET' && p === '/api/quizzes')
    return send(res, 200, d.quizzes.map(q => ({ id: q.id, title: q.title, description: q.description, count: q.questions.length })));

  if (m === 'GET' && (r = p.match(/^\/api\/quizzes\/(\w+)$/))) {
    const q = d.quizzes.find(x => x.id === r[1]);
    if (!q) return send(res, 404, { error: 'Quiz nahi mila' });
    return send(res, 200, { id: q.id, title: q.title, description: q.description,
      questions: q.questions.map(({ text, options }) => ({ text, options })) });
  }

  if (m === 'POST' && (r = p.match(/^\/api\/quizzes\/(\w+)\/submit$/))) {
    const q = d.quizzes.find(x => x.id === r[1]);
    if (!q) return send(res, 404, { error: 'Quiz nahi mila' });
    const answers = body.answers || [];
    const review = q.questions.map((x, i) => ({ correct: x.answer, chosen: answers[i] ?? null }));
    const score = review.filter(v => v.chosen === v.correct).length;
    d.results.push({ quizId: q.id, name: String(body.name || 'Anonymous').slice(0, 60), score, total: q.questions.length, at: new Date().toISOString() });
    save(d);
    return send(res, 200, { score, total: q.questions.length, review });
  }

  // ---------- Admin ----------
  if (m === 'POST' && p === '/api/admin/login') {
    if (body.password !== ADMIN_PASSWORD) return send(res, 401, { error: 'Galat password' });
    const t = crypto.randomBytes(24).toString('hex'); tokens.add(t);
    return send(res, 200, { token: t });
  }
  if (!p.startsWith('/api/admin/')) return send(res, 404, { error: 'Not found' });
  if (!tokens.has(req.headers['x-token'])) return send(res, 401, { error: 'Unauthorized' });

  if (m === 'GET' && p === '/api/admin/quizzes') return send(res, 200, d.quizzes);

  if (m === 'POST' && p === '/api/admin/quizzes') {
    const q = { id: crypto.randomBytes(4).toString('hex'), ...clean(body) };
    if (!q.title || !q.questions.length) return send(res, 400, { error: 'Title aur kam se kam 1 valid question chahiye' });
    d.quizzes.push(q); save(d); return send(res, 200, q);
  }
  if (m === 'PUT' && (r = p.match(/^\/api\/admin\/quizzes\/(\w+)$/))) {
    const i = d.quizzes.findIndex(x => x.id === r[1]);
    if (i < 0) return send(res, 404, { error: 'Not found' });
    const q = { id: r[1], ...clean(body) };
    if (!q.title || !q.questions.length) return send(res, 400, { error: 'Title aur kam se kam 1 valid question chahiye' });
    d.quizzes[i] = q; save(d); return send(res, 200, q);
  }
  if (m === 'DELETE' && (r = p.match(/^\/api\/admin\/quizzes\/(\w+)$/))) {
    d.quizzes = d.quizzes.filter(x => x.id !== r[1]);
    d.results = d.results.filter(x => x.quizId !== r[1]);
    save(d); return send(res, 200, { ok: true });
  }
  if (m === 'GET' && (r = p.match(/^\/api\/admin\/results\/(\w+)$/)))
    return send(res, 200, d.results.filter(x => x.quizId === r[1]).reverse());

  send(res, 404, { error: 'Not found' });
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/api/')) return api(req, res, url).catch(() => send(res, 500, { error: 'Server error' }));
  const file = [path.join(__dirname, 'public', 'index.html'), path.join(__dirname, 'index.html')].find(f => fs.existsSync(f)) || ''; // public/ ya root, dono chalenge
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(500); return res.end('index.html nahi mila'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(data);
  });
}).listen(process.env.PORT || 3000, () => console.log('Running'));
