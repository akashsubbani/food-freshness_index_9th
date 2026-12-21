/*
  FreshScan classifier maths (no TensorFlow here, so it can be tested in Node).

  Each training photo becomes a 1280-number "embedding" from MobileNet.
  We store it compactly (normalised, then 1 byte per number) and classify a
  new photo by finding the most similar training photos (k-nearest neighbours
  with cosine similarity). Adding photos is the training: no slow epochs.
*/
(function (root) {
  'use strict';

  const STATUS = {
    fresh:   { name: 'Fresh',    score: 100 },
    soon:    { name: 'Eat soon', score: 50 },
    spoiled: { name: 'Spoiled',  score: 0 },
    other:   { name: 'Not food', score: null },
  };

  function normalize(v) {
    let s = 0;
    for (let i = 0; i < v.length; i++) s += v[i] * v[i];
    const n = Math.sqrt(s) || 1;
    const out = new Float32Array(v.length);
    for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
    return out;
  }

  // ---- base64 that works in the browser and in Node ----
  function bytesToB64(bytes) {
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function b64ToBytes(b64) {
    if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(b64, 'base64'));
    const s = atob(b64), out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  // Normalised vector -> int8 -> base64 (1280 numbers become ~1.7 KB of text).
  // Each value is scaled by the vector's largest value, kept in the first 4 bytes.
  function encode(vec) {
    const v = normalize(vec);
    let max = 0;
    for (let i = 0; i < v.length; i++) max = Math.max(max, Math.abs(v[i]));
    max = max || 1;
    const bytes = new Uint8Array(4 + v.length);
    new DataView(bytes.buffer).setFloat32(0, max, true);
    const q = new Int8Array(bytes.buffer, 4);
    for (let i = 0; i < v.length; i++) q[i] = Math.round((v[i] / max) * 127);
    return bytesToB64(bytes);
  }
  function decode(b64) {
    const bytes = b64ToBytes(b64);
    const max = new DataView(bytes.buffer, bytes.byteOffset).getFloat32(0, true);
    const q = new Int8Array(bytes.buffer, bytes.byteOffset + 4, bytes.length - 4);
    const v = new Float32Array(q.length);
    for (let i = 0; i < q.length; i++) v[i] = (q[i] / 127) * max;
    return normalize(v);
  }

  function dot(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * b[i];
    return s;
  }

  /*
    classify(query, samples, labels, opts)
      query   : Float32Array (any scale; normalised here)
      samples : [{ labelId, vec: Float32Array (normalised) }]
      labels  : [{ id, name, status, food }]
    Returns { ranked, top, status, index, verdict, nearest, sure } or null if untrained.
  */
  function classify(query, samples, labels, opts) {
    opts = opts || {};
    const known = new Map(labels.map((l) => [l.id, l]));
    const pool = samples.filter((s) => known.has(s.labelId));
    if (!pool.length) return null;
    const q = normalize(query);
    const scored = pool.map((s) => ({ labelId: s.labelId, sim: dot(q, s.vec) })).sort((a, b) => b.sim - a.sim);

    // k grows with the data, but never lets one big label drown a small one.
    const counts = new Map();
    pool.forEach((s) => counts.set(s.labelId, (counts.get(s.labelId) || 0) + 1));
    const k = opts.k || Math.max(1, Math.min(7, Math.round(Math.sqrt(pool.length))));
    const votes = new Map();
    scored.slice(0, k).forEach((n) => {
      // Sharper weight for closer matches; divide by label size so balance doesn't matter much.
      const w = Math.exp((n.sim - 1) * 12) / Math.sqrt(counts.get(n.labelId));
      votes.set(n.labelId, (votes.get(n.labelId) || 0) + w);
    });
    const total = [...votes.values()].reduce((a, b) => a + b, 0) || 1;
    const ranked = labels
      .filter((l) => counts.has(l.id))
      .map((l) => ({ labelId: l.id, name: l.name, status: l.status, food: l.food || '', p: (votes.get(l.id) || 0) / total }))
      .sort((a, b) => b.p - a.p);

    const top = ranked[0];
    const nearest = scored[0].sim;
    const sure = nearest >= (opts.minSimilarity || 0.55);

    // Freshness index: probability-weighted score of fresh / eat soon / spoiled labels.
    let sw = 0, sp = 0;
    ranked.forEach((r) => {
      const sc = (STATUS[r.status] || STATUS.other).score;
      if (sc !== null) { sw += r.p * sc; sp += r.p; }
    });
    const otherP = ranked.filter((r) => r.status === 'other').reduce((a, r) => a + r.p, 0);
    const index = sp > 0 ? Math.round(sw / sp) : null;

    let verdict;
    if (!sure) verdict = 'unsure';
    else if (otherP >= 0.5 || index === null) verdict = 'other';
    else verdict = verdictFor(index);

    return { ranked, top, index, verdict, nearest, sure, confidence: top.p };
  }

  function verdictFor(index) {
    if (index >= 70) return 'fresh';
    if (index >= 40) return 'soon';
    return 'spoiled';
  }

  // Leave-one-out test: classify each photo against all the OTHER photos.
  // A photo's automatic variations share its "group", so they are left out with it.
  function selfTest(samples, labels) {
    const ids = labels.map((l) => l.id);
    const byLabel = new Map(labels.map((l) => [l.id, { label: l, right: 0, total: 0 }]));
    const confusion = {};
    ids.forEach((a) => { confusion[a] = {}; ids.forEach((b) => { confusion[a][b] = 0; }); });
    const groups = new Map();
    samples.forEach((s) => {
      if (!byLabel.has(s.labelId)) return;
      const g = s.group || s.id || s;
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(s);
    });
    let right = 0, total = 0;
    groups.forEach((members, g) => {
      const probe = members.find((m) => !m.aug) || members[0];
      const rest = samples.filter((s) => (s.group || s.id || s) !== g);
      const r = classify(probe.vec, rest, labels, { minSimilarity: -1 });
      if (!r) return;
      const row = byLabel.get(probe.labelId);
      row.total++; total++;
      confusion[probe.labelId][r.top.labelId]++;
      if (r.top.labelId === probe.labelId) { row.right++; right++; }
    });
    return {
      accuracy: total ? right / total : null, right, total, confusion,
      perLabel: [...byLabel.values()].filter((r) => r.total).map((r) => ({ id: r.label.id, name: r.label.name, right: r.right, total: r.total })),
    };
  }

  // Average several embeddings (frames / crops of the same food) into one.
  function average(vecs) {
    const out = new Float32Array(vecs[0].length);
    vecs.forEach((v) => { const n = normalize(v); for (let i = 0; i < n.length; i++) out[i] += n[i]; });
    return normalize(out);
  }

  const api = { STATUS, normalize, encode, decode, classify, verdictFor, selfTest, average };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.FreshKNN = api;
})(typeof self !== 'undefined' ? self : this);
