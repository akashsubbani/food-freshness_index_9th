/*
  FreshBelt: connects FreshScan to the ESP32 conveyor over Bluetooth (Web Bluetooth,
  Nordic UART Service). When the belt stops with food under the camera the ESP32
  sends AT|n; we scan with the camera and answer R|n|verdict|index|label.
  Protocol details are at the top of firmware/FreshBelt_ESP32/FreshBelt_ESP32.ino.
*/
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const NUS = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
  const RX = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';  // we write
  const TX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';  // ESP32 notifies
  const VERDICT_NAME = { fresh: 'Fresh', soon: 'Eat soon', spoiled: 'Spoiled', other: 'Not food', unsure: 'Not sure', timeout: 'No answer' };

  const belt = {
    device: null, rx: null, queue: Promise.resolve(),
    connected: false, state: 'stopped', cfg: null,
    stats: { items: 0, fresh: 0, soon: 0, spoiled: 0, pushed: 0 },
    log: [],
  };
  window.FreshBelt = belt;

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const toast = (m) => (window.FreshScanApp && window.FreshScanApp.toast ? window.FreshScanApp.toast(m) : console.log(m));
  // Fields are split on '|', so strip it (and anything unprintable) from labels.
  const field = (s) => String(s == null ? '' : s).replace(/[^\x20-\x7E]/g, '').replace(/\|/g, '/').slice(0, 40);

  // ---------- Bluetooth ----------
  function send(line) {
    if (!belt.rx) return Promise.resolve();
    const data = new TextEncoder().encode(line + '\n');
    // One write at a time; split into 20-byte chunks for older phones.
    belt.queue = belt.queue.then(async () => {
      for (let i = 0; i < data.length; i += 20) {
        const part = data.slice(i, i + 20);
        if (belt.rx.writeValueWithoutResponse) await belt.rx.writeValueWithoutResponse(part);
        else await belt.rx.writeValue(part);
      }
    }).catch((e) => toast('Bluetooth send failed: ' + e.message));
    return belt.queue;
  }

  async function connect() {
    if (!navigator.bluetooth) {
      toast('This browser has no Bluetooth. Use Chrome on Android or a laptop (on iPhone, the Bluefy browser).');
      return;
    }
    try {
      const device = await navigator.bluetooth.requestDevice({ filters: [{ namePrefix: 'FreshBelt' }], optionalServices: [NUS] });
      belt.device = device;
      device.addEventListener('gattserverdisconnected', onDisconnect);
      setStatus('Connecting…');
      const gatt = await device.gatt.connect();
      const svc = await gatt.getPrimaryService(NUS);
      belt.rx = await svc.getCharacteristic(RX);
      const tx = await svc.getCharacteristic(TX);
      tx.addEventListener('characteristicvaluechanged', (e) => onData(new TextDecoder().decode(e.target.value)));
      await tx.startNotifications();
      belt.connected = true;
      render();
      await send('HELLO');
    } catch (e) {
      if (e && e.name !== 'NotFoundError') toast('Could not connect: ' + e.message);
      setStatus(belt.connected ? 'Connected' : 'Not connected');
    }
  }

  function disconnect() {
    if (belt.device && belt.device.gatt.connected) belt.device.gatt.disconnect();
    else onDisconnect();
  }

  function onDisconnect() {
    belt.connected = false;
    belt.rx = null;
    belt.state = 'stopped';
    render();
    toast('Conveyor disconnected. The belt stops by itself.');
  }

  // The ESP32 sends one message per notification (no newline); a newline also splits.
  function onData(text) {
    text.split(/\r?\n/).forEach((line) => handle(line.trim()));
  }

  // ---------- messages from the ESP32 ----------
  async function handle(line) {
    if (!line) return;
    const f = line.split('|');
    switch (f[0]) {
      case 'HELLO':
        belt.cfg = { mode: f[3], runMs: +f[4], speed: +f[5], dwellMs: +f[6], timeoutMs: +f[7], settleMs: +f[8], sort: f[9] === '1', rest: +f[11], push: +f[12] };
        fillForm();
        break;
      case 'STATE':
        belt.state = f[1];
        if (f[1] === 'waiting') belt.current = +f[2];
        render();
        break;
      case 'AT':
        await scanItem(+f[1]);
        break;
      case 'DONE': {
        const v = f[2];
        belt.stats.items++;
        if (belt.stats[v] !== undefined) belt.stats[v]++;
        if (f[3] === 'spoiled') belt.stats.pushed++;
        const last = belt.log.find((x) => x.n === +f[1] && !x.done);
        if (last) { last.done = true; last.bin = f[3]; }
        else belt.log.unshift({ n: +f[1], verdict: v, bin: f[3], at: Date.now(), done: true });
        render();
        break;
      }
      case 'BTN':
        toast(f[1] === 'stop' ? 'STOP button pressed on the conveyor.' : 'START button pressed on the conveyor.');
        break;
      case 'ERR':
        toast('Conveyor: ' + (f[1] || 'error'));
        break;
      default: break;
    }
  }

  // Food is under the camera: scan it and send the answer back.
  async function scanItem(n) {
    const app = window.FreshScanApp;
    belt.current = n;
    setStatus(`Item ${n} under the camera, scanning…`);
    if (!app || !app.cameraOn()) {
      toast('Start the camera so the conveyor items can be scanned.');
      await send(`R|${n}|unsure||Camera off`);
      return;
    }
    const r = await app.check(true, { wait: true, source: 'belt' });
    if (!r) { await send(`R|${n}|unsure||Not trained`); return; }
    const idx = r.verdict === 'other' || r.verdict === 'unsure' ? '' : r.index;
    await send(`R|${n}|${r.verdict}|${idx}|${field(r.top.name)}`);
    belt.log.unshift({ n, verdict: r.verdict, index: idx, label: r.top.name, at: Date.now() });
    belt.log = belt.log.slice(0, 30);
    render();
  }

  // ---------- panel ----------
  function setStatus(t) { $('beltStatus').textContent = t; }

  function render() {
    const c = belt.connected;
    $('beltConnect').textContent = c ? 'Disconnect' : 'Connect conveyor';
    $('beltChip').className = 'chip-belt ' + (c ? 'on' : '');
    $('beltChip').textContent = c ? 'Connected' : 'Not connected';
    ['beltRun', 'beltStop', 'beltSave', 'beltJog', 'beltTestArm'].forEach((id) => { $(id).disabled = !c; });
    $('beltRun').disabled = !c || belt.state === 'moving' || belt.state === 'waiting' || belt.state === 'showing';
    const msg = !c ? 'Connect to the ESP32 conveyor ("FreshBelt") over Bluetooth.'
      : belt.state === 'moving' ? 'Belt moving…'
      : belt.state === 'waiting' ? `Item ${belt.current || ''} under the camera, scanning…`
      : belt.state === 'showing' ? 'Showing result…'
      : 'Belt stopped.';
    setStatus(msg);
    const s = belt.stats;
    $('beltStats').innerHTML = [['Items', s.items, ''], ['Fresh', s.fresh, 'fresh'], ['Eat soon', s.soon, 'soon'], ['Spoiled (pushed off)', s.spoiled, 'spoiled']]
      .map(([k, v, cls]) => `<div class="stat ${cls}"><b>${v}</b><span>${k}</span></div>`).join('');
    $('beltLog').innerHTML = belt.log.slice(0, 8).map((x) =>
      `<div class="belt-row"><span>#${x.n}</span><span class="pill ${esc(x.verdict)}">${esc(VERDICT_NAME[x.verdict] || x.verdict)}</span><span>${x.index !== undefined && x.index !== '' ? 'Index ' + esc(x.index) : ''}</span><span class="muted">${x.bin === 'spoiled' ? 'Pushed off → spoiled box' : x.bin === 'belt' ? 'Stays on belt → good box' : ''}</span></div>`).join('') || '<p class="muted small">No items yet.</p>';
  }

  function fillForm() {
    const c = belt.cfg;
    if (!c) return;
    $('bMode').value = c.mode === 'S' ? 'S' : 'T';
    $('bRun').value = (c.runMs / 1000).toFixed(1);
    $('bSpeed').value = c.speed;
    $('bDwell').value = (c.dwellMs / 1000).toFixed(1);
    $('bSettle').value = (c.settleMs / 1000).toFixed(1);
    $('bTimeout').value = Math.round(c.timeoutMs / 1000);
    $('bSort').checked = c.sort;
    if (Number.isFinite(c.rest)) $('bRest').value = c.rest;
    if (Number.isFinite(c.push)) $('bPush').value = c.push;
    $('bSpeedOut').textContent = c.speed + '%';
  }

  async function save() {
    const sec = (id, lo, hi) => Math.round(Math.max(lo, Math.min(hi, parseFloat($(id).value) || lo)) * 1000);
    const deg = (id) => Math.max(0, Math.min(180, parseInt($(id).value, 10) || 0));
    await send('MODE|' + $('bMode').value);
    await send(`CFG|${sec('bRun', 0.3, 20)}|${$('bSpeed').value}|${sec('bDwell', 0.2, 10)}|${sec('bTimeout', 2, 60)}|${sec('bSettle', 0, 3)}`);
    await send('SORT|' + ($('bSort').checked ? 1 : 0));
    await send(`SA|${deg('bRest')}|${deg('bPush')}`);
    toast('Conveyor settings saved on the ESP32.');
  }

  function bind() {
    $('beltConnect').onclick = () => (belt.connected ? disconnect() : connect());
    $('beltRun').onclick = async () => {
      const app = window.FreshScanApp;
      if (app && !app.cameraOn()) await app.startCamera();
      send('RUN');
    };
    $('beltStop').onclick = () => send('STOP');
    $('beltJog').onclick = () => send('JOG|400');
    $('beltTestArm').onclick = () => send('TSORT');
    $('beltSave').onclick = save;
    $('bSpeed').oninput = () => { $('bSpeedOut').textContent = $('bSpeed').value + '%'; };
    // Space bar / Escape on a laptop: emergency stop.
    addEventListener('keydown', (e) => {
      if (belt.connected && (e.key === 'Escape') && !e.repeat) send('STOP');
    });
    render();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
  belt._handle = handle;   // for tests
  belt._onData = onData;
})();
