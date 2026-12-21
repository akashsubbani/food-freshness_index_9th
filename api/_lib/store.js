/*
  Storage layer for the FreshScan Vercel API.
  Uses an Upstash Redis database over its REST API (no npm packages needed).
  Add it in Vercel: Project > Storage > Create Database > Upstash for Redis.
  Vercel then sets KV_REST_API_URL and KV_REST_API_TOKEN (or the UPSTASH_* names).

  ADMIN_PIN (Environment Variable, recommended): needed to change labels,
  add or delete training photos, and read or clear the scan history.
  Anyone with the link can still check food (that only reads the model).
*/
'use strict';

const LABELS = 'fs:labels';   // string: JSON array of labels
const SAMPLES = 'fs:samples'; // hash: sample id -> JSON {id, labelId, emb, thumb, at}
const SCANS = 'fs:scans';     // list: newest first, JSON per check
const MAX_SAMPLES = 5000; // each photo is stored with up to 3 automatic variations
const MAX_SCANS = 1000;
const STATUSES = ['fresh', 'soon', 'spoiled', 'other'];

const err = (status, message) => Object.assign(new Error(message), { status });

function redisConfig() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url: url.replace(/\/$/, ''), token } : null;
}

async function pipeline(commands) {
  const cfg = redisConfig();
  if (!cfg) throw err(503, 'No database connected');
  const r = await fetch(cfg.url + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + cfg.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
  });
  if (!r.ok) throw err(502, 'Database error ' + r.status);
  const out = await r.json();
  const bad = out.find((x) => x && x.error);
  if (bad) throw err(502, 'Database error: ' + bad.error);
  return out.map((x) => x.result);
}

const str = (v, max) => String(v == null ? '' : v).slice(0, max).trim();
const parse = (s) => { try { return JSON.parse(s); } catch (e) { return null; } };
const ID = /^[a-z0-9_-]{1,40}$/i;
const B64 = /^[A-Za-z0-9+/=]+$/;

function cleanLabel(l) {
  l = l || {};
  const id = str(l.id, 40);
  if (!ID.test(id)) throw err(400, 'Bad label id');
  const name = str(l.name, 40);
  if (!name) throw err(400, 'Label name missing');
  const status = STATUSES.includes(l.status) ? l.status : 'other';
  return { id, name, status, food: str(l.food, 40) };
}

function cleanSample(s) {
  s = s || {};
  const id = str(s.id, 40), labelId = str(s.labelId, 40);
  if (!ID.test(id) || !ID.test(labelId)) throw err(400, 'Bad sample id');
  const emb = String(s.emb || '');
  if (!emb || emb.length > 4000 || !B64.test(emb)) throw err(400, 'Bad embedding');
  let thumb = String(s.thumb || '');
  if (thumb && (!/^data:image\/(jpeg|webp|png);base64,[A-Za-z0-9+/=]+$/.test(thumb) || thumb.length > 20000)) thumb = '';
  const group = str(s.group, 40);
  return { id, labelId, emb, thumb, at: Number(s.at) || Date.now(), group: ID.test(group) ? group : id, mv: str(s.mv, 20) };
}

function cleanScan(s) {
  s = s || {};
  const verdicts = ['fresh', 'soon', 'spoiled', 'other', 'unsure'];
  let thumb = String(s.thumb || '');
  if (thumb && (!/^data:image\/(jpeg|webp|png);base64,[A-Za-z0-9+/=]+$/.test(thumb) || thumb.length > 12000)) thumb = '';
  const num = (v, lo, hi) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.max(lo, Math.min(hi, Number(v))) : null);
  return {
    at: Number(s.at) || Date.now(),
    verdict: verdicts.includes(s.verdict) ? s.verdict : 'unsure',
    index: num(s.index, 0, 100),
    label: str(s.label, 40),
    food: str(s.food, 40),
    confidence: num(s.confidence, 0, 1),
    source: ['upload', 'belt'].includes(s.source) ? s.source : 'camera',
    thumb,
  };
}

async function getLabels() {
  const [raw] = await pipeline([['GET', LABELS]]);
  const list = parse(raw);
  return Array.isArray(list) ? list : null;
}

async function saveLabels(labels) {
  if (!Array.isArray(labels) || labels.length > 60) throw err(400, 'Send 1 to 60 labels');
  const clean = labels.map(cleanLabel);
  if (new Set(clean.map((l) => l.id)).size !== clean.length) throw err(400, 'Duplicate label id');
  // Drop photos of labels that no longer exist.
  const keep = new Set(clean.map((l) => l.id));
  const samples = await listSamples();
  const gone = samples.filter((s) => !keep.has(s.labelId)).map((s) => s.id);
  const cmds = [['SET', LABELS, JSON.stringify(clean)]];
  if (gone.length) cmds.push(['HDEL', SAMPLES, ...gone]);
  await pipeline(cmds);
  return { labels: clean, removedSamples: gone.length };
}

async function listSamples() {
  const [flat] = await pipeline([['HGETALL', SAMPLES]]);
  const list = [];
  // Upstash returns HGETALL as [field, value, field, value, ...]
  for (let i = 1; i < (flat || []).length; i += 2) { const s = parse(flat[i]); if (s) list.push(s); }
  return list.sort((a, b) => a.at - b.at);
}

async function addSamples(items) {
  const clean = (Array.isArray(items) ? items : [items]).slice(0, 40).map(cleanSample);
  if (!clean.length) return [];
  const [count] = await pipeline([['HLEN', SAMPLES]]);
  if ((count || 0) + clean.length > MAX_SAMPLES) throw err(400, 'Too many photos (limit ' + MAX_SAMPLES + '). Delete some first.');
  await pipeline([['HSET', SAMPLES, ...clean.flatMap((s) => [s.id, JSON.stringify(s)])]]);
  return clean.map((s) => s.id);
}

async function deleteSamples(ids) {
  ids = (ids || []).map((x) => str(x, 40)).filter((x) => ID.test(x));
  if (ids.length) await pipeline([['HDEL', SAMPLES, ...ids]]);
  return ids.length;
}

async function listScans(limit) {
  const [rows] = await pipeline([['LRANGE', SCANS, '0', String(Math.max(1, Math.min(MAX_SCANS, Number(limit) || 200)) - 1)]]);
  return (rows || []).map(parse).filter(Boolean);
}

async function addScan(s) {
  const c = cleanScan(s);
  await pipeline([['LPUSH', SCANS, JSON.stringify(c)], ['LTRIM', SCANS, '0', String(MAX_SCANS - 1)]]);
  return c;
}

async function clearScans() { await pipeline([['DEL', SCANS]]); }

// ---- request helpers ----
function adminOk(req) {
  const pin = process.env.ADMIN_PIN;
  if (!pin) return true;
  return String(req.headers['x-admin-pin'] || '') === String(pin);
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  if (req.body !== undefined) return typeof req.body === 'string' ? parse(req.body) : req.body;
  let data = '';
  for await (const chunk of req) { data += chunk; if (data.length > 1500000) throw err(413, 'Request too large'); }
  return data ? parse(data) : null;
}

/*
  route({ GET: {admin:false, fn}, POST: {admin:true, fn}, ... })
  admin:true handlers need the ADMIN_PIN header (when ADMIN_PIN is set).
*/
function route(handlers) {
  return async (req, res) => {
    try {
      const h = handlers[req.method];
      if (!h) return send(res, 405, { error: 'Method not allowed' });
      if (h.admin && !adminOk(req)) return send(res, 401, { error: 'Wrong or missing admin PIN' });
      const query = new URL(req.url, 'http://x').searchParams;
      const body = ['POST', 'PUT'].includes(req.method) ? await readBody(req) : null;
      return send(res, 200, await h.fn({ query, body }));
    } catch (e) {
      return send(res, e.status || 500, { error: e.message || 'Server error' });
    }
  };
}

module.exports = {
  redisConfig, getLabels, saveLabels, listSamples, addSamples, deleteSamples,
  listScans, addScan, clearScans, adminOk, send, route, cleanLabel, cleanSample, cleanScan,
};
