// npm test: classifier maths + API (against an in-memory Redis).
'use strict';
const assert = require('assert');
const K = require('../js/knn.js');
const { createFakeRedis } = require('./fake_redis');

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ok  ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + e.message); }
}

// Fake embeddings: two clusters in 1280-d space.
function rnd(seed) { let s = seed; return () => ((s = (s * 16807) % 2147483647) / 2147483647); }
function cluster(center, n, seed) {
  const r = rnd(seed);
  return Array.from({ length: n }, () => Float32Array.from(center, (c) => c + (r() - 0.5) * 0.6));
}
const r0 = rnd(1);
const A = Float32Array.from({ length: 1280 }, () => r0());
const B = Float32Array.from({ length: 1280 }, () => r0());
const labels = [
  { id: 'fresh', name: 'Fresh', status: 'fresh' },
  { id: 'soon', name: 'Eat soon', status: 'soon' },
  { id: 'spoiled', name: 'Spoiled', status: 'spoiled' },
];
const samples = [
  ...cluster(A, 20, 2).map((v) => ({ labelId: 'fresh', vec: K.decode(K.encode(v)) })),
  ...cluster(B, 20, 3).map((v) => ({ labelId: 'spoiled', vec: K.decode(K.encode(v)) })),
];

function mockRes() {
  return { statusCode: 0, headers: {}, body: '', setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body = b; } };
}
async function call(mod, method, url, body, headers) {
  const res = mockRes();
  await require('../api/' + mod)({ method, url, headers: headers || {}, body }, res);
  return { status: res.statusCode, data: JSON.parse(res.body) };
}

(async () => {
  console.log('Classifier');
  await t('encode/decode keeps the vector (cosine > 0.999)', () => {
    const v = cluster(A, 1, 9)[0], d = K.decode(K.encode(v)), n = K.normalize(v);
    let s = 0; for (let i = 0; i < n.length; i++) s += n[i] * d[i];
    assert(s > 0.999, 'cosine ' + s);
    assert(K.encode(v).length < 1800);
  });
  await t('fresh-looking photo -> Fresh, high index', () => {
    const r = K.classify(cluster(A, 1, 11)[0], samples, labels);
    assert.strictEqual(r.verdict, 'fresh'); assert(r.index >= 70);
  });
  await t('spoiled-looking photo -> Spoiled, low index', () => {
    const r = K.classify(cluster(B, 1, 12)[0], samples, labels);
    assert.strictEqual(r.verdict, 'spoiled'); assert(r.index < 40);
  });
  await t('labels without photos are ignored', () => {
    const r = K.classify(cluster(A, 1, 13)[0], samples, labels);
    assert(!r.ranked.some((x) => x.labelId === 'soon'));
  });
  await t('unlike anything taught -> Not sure', () => {
    const odd = Float32Array.from({ length: 1280 }, (_, i) => (i % 2 ? 1 : -1));
    assert.strictEqual(K.classify(odd, samples, labels).verdict, 'unsure');
  });
  await t('nothing taught -> null', () => assert.strictEqual(K.classify(A, [], labels), null));
  await t('"Not food" label wins -> verdict other', () => {
    const l2 = labels.concat([{ id: 'nf', name: 'Not food', status: 'other' }]);
    const s2 = samples.map((s) => (s.labelId === 'spoiled' ? { ...s, labelId: 'nf' } : s));
    assert.strictEqual(K.classify(cluster(B, 1, 14)[0], s2, l2).verdict, 'other');
  });
  await t('self test reports 100% on separable data', () => {
    const r = K.selfTest(samples, labels);
    assert.strictEqual(r.accuracy, 1); assert.strictEqual(r.total, 40);
  });
  await t('self test leaves out a photo together with its variations', () => {
    // Each "photo" has 4 near-identical variations; grouped test must not cheat with them.
    const lone = [];
    cluster(A, 3, 21).forEach((v, i) => {
      lone.push({ id: 'g' + i, group: 'g' + i, labelId: 'fresh', vec: K.normalize(v) });
      for (let j = 0; j < 4; j++) lone.push({ id: 'g' + i + 'v' + j, group: 'g' + i, labelId: 'fresh', vec: K.normalize(v), aug: true });
    });
    const r = K.selfTest(lone.concat(samples.filter((s) => s.labelId === 'spoiled')), labels);
    assert.strictEqual(r.total, 3 + 20, 'one test per photo group');
    assert.strictEqual(r.confusion.fresh.fresh + r.confusion.fresh.spoiled, 3);
  });
  await t('confusion matrix counts mix-ups', () => {
    const r = K.selfTest(samples, labels);
    assert.strictEqual(r.confusion.fresh.fresh, 20); assert.strictEqual(r.confusion.spoiled.fresh, 0);
  });
  await t('averaging views keeps the answer', () => {
    const views = cluster(B, 4, 31);
    assert.strictEqual(K.classify(K.average(views), samples, labels).verdict, 'spoiled');
  });
  await t('verdict bands 70 / 40', () => {
    assert.strictEqual(K.verdictFor(70), 'fresh'); assert.strictEqual(K.verdictFor(69), 'soon');
    assert.strictEqual(K.verdictFor(40), 'soon'); assert.strictEqual(K.verdictFor(39), 'spoiled');
  });

  console.log('Conveyor demo');
  const belt = () => {
    const out = [], d = require('../js/demo.js').create((l) => out.push(l));
    return { out, say: d.receive, run: (ms) => { for (let i = 0; i < ms; i += 20) d.step(20); }, has: (l) => out.includes(l) };
  };
  await t('good card: servo stays put, card rides to the end', () => {
    const b = belt(); b.say('R|fresh|90|x'); b.run(6000);
    assert(b.has('DONE|1|fresh|belt')); assert(!b.out.some((l) => l.startsWith('GATE')));
  });
  await t('spoiled card: servo closes, card goes in the tray, servo opens', () => {
    const b = belt(); b.say('R|spoiled|5|x'); b.run(100);
    assert(b.has('GATE|1|1')); assert(!b.has('GATE|0')); b.run(5500);
    assert(b.has('DONE|1|spoiled|spoiled')); assert(b.has('GATE|0'));
  });
  await t('servo stays closed for the travel time at the motor speed', () => {
    for (const rpm of [20, 40, 60]) {
      const b = belt(); b.say('RPM|' + rpm); b.say('R|spoiled|5|x'); b.say('STOP'); b.run(3000);
      assert(b.has('GATE|1|1') && !b.has('GATE|0'), 'closed while the belt is stopped');
      const ms = 10000 * 30 / rpm; b.say('RUN'); b.run(ms - 100); assert(!b.has('GATE|0'), `too short at ${rpm}`);
      b.run(200); assert(b.has('GATE|0') && b.has('DONE|1|spoiled|spoiled'), `too long at ${rpm}`);
    }
  });
  await t('a check that finds food runs the belt for the rotation time', () => {
    for (const v of ['fresh', 'soon', 'spoiled']) {
      const b = belt(), stopped = () => b.has('STATE|stopped'); b.say(`R|${v}|5|x`); assert(b.has('STATE|on|15000'));
      b.run(14900); assert(!stopped()); b.run(200); assert(stopped());
      b.out.length = 0; b.say('CFG|2000|8000|7000'); b.say(`R|${v}|5|x`); b.run(6900); assert(!stopped()); b.run(200); assert(stopped());
    }
  });
  await t('a second check starts the rotation time again', () => {
    const b = belt(); b.say('R|fresh|90|x'); b.run(10000); b.say('R|fresh|90|x'); b.run(14900); assert(!b.has('STATE|stopped')); b.run(200); assert(b.has('STATE|stopped'));
  });
  await t('slow motor: the belt runs on until the card has passed the servo', () => {
    const b = belt(); b.say('RPM|15'); b.say('R|spoiled|5|x'); b.run(19800); assert(!b.has('STATE|stopped')); b.run(400);
    assert(b.has('DONE|1|spoiled|spoiled') && b.has('GATE|0') && b.has('STATE|stopped'));
  });
  await t('no food or not sure: the belt stays off; Motor on runs until Motor off', () => {
    for (const v of ['other', 'unsure']) { const b = belt(); b.say(`R|${v}||x`); b.run(3000); assert(!b.out.some((l) => l.startsWith('STATE'))); }
    const b = belt(); b.say('RUN'); b.run(60000); b.say('R|fresh|90|x'); b.run(60000); assert.strictEqual(b.out.filter((l) => l.startsWith('STATE')).join(), 'STATE|on|0');
    b.say('STOP'); b.run(60000); assert.strictEqual(b.out.pop(), 'STATE|stopped');
  });
  await t('same card checked again replaces its result; no food frees the number', () => {
    const b = belt(); b.say('R|spoiled|5|x'); b.say('R|fresh|90|x'); assert(b.has('CARD|1|spoiled|1') && b.has('CARD|1|fresh|0'));
    b.say('R|other||'); assert(b.has('EMPTY|1')); b.say('R|soon|50|x'); assert(b.has('CARD|1|soon|0'));
    b.say('RUN'); b.run(100); b.say('R|fresh|90|x'); assert(b.has('CARD|2|fresh|0'));
  });
  await t('motor direction: only changes while stopped, is remembered, forgets cards', () => {
    const b = belt(), last = () => b.out.filter((l) => l.startsWith('HELLO')).pop();
    b.say('R|spoiled|5|x'); b.say('DIR|B'); assert(b.has('ERR|Stop the belt first')); b.say('STOP'); b.say('DIR|B');
    assert(last().endsWith('|15000|1')); b.say('RUN'); b.run(9000); assert(!b.out.some((l) => l.startsWith('DONE')));
    b.say('STOP'); b.say('DIR|F'); assert(last().endsWith('|15000|0'));
  });
  await t('motor test: turns, stops by itself, forgets cards', () => {
    const b = belt(); b.say('RUN'); b.say('R|spoiled|5|x'); b.say('TMOTOR|B|1000');
    assert(b.has('ERR|Stop the belt first')); b.say('STOP'); b.out.length = 0; b.say('TMOTOR|B|1000'); b.run(1100);
    assert.strictEqual(b.out[0], 'STATE|testing|B'); assert(b.has('STATE|stopped'));
    b.say('RUN'); b.run(9000); assert(!b.out.some((l) => l.startsWith('DONE')));
  });

  console.log('API');
  process.env.KV_REST_API_URL = 'http://fake';
  process.env.KV_REST_API_TOKEN = 'test-token';
  global.fetch = createFakeRedis().fetchImpl;
  const emb = K.encode(A);
  await t('health shows redis, no PIN', async () => {
    const r = await call('health', 'GET', '/api/health');
    assert.strictEqual(r.data.storage, 'redis'); assert.strictEqual(r.data.pinRequired, false);
  });
  await t('model is empty at first', async () => {
    const r = await call('model', 'GET', '/api/model');
    assert.strictEqual(r.data.labels, null); assert.deepStrictEqual(r.data.samples, []);
  });
  await t('save labels + add samples + read back', async () => {
    assert.strictEqual((await call('model', 'POST', '/api/model', { labels })).status, 200);
    const add = await call('samples', 'POST', '/api/samples', { samples: [
      { id: 's1', labelId: 'fresh', emb, thumb: 'data:image/jpeg;base64,AAAA' },
      { id: 's2', labelId: 'spoiled', emb, thumb: 'javascript:alert(1)' },
      { id: 's2v1', group: 's2', labelId: 'spoiled', emb, thumb: '' },
    ] });
    assert.deepStrictEqual(add.data.added, ['s1', 's2', 's2v1']);
    const m = (await call('model', 'GET', '/api/model')).data;
    assert.strictEqual(m.labels.length, 3); assert.strictEqual(m.samples.length, 3);
    assert.strictEqual(m.samples.find((s) => s.id === 's2v1').group, 's2'); assert.strictEqual(m.samples.find((s) => s.id === 's1').group, 's1');
    assert.strictEqual(m.samples.find((s) => s.id === 's2').thumb, '', 'bad thumb dropped');
  });
  await t('bad embedding rejected', async () => {
    const r = await call('samples', 'POST', '/api/samples', { samples: [{ id: 's3', labelId: 'fresh', emb: '<script>' }] });
    assert.strictEqual(r.status, 400);
  });
  await t('removing a label removes its photos', async () => {
    const r = await call('model', 'POST', '/api/model', { labels: labels.filter((l) => l.id !== 'spoiled') });
    assert.strictEqual(r.data.removedSamples, 2);
    assert.strictEqual((await call('model', 'GET', '/api/model')).data.samples.length, 1);
  });
  await t('delete samples', async () => {
    assert.strictEqual((await call('samples', 'DELETE', '/api/samples?ids=s1,zz')).data.removed, 2);
    assert.strictEqual((await call('model', 'GET', '/api/model')).data.samples.length, 0);
  });
  await t('scans: anyone logs, history newest first, clear', async () => {
    await call('scans', 'POST', '/api/scans', { scan: { at: 1, verdict: 'fresh', index: 90, label: 'Fresh' } });
    await call('scans', 'POST', '/api/scans', { scan: { at: 2, verdict: 'nope', index: 500 } });
    const h = (await call('scans', 'GET', '/api/scans')).data.scans;
    assert.strictEqual(h.length, 2); assert.strictEqual(h[0].verdict, 'unsure'); assert.strictEqual(h[0].index, 100);
    await call('scans', 'DELETE', '/api/scans');
    assert.strictEqual((await call('scans', 'GET', '/api/scans')).data.scans.length, 0);
  });
  await t('ADMIN_PIN protects training and history, not checking', async () => {
    process.env.ADMIN_PIN = '4321';
    assert.strictEqual((await call('model', 'GET', '/api/model')).status, 200);
    assert.strictEqual((await call('scans', 'POST', '/api/scans', { scan: { verdict: 'fresh' } })).status, 200);
    assert.strictEqual((await call('model', 'POST', '/api/model', { labels })).status, 401);
    assert.strictEqual((await call('samples', 'POST', '/api/samples', { samples: [] })).status, 401);
    assert.strictEqual((await call('scans', 'GET', '/api/scans')).status, 401);
    assert.strictEqual((await call('model', 'POST', '/api/model', { labels }, { 'x-admin-pin': '4321' })).status, 200);
    const h = await call('health', 'GET', '/api/health', null, { 'x-admin-pin': '0000' });
    assert.strictEqual(h.data.pinRequired, true); assert.strictEqual(h.data.pinOk, false);
    delete process.env.ADMIN_PIN;
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
