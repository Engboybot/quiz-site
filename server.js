const express = require('express'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const DB = path.join(__dirname, 'data.json');
const load = () => fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB)) : { quizzes: [], results: [] };
const save = d => fs.writeFileSync(DB, JSON.stringify(d, null, 1));
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123'; // <-- isse badlo!
const tokens = new Set();
const auth = (req, res, next) => tokens.has(req.headers['x-token']) ? next() : res.status(401).json({ error: 'Unauthorized' });

const clean = b => {
  const questions = (b.questions || []).map(q => ({
    text: String(q.text || '').slice(0, 500),
    options: (q.options || []).map(o => String(o).slice(0, 200)).filter(Boolean),
    answer: Number(q.answer) || 0
  })).filter(q => q.text && q.options.length >= 2 && q.answer < q.options.length);
  return { title: String(b.title || '').slice(0, 120), description: String(b.description || '').slice(0, 500), questions };
};

// ---------- Public ----------
app.get('/api/quizzes', (req, res) =>
  res.json(load().quizzes.map(q => ({ id: q.id, title: q.title, description: q.description, count: q.questions.length }))));

app.get('/api/quizzes/:id', (req, res) => {
  const q = load().quizzes.find(x => x.id === req.params.id);
  if (!q) return res.status(404).json({ error: 'Quiz nahi mila' });
  res.json({ id: q.id, title: q.title, description: q.description,
    questions: q.questions.map(({ text, options }) => ({ text, options })) });
});

app.post('/api/quizzes/:id/submit', (req, res) => {
  const d = load(), q = d.quizzes.find(x => x.id === req.params.id);
  if (!q) return res.status(404).json({ error: 'Quiz nahi mila' });
  const answers = req.body.answers || [];
  const review = q.questions.map((x, i) => ({ correct: x.answer, chosen: answers[i] ?? null }));
  const score = review.filter(r => r.chosen === r.correct).length;
  d.results.push({ quizId: q.id, name: String(req.body.name || 'Anonymous').slice(0, 60), score, total: q.questions.length, at: new Date().toISOString() });
  save(d);
  res.json({ score, total: q.questions.length, review });
});

// ---------- Admin ----------
app.post('/api/admin/login', (req, res) => {
  if (req.body.password !== ADMIN_PASSWORD) return res.status(401).json({ error: 'Galat password' });
  const t = crypto.randomBytes(24).toString('hex'); tokens.add(t); res.json({ token: t });
});
app.get('/api/admin/quizzes', auth, (req, res) => res.json(load().quizzes));
app.post('/api/admin/quizzes', auth, (req, res) => {
  const d = load(), q = { id: crypto.randomBytes(4).toString('hex'), ...clean(req.body) };
  if (!q.title || !q.questions.length) return res.status(400).json({ error: 'Title aur kam se kam 1 valid question chahiye' });
  d.quizzes.push(q); save(d); res.json(q);
});
app.put('/api/admin/quizzes/:id', auth, (req, res) => {
  const d = load(), i = d.quizzes.findIndex(x => x.id === req.params.id);
  if (i < 0) return res.status(404).json({ error: 'Not found' });
  const q = { id: req.params.id, ...clean(req.body) };
  if (!q.title || !q.questions.length) return res.status(400).json({ error: 'Title aur kam se kam 1 valid question chahiye' });
  d.quizzes[i] = q; save(d); res.json(q);
});
app.delete('/api/admin/quizzes/:id', auth, (req, res) => {
  const d = load();
  d.quizzes = d.quizzes.filter(x => x.id !== req.params.id);
  d.results = d.results.filter(r => r.quizId !== req.params.id);
  save(d); res.json({ ok: true });
});
app.get('/api/admin/results/:id', auth, (req, res) =>
  res.json(load().results.filter(r => r.quizId === req.params.id).reverse()));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Running on http://localhost:' + PORT));
