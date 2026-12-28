/*
  FreshScan app: camera + photo upload, MobileNet embeddings (TensorFlow.js),
  k-nearest-neighbour freshness classifier, Check mode and Train (admin) mode.
*/
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const K = window.FreshKNN, D = window.FreshData;
  const STATUS_NAME = { fresh: 'Fresh', soon: 'Eat soon', spoiled: 'Spoiled', other: 'Not food', unsure: 'Not sure' };
  const FOOD_ICONS = ['apple', 'banana', 'carrot', 'tomato', 'bread', 'fish', 'cheese', 'grapes', 'broccoli', 'strawberry', 'milk', 'orange', 'egg'];

  // Embeddings from different models can't be compared, so every training photo
  // records which model made it. Bump this if model/ is ever replaced.
  const MODEL_VERSION = 'mnv2-1.0';

  const app = {
    net: null,          // truncated MobileNet
    labels: [],
    samples: [],        // [{id,labelId,emb,thumb,at, vec}]
    teachLabel: null,
    stream: null,
    facing: 'environment',
    photo: null,        // last uploaded image (HTMLImageElement) in Check mode
    busy: false,
  };

  // ---------- helpers ----------
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const icon = (name, cls) => `<svg class="ic ${cls || ''}" aria-hidden="true"><use href="img/food.svg#${name}"></use></svg>`;
  const fmtTime = (t) => new Date(t).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

  let toastTimer;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2800);
  }

  // ---------- voice ----------
  const SAY = { fresh: 'Good food', soon: 'Eat soon', spoiled: 'Spoiled food', other: 'No food found', unsure: 'Not sure' };
  const canSpeak = 'speechSynthesis' in window;
  let voiceOn = canSpeak;
  try { voiceOn = canSpeak && localStorage.getItem('fs_voice') !== '0'; } catch (e) { /* private mode */ }
  function speak(text) {
    if (!voiceOn) return;
    speechSynthesis.cancel();   // don't queue up behind older results
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en';
    speechSynthesis.speak(u);
  }
  const say = (verdict) => { if (SAY[verdict]) speak(SAY[verdict]); };
  function setVoice(on) {
    voiceOn = on;
    try { localStorage.setItem('fs_voice', on ? '1' : '0'); } catch (e) { /* ignore */ }
    if (on) speak('Voice on'); else speechSynthesis.cancel();
  }

  // ---------- model ----------
  async function loadNet() {
    const bar = $('modelFill');
    const base = await tf.loadLayersModel('model/model.json', {
      onProgress: (f) => { bar.style.width = Math.round(10 + f * 80) + '%'; },
    });
    const layer = base.getLayer('out_relu');
    app.net = tf.model({ inputs: base.inputs, outputs: layer.output });
    tf.tidy(() => app.net.predict(tf.zeros([1, 224, 224, 3])));
    bar.style.width = '100%';
  }

  // Square centre crop of any image/video/canvas into a 224x224 canvas.
  function crop(src, size) {
    const w = src.videoWidth || src.naturalWidth || src.width;
    const h = src.videoHeight || src.naturalHeight || src.height;
    const s = Math.min(w, h);
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const g = c.getContext('2d');
    g.drawImage(src, (w - s) / 2, (h - s) / 2, s, s, 0, 0, size, size);
    return c;
  }

  function embed(canvas224) {
    return tf.tidy(() => {
      const x = tf.browser.fromPixels(canvas224).toFloat().div(127.5).sub(1).expandDims(0);
      return app.net.predict(x).mean([1, 2]).squeeze();
    }).data();
  }

  function thumbOf(src, size, q) { return crop(src, size).toDataURL('image/jpeg', q); }

  // Centre zoom of a 224 canvas (fills the frame with the food).
  function zoom(c, f) {
    const o = document.createElement('canvas');
    o.width = o.height = 224;
    const s = 224 * f, m = (224 - s) / 2;
    o.getContext('2d').drawImage(c, m, m, s, s, 0, 0, 224, 224);
    return o;
  }
  function flip(c) {
    const o = document.createElement('canvas');
    o.width = o.height = 224;
    const g = o.getContext('2d');
    g.translate(224, 0); g.scale(-1, 1); g.drawImage(c, 0, 0);
    return o;
  }
  // Brighter or darker copy (pixel maths, so it works in every browser).
  function light(c, k) {
    const o = document.createElement('canvas');
    o.width = o.height = 224;
    const g = o.getContext('2d');
    g.drawImage(c, 0, 0);
    const d = g.getImageData(0, 0, 224, 224), p = d.data;
    for (let i = 0; i < p.length; i += 4) { p[i] = Math.min(255, p[i] * k); p[i + 1] = Math.min(255, p[i + 1] * k); p[i + 2] = Math.min(255, p[i + 2] * k); }
    g.putImageData(d, 0, 0);
    return o;
  }
  // Automatic variations stored with each training photo: more data for free,
  // and the model copes better with angle, distance and lighting changes.
  const variations = (c) => [flip(c), zoom(c, 0.78), light(c, 1.3), light(c, 0.7)];

  async function embedMany(canvases) {
    const vecs = [];
    for (const c of canvases) vecs.push(await embed(c));
    return K.average(vecs);
  }

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // What Check looks at: a few camera frames (or the photo and a flipped copy),
  // each with a zoomed centre crop, averaged so one blurry frame can't flip the result.
  async function checkViews(src) {
    const views = [];
    if (src === $('video')) {
      const frames = 3;
      for (let i = 0; i < frames; i++) {
        const c = crop(src, 224);
        views.push(c, zoom(c, 0.8));
        if (i < frames - 1) await wait(140);
      }
    } else {
      const c = crop(src, 224);
      views.push(c, flip(c), zoom(c, 0.8));
    }
    return views;
  }

  function currentSource() {
    if (app.stream && $('video').readyState >= 2) return $('video');
    if (app.photo) return app.photo;
    return null;
  }

  // ---------- camera ----------
  async function startCamera() {
    stopCamera();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast('This browser has no camera access. Use Upload photo instead.');
      return;
    }
    try {
      app.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: app.facing, width: { ideal: 1280 }, height: { ideal: 1280 } }, audio: false });
    } catch (e) {
      toast(location.protocol === 'https:' || location.hostname === 'localhost' ? 'Camera blocked. Allow camera access in the browser settings.' : 'The camera needs https. Open the Vercel link.');
      return;
    }
    const v = $('video');
    v.srcObject = app.stream;
    v.classList.toggle('mirror', app.facing === 'user');
    await v.play().catch(() => {});
    app.photo = null;
    $('photo').hidden = true;
    v.hidden = false;
    $('camHint').hidden = true;
    $('camBox').classList.add('on');
    $('btnCam').textContent = 'Turn off camera';
    clearResult();
    $('btnSwitch').disabled = false;
    refreshButtons();
  }

  function stopCamera() {
    if (app.stream) app.stream.getTracks().forEach((t) => t.stop());
    app.stream = null;
    $('video').srcObject = null;
    $('camBox').classList.remove('on');
    $('btnCam').textContent = 'Turn on camera';
    $('btnSwitch').disabled = true;
    if (!app.photo) $('camHint').hidden = false;
    refreshButtons();
  }

  function flash() {
    const f = $('flash');
    f.classList.add('go');
    requestAnimationFrame(() => requestAnimationFrame(() => f.classList.remove('go')));
  }

  function loadImageFile(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read ' + file.name)); };
      img.src = url;
    });
  }

  // ---------- data ----------
  async function loadModelData() {
    const m = await D.loadModel();
    app.labels = m.labels;
    // A variation has a group that differs from its own id (the original's id is the group).
    const usable = m.samples.filter((s) => (s.mv || 'mnv2-0.35') === MODEL_VERSION);
    app.oldSamples = m.samples.length - usable.length;
    app.samples = usable.map((s) => ({ ...s, aug: Boolean(s.group && s.group !== s.id), vec: K.decode(s.emb) }));
    if (app.oldSamples) toast(`${app.oldSamples} photos were taught with the old AI model. Please teach them again.`);
    if (!app.teachLabel || !app.labels.some((l) => l.id === app.teachLabel)) app.teachLabel = app.labels[0] ? app.labels[0].id : null;
  }

  // ---------- check mode ----------
  // Only the Check food button calls this: one click = one scan of the camera
  // picture or the uploaded photo. More clicks do nothing until it has finished.
  async function check() {
    const src = currentSource();
    if (!src || !app.net || app.busy) return;
    if (!app.samples.length) { showUntrained(); return; }
    app.busy = true;
    refreshButtons();
    try {
      const fromCamera = src === $('video');
      const views = await checkViews(src);
      const c = views[0];
      const r = K.classify(await embedMany(views), app.samples, app.labels);
      const now = currentSource();
      if (now && now !== src) return;   // the picture was swapped meanwhile: wait for a new click
      showResult(r);
      app.lastCanvas = c;
      renderFix();
      if (r) {
        say(r.verdict);
        if (window.FreshBelt) window.FreshBelt.result(r);   // the servo reacts to it
        if (fromCamera) flash();
        D.logScan({
          at: Date.now(), verdict: r.verdict, index: r.index, label: r.top.name, food: r.top.food,
          confidence: Math.round(r.confidence * 100) / 100, source: fromCamera ? 'camera' : 'upload',
          thumb: thumbOf(c, 64, 0.6),
        });
        renderRecent();
      }
    } catch (e) {
      toast(e.message || 'Check failed');
    } finally {
      app.busy = false;
      refreshButtons();
    }
  }

  // A new picture is waiting: don't leave the last food's result next to it.
  function clearResult() {
    $('resBody').hidden = true;
    $('resEmpty').hidden = false;
    $('resEmpty').innerHTML = 'Put the food in front of the camera or upload a photo, then tap <b>Check food</b>. One tap = one scan.';
  }

  // "Wrong? It's actually…" adds the last checked photo to the right label (admin only).
  function renderFix() {
    const box = $('fix');
    if (!app.lastCanvas || !D.adminUnlocked()) { box.hidden = true; return; }
    box.hidden = false;
    $('fixPick').innerHTML = app.labels.map((l) =>
      `<button type="button" data-id="${esc(l.id)}"><span class="dot ${esc(l.status)}"></span>${esc(l.name)}</button>`).join('');
  }

  function showUntrained() {
    $('resBody').hidden = true;
    $('resEmpty').hidden = false;
    $('resEmpty').innerHTML = `<div class="empty-art">${icon('banana')}${icon('apple')}${icon('bread')}</div>Nothing has been taught yet. Open <b>Train (admin)</b> and add photos of fresh and spoiled food first.`;
  }

  function showResult(r) {
    if (!r) return showUntrained();
    $('resEmpty').hidden = true;
    $('resBody').hidden = false;
    const v = $('verdict');
    v.className = 'verdict ' + r.verdict;
    v.textContent = STATUS_NAME[r.verdict];
    const idx = r.verdict === 'other' || r.verdict === 'unsure' ? null : r.index;
    $('indexNum').textContent = idx === null ? '–' : idx + ' / 100';
    $('indexFill').style.left = (idx === null ? 50 : idx) + '%';
    $('indexFill').style.opacity = idx === null ? 0.25 : 1;
    let line;
    if (r.verdict === 'unsure') line = 'This doesn\'t look like anything it was taught. Try a closer, brighter photo, or teach it this food.';
    else if (r.verdict === 'other') line = 'No food found in the picture.';
    else line = `Closest match: <b>${esc(r.top.name)}</b>${r.top.food ? ' (' + esc(r.top.food) + ')' : ''}, ${Math.round(r.confidence * 100)}% sure.`;
    $('resLine').innerHTML = line;
    $('bars').innerHTML = r.ranked.slice(0, 6).map((x) =>
      `<div class="bar ${esc(x.status)}"><span>${esc(x.name)}</span><i><b style="width:${Math.round(x.p * 100)}%"></b></i><em>${Math.round(x.p * 100)}%</em></div>`).join('');
  }

  function scanRow(s) {
    const img = s.thumb ? `<img src="${esc(s.thumb)}" alt="">` : `<span class="noimg"></span>`;
    const what = s.verdict === 'other' || s.verdict === 'unsure' ? '' : `Index ${s.index} · `;
    return `<div class="scan">${img}<div><b>${esc(s.label || STATUS_NAME[s.verdict])}</b><small>${what}${esc(fmtTime(s.at))} · ${esc(s.source)}</small></div><span class="pill ${esc(s.verdict)}">${esc(STATUS_NAME[s.verdict] || '')}</span></div>`;
  }

  function renderRecent() {
    const list = D.myScans().slice(0, 8);
    $('btnClearRecent').disabled = !list.length;
    $('recentCount').textContent = list.length ? list.length + ' shown' : '';
    $('recent').innerHTML = list.length ? list.map(scanRow).join('') : `<p class="muted small">No checks yet.</p>`;
  }

  function modelMsg() {
    if (!app.net) return;
    const n = app.samples.filter((s) => !s.aug).length;
    $('modelMsg').textContent = n ? `AI ready · ${n} training photos` : 'AI ready · not trained yet';
  }

  // ---------- train mode ----------
  function renderPick() {
    $('labelPick').innerHTML = app.labels.map((l) =>
      `<button type="button" data-id="${esc(l.id)}" class="${l.id === app.teachLabel ? 'on' : ''}"><span class="dot ${esc(l.status)}"></span>${esc(l.name)}</button>`).join('');
  }

  function renderLabels() {
    const counts = new Map();
    app.samples.forEach((s) => { if (!s.aug) counts.set(s.labelId, (counts.get(s.labelId) || 0) + 1); });
    $('labels').innerHTML = app.labels.map((l) => {
      const mine = app.samples.filter((s) => s.labelId === l.id && !s.aug);
      const shown = mine.slice(-24).reverse();
      const n = counts.get(l.id) || 0;
      const need = n < 30 ? ` · add ${30 - n} more` : '';
      return `<div class="label" data-id="${esc(l.id)}">
        <div class="label-head">
          <div><span class="pill ${esc(l.status)}">${esc(STATUS_NAME[l.status])}</span> <b>${esc(l.name)}</b>
          <span class="muted">${l.food ? esc(l.food) + ' · ' : ''}${n} photo${n === 1 ? '' : 's'}${need}</span></div>
          <div class="label-actions">
            <button class="btn line" data-act="teach">Teach this</button>
            <button class="btn line" data-act="rename">Rename</button>
            <button class="btn line danger" data-act="del">Delete</button>
          </div>
        </div>
        <div class="thumbs">${shown.map((s) => `<div class="thumb">${s.thumb ? `<img src="${esc(s.thumb)}" alt="">` : ''}<button data-sample="${esc(s.id)}" aria-label="Delete photo">×</button></div>`).join('')}${n > shown.length ? `<div class="thumb more">+${n - shown.length}</div>` : ''}</div>
      </div>`;
    }).join('') || '<p class="muted">No labels. Add one below.</p>';
    renderPick();
    modelMsg();
  }

  async function teach(sources, labelId, msgEl) {
    if (!app.net) return toast('The AI model is still loading.');
    const label = app.labels.find((l) => l.id === (labelId || app.teachLabel));
    if (!label) return toast('Pick a label first.');
    const msg = msgEl || $('teachMsg');
    const made = [];
    let n = 0;
    for (const src of sources) {
      msg.textContent = `Learning photo ${++n} of ${sources.length}…`;
      const c = crop(src, 224);
      const group = uid(), at = Date.now();
      made.push({ id: group, group, mv: MODEL_VERSION, labelId: label.id, emb: K.encode(await embed(c)), thumb: thumbOf(c, 96, 0.7), at });
      for (const v of variations(c)) made.push({ id: uid(), group, mv: MODEL_VERSION, labelId: label.id, emb: K.encode(await embed(v)), thumb: '', at, aug: true });
    }
    msg.textContent = `Saving ${sources.length} photo${sources.length === 1 ? '' : 's'}…`;
    await D.addSamples(made.map(({ aug, ...s }) => s), (done, total) => { msg.textContent = `Saving ${Math.ceil(done / 5)} of ${Math.ceil(total / 5)}…`; });
    made.forEach((s) => app.samples.push({ ...s, vec: K.decode(s.emb) }));
    msg.textContent = `Added ${sources.length} to “${label.name}” (plus ${made.length - sources.length} automatic variations).`;
    renderLabels();
  }

  async function capture(n) {
    if (!app.stream) return toast('Turn on the camera first.');
    const frames = [];
    for (let i = 0; i < n; i++) {
      flash();
      frames.push(crop($('video'), 224));
      $('teachMsg').textContent = `Captured ${i + 1} of ${n}`;
      if (i < n - 1) await new Promise((r) => setTimeout(r, 220));
    }
    try { await teach(frames); } catch (e) { toast(e.message); }
  }

  async function saveLabels(next) {
    const r = await D.saveLabels(next);
    app.labels = r.labels || next;
    const keep = new Set(app.labels.map((l) => l.id));
    app.samples = app.samples.filter((s) => keep.has(s.labelId));
    if (!keep.has(app.teachLabel)) app.teachLabel = app.labels[0] ? app.labels[0].id : null;
    renderLabels();
  }

  async function renderHistory() {
    try {
      const list = await D.allScans();
      $('hist').innerHTML = list.length ? list.slice(0, 100).map(scanRow).join('') : '<p class="muted small">No checks yet.</p>';
    } catch (e) {
      $('hist').innerHTML = `<p class="bad small">${esc(e.message)}</p>`;
    }
  }

  // ---------- views ----------
  function show(view) {
    const train = view === 'train';
    $('tabCheck').classList.toggle('on', !train);
    $('tabTrain').classList.toggle('on', train);
    $('tabCheck').setAttribute('aria-selected', String(!train));
    $('tabTrain').setAttribute('aria-selected', String(train));
    $('viewCheck').hidden = train;
    $('viewTrain').hidden = !train;
    $(train ? 'slotTrain' : 'slotCheck').appendChild($('camCard'));
    if (train) { lockState(); renderLabels(); if (D.adminUnlocked()) renderHistory(); }
    try { history.replaceState(null, '', train ? '#train' : '#check'); } catch (e) { /* ignore */ }
  }

  function lockState() {
    const open = D.adminUnlocked();
    $('lock').hidden = open;
    $('trainBody').hidden = !open;
  }

  function refreshButtons() {
    const ready = Boolean(app.net);
    $('btnCheck').disabled = !ready || app.busy || !currentSource();
    $('btnCheck').textContent = app.busy ? 'Checking…' : 'Check food';
    $('scene').classList.toggle('scanning', app.busy);
    $('btnCap').disabled = !ready || !app.stream;
    $('btnBurst').disabled = !ready || !app.stream;
  }

  function storeChip() {
    const c = $('storeChip');
    if (D.state.mode === 'online') { c.className = 'chip online'; c.textContent = 'Model saved online'; }
    else { c.className = 'chip local'; c.textContent = 'Saved on this device'; }
  }

  // ---------- events ----------
  function bind() {
    $('tabCheck').onclick = () => show('check');
    $('tabTrain').onclick = () => show('train');
    $('btnCam').onclick = () => (app.stream ? stopCamera() : startCamera());
    $('btnSwitch').onclick = () => { app.facing = app.facing === 'environment' ? 'user' : 'environment'; startCamera(); };
    $('fileOne').onchange = async (e) => {
      const f = e.target.files[0];
      e.target.value = '';
      if (!f) return;
      try {
        const img = await loadImageFile(f);
        stopCamera();
        app.photo = img;
        $('photo').src = img.src;
        $('photo').hidden = false;
        $('video').hidden = true;
        $('camHint').hidden = true;
        refreshButtons();
        if (!$('viewCheck').hidden) clearResult();   // wait for Check food
        else teach([img]).catch((er) => toast(er.message));
      } catch (er) { toast(er.message); }
    };
    $('btnCheck').onclick = check;
    $('fixPick').onclick = async (e) => {
      const b = e.target.closest('button[data-id]');
      if (!b || !app.lastCanvas) return;
      try {
        await teach([app.lastCanvas], b.dataset.id, $('fixMsg'));
        app.lastCanvas = null;
        $('fixPick').innerHTML = '';
        toast('Thanks! It learned from that photo.');
      } catch (er) { toast(er.message); }
    };
    $('voice').checked = voiceOn;
    $('voice').disabled = !canSpeak;
    $('voice').onchange = (e) => setVoice(e.target.checked);

    $('pinForm').onsubmit = async (e) => {
      e.preventDefault();
      $('pinMsg').textContent = '';
      try {
        if (await D.checkPin($('pin').value.trim())) { $('pin').value = ''; lockState(); renderLabels(); renderHistory(); renderFix(); }
        else $('pinMsg').textContent = 'Wrong PIN.';
      } catch (er) { $('pinMsg').textContent = er.message; }
    };

    $('labelPick').onclick = (e) => {
      const b = e.target.closest('button[data-id]');
      if (!b) return;
      app.teachLabel = b.dataset.id;
      renderPick();
    };
    $('btnCap').onclick = () => capture(1);
    $('btnBurst').onclick = () => capture(10);
    $('fileMany').onchange = async (e) => {
      const files = [...e.target.files].slice(0, 60);
      e.target.value = '';
      if (!files.length) return;
      try {
        const imgs = [];
        for (const f of files) { $('teachMsg').textContent = `Reading ${imgs.length + 1} of ${files.length}…`; imgs.push(await loadImageFile(f)); }
        await teach(imgs);
        imgs.forEach((i) => URL.revokeObjectURL(i.src));
      } catch (er) { toast(er.message); }
    };

    $('labels').onclick = async (e) => {
      const del = e.target.closest('button[data-sample]');
      if (del) {
        const id = del.dataset.sample;
        const ids = app.samples.filter((s) => s.id === id || s.group === id).map((s) => s.id);
        try { await D.deleteSamples(ids); app.samples = app.samples.filter((s) => !ids.includes(s.id)); renderLabels(); } catch (er) { toast(er.message); }
        return;
      }
      const b = e.target.closest('button[data-act]');
      if (!b) return;
      const id = b.closest('.label').dataset.id;
      const l = app.labels.find((x) => x.id === id);
      if (!l) return;
      try {
        if (b.dataset.act === 'teach') { app.teachLabel = id; renderPick(); $('slotTrain').scrollIntoView({ behavior: 'smooth' }); }
        else if (b.dataset.act === 'rename') {
          const head = b.closest('.label-head');
          head.innerHTML = `<form class="row" data-rename><input value="${esc(l.name)}" maxlength="40" aria-label="New name"><button class="btn go">Save</button></form>`;
          const f = head.querySelector('form');
          f.querySelector('input').focus();
          f.onsubmit = async (ev) => {
            ev.preventDefault();
            const name = f.querySelector('input').value.trim();
            if (name) await saveLabels(app.labels.map((x) => (x.id === id ? { ...x, name } : x))).catch((er) => toast(er.message));
            else renderLabels();
          };
        } else if (b.dataset.act === 'del') {
          if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = 'Tap again to delete'; return; }
          await saveLabels(app.labels.filter((x) => x.id !== id));
          toast('Label and its photos deleted.');
        }
      } catch (er) { toast(er.message); }
    };

    $('addLabel').onsubmit = async (e) => {
      e.preventDefault();
      const name = $('newName').value.trim();
      if (!name) return;
      const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) + '-' + Math.random().toString(36).slice(2, 6);
      try {
        await saveLabels(app.labels.concat([{ id, name, status: $('newStatus').value, food: $('newFood').value.trim() }]));
        app.teachLabel = id;
        renderPick();
        $('newName').value = ''; $('newFood').value = '';
        toast('Label added. Now teach it some photos.');
      } catch (er) { toast(er.message); }
    };

    $('btnTest').onclick = () => {
      const r = K.selfTest(app.samples, app.labels);
      if (!r.total) { $('testMsg').textContent = 'Add photos to at least two labels first.'; return; }
      const used = app.labels.filter((l) => r.perLabel.some((p) => p.id === l.id));
      const table = `<div class="scroll"><table class="conf"><thead><tr><th>Photo of ↓ / guessed as →</th>${used.map((l) => `<th>${esc(l.name)}</th>`).join('')}<th>Right</th></tr></thead><tbody>` +
        used.map((a) => {
          const p = r.perLabel.find((x) => x.id === a.id);
          return `<tr><th>${esc(a.name)}</th>${used.map((b) => { const v = r.confusion[a.id][b.id]; return `<td class="${a.id === b.id ? 'ok' : v ? 'bad' : ''}">${v}</td>`; }).join('')}<td><b>${Math.round((p.right / p.total) * 100)}%</b></td></tr>`;
        }).join('') + '</tbody></table></div>';
      $('testMsg').innerHTML = `Accuracy <b>${Math.round(r.accuracy * 100)}%</b>: ${r.right} of ${r.total} photos recognised when left out. Red cells are mix-ups: add more photos to those labels.` + table;
    };

    $('btnHist').onclick = renderHistory;
    // Two taps, so the history isn't cleared by accident.
    const clearButton = (id, clear) => {
      const b = $(id);
      let timer;
      const reset = () => { clearTimeout(timer); b.dataset.sure = ''; b.textContent = 'Clear history'; };
      b.onclick = async () => {
        if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = 'Tap again to clear'; timer = setTimeout(reset, 4000); return; }
        reset();
        try { await clear(); renderRecent(); toast('History cleared.'); } catch (er) { toast(er.message); }
      };
    };
    clearButton('btnClearRecent', D.clearMyScans);
    clearButton('btnClearHist', async () => { await D.clearScans(); renderHistory(); });

    $('btnExport').onclick = () => {
      const data = { app: 'FreshScan', version: 1, savedAt: new Date().toISOString(), labels: app.labels,
        samples: app.samples.map(({ id, group, mv, labelId, emb, thumb, at }) => ({ id, group, mv, labelId, emb, thumb, at })) };
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
      a.download = 'freshscan-model-' + new Date().toISOString().slice(0, 10) + '.json';
      document.body.appendChild(a); a.click(); a.remove();
      $('backupMsg').textContent = `Saved ${app.labels.length} labels and ${app.samples.length} photos.`;
    };
    $('fileImport').onchange = async (e) => {
      const f = e.target.files[0];
      e.target.value = '';
      if (!f) return;
      try {
        const d = JSON.parse(await f.text());
        if (!d || !Array.isArray(d.labels) || !Array.isArray(d.samples)) throw new Error('This is not a FreshScan backup.');
        $('backupMsg').textContent = 'Loading backup…';
        await saveLabels(d.labels);
        const have = new Set(app.samples.map((s) => s.id));
        const add = d.samples.filter((s) => !have.has(s.id) && app.labels.some((l) => l.id === s.labelId));
        await D.addSamples(add, (done, total) => { $('backupMsg').textContent = `Uploading ${done} of ${total}…`; });
        await loadModelData();
        renderLabels();
        $('backupMsg').textContent = `Loaded ${d.labels.length} labels and ${add.length} photos.`;
      } catch (er) { $('backupMsg').textContent = er.message; }
    };
  }

  // ---------- start ----------
  async function start() {
    bind();
    $('camHint').innerHTML = `<div><div class="empty-art">${icon('apple')}${icon('carrot')}${icon('bread')}${icon('fish')}</div>Turn on the camera or upload a photo of the food</div>`;
    show(location.hash === '#train' ? 'train' : 'check');
    renderRecent();
    await D.init();
    storeChip();
    try { await loadModelData(); } catch (e) { toast('Could not load the trained model: ' + e.message); }
    lockState();
    renderLabels();
    if (!$('viewTrain').hidden && D.adminUnlocked()) renderHistory();
    try {
      await loadNet();
      modelMsg();
      $('modelBar').classList.add('done');
    } catch (e) {
      $('modelMsg').textContent = 'Could not load the AI model. Check the internet connection and reload.';
    }
    refreshButtons();
    if (!app.samples.length) showUntrained();
  }

  app.toast = toast;
  app.say = say;
  window.FreshScanApp = app;
  start();
})();
