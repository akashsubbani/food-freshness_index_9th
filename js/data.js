/*
  FreshScan data layer.
  Online (Vercel API + Redis) when a database is connected, so every phone,
  laptop and tablet uses the same trained model. Otherwise everything is kept
  in this browser (localStorage) and the app still works on this device.
*/
(function () {
  'use strict';

  const DEFAULT_LABELS = [
    { id: 'fresh', name: 'Fresh', status: 'fresh', food: '' },
    { id: 'spoiled', name: 'Spoiled', status: 'spoiled', food: '' },
    { id: 'not-food', name: 'Not food', status: 'other', food: '' },
  ];
  const LS = { labels: 'fs_labels', samples: 'fs_samples', scans: 'fs_scans', pin: 'fs_admin_pin' };

  const lsGet = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } };

  const state = { mode: 'local', pinRequired: false, pin: '' };
  try { state.pin = sessionStorage.getItem(LS.pin) || ''; } catch (e) { /* private mode */ }

  async function call(method, url, body) {
    const headers = { 'Content-Type': 'application/json' };
    if (state.pin) headers['x-admin-pin'] = state.pin;
    const r = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
    let data = {};
    try { data = await r.json(); } catch (e) { /* empty */ }
    if (!r.ok) throw Object.assign(new Error(data.error || ('Server error ' + r.status)), { status: r.status });
    return data;
  }

  async function init() {
    try {
      const h = await call('GET', '/api/health');
      state.mode = h.storage === 'redis' ? 'online' : 'local';
      state.pinRequired = Boolean(h.pinRequired);
      state.pinOk = Boolean(h.pinOk);
    } catch (e) {
      state.mode = 'local';
    }
    return state;
  }

  async function checkPin(pin) {
    state.pin = pin;
    const h = await call('GET', '/api/health');
    state.pinOk = Boolean(h.pinOk);
    try { if (state.pinOk) sessionStorage.setItem(LS.pin, pin); else sessionStorage.removeItem(LS.pin); } catch (e) { /* ignore */ }
    return state.pinOk;
  }

  function adminUnlocked() {
    return state.mode === 'local' || !state.pinRequired || state.pinOk;
  }

  async function loadModel() {
    if (state.mode === 'online') {
      const d = await call('GET', '/api/model');
      return { labels: d.labels && d.labels.length ? d.labels : DEFAULT_LABELS.slice(), samples: d.samples || [] };
    }
    const labels = lsGet(LS.labels, null);
    return { labels: labels && labels.length ? labels : DEFAULT_LABELS.slice(), samples: lsGet(LS.samples, []) };
  }

  async function saveLabels(labels) {
    if (state.mode === 'online') return call('POST', '/api/model', { labels });
    const keep = new Set(labels.map((l) => l.id));
    const samples = lsGet(LS.samples, []);
    const left = samples.filter((s) => keep.has(s.labelId));
    lsSet(LS.labels, labels);
    lsSet(LS.samples, left);
    return { labels, removedSamples: samples.length - left.length };
  }

  async function addSamples(samples, onProgress) {
    if (state.mode === 'online') {
      for (let i = 0; i < samples.length; i += 20) {
        await call('POST', '/api/samples', { samples: samples.slice(i, i + 20) });
        if (onProgress) onProgress(Math.min(samples.length, i + 20), samples.length);
      }
      return;
    }
    const all = lsGet(LS.samples, []).concat(samples);
    if (!lsSet(LS.samples, all)) throw new Error('This browser is out of storage space. Delete some photos, or connect the online database.');
    if (onProgress) onProgress(samples.length, samples.length);
  }

  async function deleteSamples(ids) {
    if (!ids.length) return;
    if (state.mode === 'online') {
      for (let i = 0; i < ids.length; i += 100) await call('DELETE', '/api/samples?ids=' + encodeURIComponent(ids.slice(i, i + 100).join(',')));
      return;
    }
    const gone = new Set(ids);
    lsSet(LS.samples, lsGet(LS.samples, []).filter((s) => !gone.has(s.id)));
  }

  // Scans: always kept on this device too, so the user sees their recent checks.
  async function logScan(scan) {
    const mine = lsGet(LS.scans, []);
    mine.unshift(scan);
    lsSet(LS.scans, mine.slice(0, 50));
    if (state.mode === 'online') { try { await call('POST', '/api/scans', { scan }); } catch (e) { /* history is best effort */ } }
  }

  function myScans() { return lsGet(LS.scans, []); }

  async function allScans() {
    if (state.mode === 'online') return (await call('GET', '/api/scans?limit=200')).scans || [];
    return myScans();
  }

  // Only the checks kept on this device; the shared online history needs the admin.
  function clearMyScans() { lsSet(LS.scans, []); }

  async function clearScans() {
    if (state.mode === 'online') await call('DELETE', '/api/scans');
    clearMyScans();
  }

  window.FreshData = {
    state, init, checkPin, adminUnlocked, loadModel, saveLabels, addSamples, deleteSamples,
    logScan, myScans, allScans, clearScans, clearMyScans, DEFAULT_LABELS,
  };
})();
