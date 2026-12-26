const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

// Load .env locally if present (without overriding existing env vars)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  }
}

const PORT = Number(process.env.PORT) || 3000;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function getApiKey(req) {
  const envKey = (process.env.GEMINI_API_KEY || '').trim();
  if (envKey) return envKey;
  const headerKey = req.headers['x-gemini-key'];
  return typeof headerKey === 'string' ? headerKey.trim() : '';
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('So‘rov hajmi juda katta.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error('Noto‘g‘ri JSON formati.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

async function callGeminiJson(prompt, apiKey) {
  if (!apiKey) {
    throw Object.assign(
      new Error("Serverda GEMINI_API_KEY sozlanmagan. Render Environment Variables bo'limiga GEMINI_API_KEY qo'shing yoki kalitni kiriting."),
      { status: 401 }
    );
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json' }
    })
  });

  const data = await resp.json().catch(() => null);
  if (!resp.ok) {
    const msg = data?.error?.message || '';
    if (resp.status === 429) {
      throw Object.assign(new Error("Gemini API limiti tugadi, birozdan keyin urinib ko'ring."), { status: 429 });
    }
    if (resp.status === 401 || resp.status === 403 || (resp.status === 400 && /api\s*key/i.test(msg))) {
      throw Object.assign(new Error("Gemini API kaliti noto'g'ri yoki faol emas."), { status: 401 });
    }
    throw Object.assign(new Error(msg || `Gemini API xatosi (${resp.status})`), { status: resp.status });
  }

  const raw = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('').trim();
  if (!raw) {
    throw Object.assign(new Error("Gemini javob qaytarmadi, qayta urinib ko'ring."), { status: 502 });
  }

  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(cleaned);
  } catch {
    throw Object.assign(new Error("Gemini javobini JSON sifatida o'qib bo'lmadi."), { status: 502 });
  }
}

function extractArray(parsed, keyName) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed[keyName])) return parsed[keyName];
  if (parsed && typeof parsed === 'object') {
    const found = Object.values(parsed).find(Array.isArray);
    if (found) return found;
  }
  return null;
}

async function handleGenerate(req, res) {
  const body = await readBody(req);
  const questions = Array.isArray(body.questions) ? body.questions.map(q => String(q || '').trim()).filter(Boolean) : [];
  if (!questions.length) {
    return sendJson(res, 400, { error: 'Savollar yuborilmadi.' });
  }
  if (questions.length > 20) {
    return sendJson(res, 400, { error: "Bir so'rovda ko'pi bilan 20 ta savol yuborish mumkin." });
  }

  const prompt =
    "Quyidagi har bir savol uchun test tuz: bitta aniq to'g'ri javob va uchta ishonarli, lekin noto'g'ri variant. " +
    "Savol matnini o'zgartirma, javoblarni savol tilida yoz. " +
    'Faqat JSON massiv qaytar: [{"q":"savol","correct":"to\'g\'ri javob","wrong":["xato 1","xato 2","xato 3"]}]. ' +
    'Savollar: ' + JSON.stringify(questions);

  const parsed = await callGeminiJson(prompt, getApiKey(req));
  const arr = extractArray(parsed, 'items');
  if (!arr) {
    return sendJson(res, 502, { error: 'AI kutilgan formatda javob qaytarmadi.' });
  }

  const items = arr
    .filter(x => x && x.q && x.correct && Array.isArray(x.wrong) && x.wrong.length)
    .map(x => ({
      q: String(x.q).trim(),
      correct: String(x.correct).trim(),
      wrong: x.wrong.map(w => String(w).trim()).filter(Boolean)
    }));

  sendJson(res, 200, { items });
}

async function handleSolve(req, res) {
  const body = await readBody(req);
  const rawQuestions = Array.isArray(body.questions) ? body.questions : [];
  const questions = rawQuestions
    .map(item => {
      if (typeof item === 'string') return { q: item.trim(), options: [] };
      return {
        q: String(item?.q || '').trim(),
        options: Array.isArray(item?.options) ? item.options.map(o => String(o || '').trim()).filter(Boolean) : []
      };
    })
    .filter(item => item.q);

  if (!questions.length) {
    return sendJson(res, 400, { error: 'Savollar yuborilmadi.' });
  }
  if (questions.length > 15) {
    return sendJson(res, 400, { error: "Bir so'rovda ko'pi bilan 15 ta savol yuborish mumkin." });
  }

  const prompt =
    "Quyidagi har bir savolga aniq va to'g'ri javob top. " +
    "Agar savolda variantlar (options) berilgan bo'lsa, ular orasidan to'g'ri variantning 0-indeksini (correctIndex) va matnini (answer) ko'rsat. " +
    "Agar variantlar berilmagan bo'lsa (options bo'sh bo'lsa), correctIndex ni null qil va answer ga to'liq to'g'ri javobni yoz. " +
    "Har bir javob uchun explanation maydoniga savol tilida qisqa, tushunarli izoh yoz. " +
    'Faqat JSON massiv qaytar: [{"q":"savol","correctIndex":0,"answer":"to\'g\'ri javob","explanation":"qisqa izoh"}]. ' +
    'Savollar: ' + JSON.stringify(questions);

  const parsed = await callGeminiJson(prompt, getApiKey(req));
  const arr = extractArray(parsed, 'answers');
  if (!arr) {
    return sendJson(res, 502, { error: 'AI kutilgan formatda javob qaytarmadi.' });
  }

  const answers = arr.map((x, idx) => {
    const src = questions[idx];
    const hasOpts = src && src.options.length > 0;
    let correctIndex = Number.isInteger(x?.correctIndex) ? x.correctIndex : null;
    if (hasOpts && (correctIndex === null || correctIndex < 0 || correctIndex >= src.options.length)) {
      correctIndex = 0;
    }
    if (!hasOpts) correctIndex = null;
    return {
      q: String(x?.q || src?.q || '').trim(),
      options: src ? src.options : [],
      correctIndex,
      answer: String(x?.answer || (correctIndex !== null ? src.options[correctIndex] : '')).trim(),
      explanation: String(x?.explanation || '').trim()
    };
  });

  sendJson(res, 200, { answers });
}

function serveStatic(req, res) {
  const reqPath = (req.url || '/').split('?')[0];
  const relPath = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
  const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, safePath);

  if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    const fallback = path.join(PUBLIC_DIR, 'index.html');
    if (fs.existsSync(fallback)) {
      res.writeHead(200, { 'Content-Type': MIME_TYPES['.html'] });
      fs.createReadStream(fallback).pipe(res);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  try {
    if (req.method === 'GET' && urlPath === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        hasKey: Boolean(getApiKey(req)),
        model: GEMINI_MODEL
      });
    }
    if (req.method === 'POST' && urlPath === '/api/generate') {
      return await handleGenerate(req, res);
    }
    if (req.method === 'POST' && urlPath === '/api/solve') {
      return await handleSolve(req, res);
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      return serveStatic(req, res);
    }
    sendJson(res, 405, { error: 'Method not allowed' });
  } catch (err) {
    const status = Number(err?.status) || 500;
    sendJson(res, status, { error: err?.message || 'Server xatosi yuz berdi.' });
  }
});

server.listen(PORT, () => {
  console.log(`Quiz-test server running on http://localhost:${PORT}`);
});
