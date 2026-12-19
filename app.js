/*
 * Hall Effect Counter — Web Bluetooth dashboard
 * ---------------------------------------------------------------------------
 * Streams the absolute hall-effect edge count from the CH573F "SPDMTR"
 * peripheral and visualises it in real time.
 *
 * GATT (custom service 0xFFE0):
 *   0xFFE3  CHAR3  READ + NOTIFY   4-byte big-endian uint32 absolute count
 *   0xFFE4  CHAR4  WRITE           1-byte command (0x01 = zero the count)
 *
 * Design notes
 *   • Notifications are the primary transport; polling is an automatic
 *     fallback when the characteristic cannot be subscribed.
 *   • The notification handler is O(1): it stores the sample and sets a
 *     dirty flag. All DOM/canvas work happens inside a single
 *     requestAnimationFrame loop, so high data rates cannot cause layout
 *     thrash or UI jitter.
 *   • History lives in a fixed-capacity circular buffer and the CSV log is
 *     length-capped, so memory stays flat during long sessions.
 */
(function () {
  'use strict';

  // ------------------------------------------------------------------ Config
  const SERVICE_UUID = '0000ffe0-0000-1000-8000-00805f9b34fb';
  const CHAR_COUNT_UUID = '0000ffe3-0000-1000-8000-00805f9b34fb';
  const CHAR_CMD_UUID = '0000ffe4-0000-1000-8000-00805f9b34fb';

  const CMD_ZERO_COUNT = 0x01;

  const MAX_SAMPLES = 20000; // circular history capacity
  const MAX_LOG_ROWS = 200000; // hard cap for the CSV log (memory safety)
  const MAX_CONSOLE_LINES = 250; // activity console DOM cap
  const RATE_EMA = 0.25; // smoothing factor for the rate estimate

  const UNIT_LABEL = { counts: 'edge', rev: 'rev', deg: '°' };
  const UNIT_DECIMALS = { counts: 0, rev: 3, deg: 2 };

  const CSV_HEADER = 'timestamp_iso,elapsed_ms,count,rate_100ms,rate_s';

  // -------------------------------------------------------------------- DOM
  const $ = (id) => document.getElementById(id);
  const els = {
    badge: $('statusBadge'),
    banner: $('unsupportedBanner'),
    bannerDetail: $('unsupportedDetail'),
    btnConnect: $('btnConnect'),
    btnDisconnect: $('btnDisconnect'),
    autoReconnect: $('autoReconnect'),
    devName: $('devName'),
    transportLabel: $('transportLabel'),
    pollInterval: $('pollInterval'),
    mainValue: $('mainValue'),
    mainUnit: $('mainUnit'),
    mainValueSec: $('mainValueSec'),
    mainUnitSec: $('mainUnitSec'),
    rawCount: $('rawCount'),
    sampleCount: $('sampleCount'),
    lastUpdate: $('lastUpdate'),
    chartMode: $('chartMode'),
    windowSize: $('windowSize'),
    yAuto: $('yAuto'),
    yMin: $('yMin'),
    yMax: $('yMax'),
    chartCanvas: $('chartCanvas'),
    chartEmpty: $('chartEmpty'),
    unitSelect: $('unitSelect'),
    pprInput: $('pprInput'),
    btnLogToggle: $('btnLogToggle'),
    btnDownloadCSV: $('btnDownloadCSV'),
    btnClearLog: $('btnClearLog'),
    btnLocalFiles: $('btnLocalFiles'),
    btnZero: $('btnZero'),
    btnResetView: $('btnResetView'),
    logSummary: $('logSummary'),
    localFilesList: $('localFilesList'),
    logBox: $('logBox'),
    btnClearConsole: $('btnClearConsole'),
  };

  const ctx = els.chartCanvas.getContext('2d');

  // ------------------------------------------------------------------ State
  const state = {
    // BLE
    device: null,
    server: null,
    service: null,
    charCount: null,
    charCmd: null,
    connected: false,
    transport: 'idle', // 'notify' | 'poll' | 'idle'
    userDisconnect: false,
    pollTimer: null,
    reconnectTimer: null,
    reconnectAttempt: 0,

    // Data
    lastCount: null,
    prevCount: null,
    prevTs: null,
    rate: 0,
    samples: 0,
    lastSampleWall: null,
    malformed: 0,

    // Logging
    logging: false,
    logRows: [],
    logTruncated: false,

    // View
    unit: 'counts',
    ppr: 1,
    mode: 'rate',
    window: 300,
    yAuto: true,
    yMin: 0,
    yMax: 100,

    dirty: false,
  };

  // --------------------------------------------------------- Circular buffer
  function createRing(capacity) {
    const t = new Float64Array(capacity);
    const v = new Float64Array(capacity);
    let head = 0;
    let size = 0;
    return {
      push(ts, val) {
        const i = (head + size) % capacity;
        t[i] = ts;
        v[i] = val;
        if (size < capacity) {
          size += 1;
        } else {
          head = (head + 1) % capacity;
        }
      },
      get size() {
        return size;
      },
      valueAt(k) {
        return v[(head + k) % capacity];
      },
      timeAt(k) {
        return t[(head + k) % capacity];
      },
      clear() {
        head = 0;
        size = 0;
      },
    };
  }
  const ring = createRing(MAX_SAMPLES);

  // ---------------------------------------------------------------- Helpers
  let lastBadge = { cls: '', text: '' };
  function setBadge(cls, text) {
    if (lastBadge.cls === cls && lastBadge.text === text) return;
    els.badge.className = 'badge badge--' + cls;
    els.badge.textContent = text;
    lastBadge = { cls, text };
  }

  function log(msg, level) {
    const li = document.createElement('li');
    if (level === 'warn') li.className = 'is-warn';
    else if (level === 'error') li.className = 'is-error';
    const ts = document.createElement('span');
    ts.className = 'ts';
    ts.textContent = new Date().toLocaleTimeString();
    li.appendChild(ts);
    li.appendChild(document.createTextNode(msg));
    els.logBox.appendChild(li);
    while (els.logBox.childElementCount > MAX_CONSOLE_LINES) {
      els.logBox.removeChild(els.logBox.firstChild);
    }
    els.logBox.scrollTop = els.logBox.scrollHeight;
  }

  function toDisplay(count) {
    switch (state.unit) {
      case 'rev':
        return count / state.ppr;
      case 'deg':
        return (count / state.ppr) * 360;
      default:
        return count;
    }
  }

  function formatNumber(value, unit) {
    if (!isFinite(value)) return '--';
    const d = UNIT_DECIMALS[unit] ?? 0;
    if (unit === 'counts') return Math.round(value).toLocaleString();
    return value.toFixed(d);
  }

  // ------------------------------------------------------------- Environment
  function checkEnvironment() {
    const problems = [];
    if (!('bluetooth' in navigator)) {
      problems.push(
        'This browser does not expose navigator.bluetooth. Use Chrome for Android, ' +
          'Samsung Internet, or Chrome/Edge on desktop. Android System WebView and ' +
          'iOS Safari do not support Web Bluetooth.'
      );
    }
    if (!window.isSecureContext) {
      problems.push('The page is not a secure context. Serve it over HTTPS or use http://localhost.');
    }
    if (problems.length) {
      els.bannerDetail.textContent = problems.join(' ');
      els.banner.hidden = false;
      els.btnConnect.disabled = true;
      log('Web Bluetooth unavailable: ' + problems[0], 'error');
    }
    return problems.length === 0;
  }

  // ----------------------------------------------------------- Notifications
  function onNotification(event) {
    const count = parseCount(event.target.value);
    if (count === null) return;
    handleSample(count);
  }

  function parseCount(dataView) {
    if (!dataView || dataView.byteLength < 4) {
      state.malformed++;
      if (state.malformed === 1 || state.malformed % 100 === 0) {
        log('Ignored malformed payload (' + dataView.byteLength + ' bytes)', 'warn');
      }
      return null;
    }
    const count = dataView.getUint32(0, false); // big-endian uint32
    return count;
  }

  function handleSample(count) {
    const now = performance.now();

    // Rate estimate from consecutive arrival timestamps, with a reset guard:
    // if the device count went backwards the counter was zeroed/wrapped, so
    // treat that interval as 0 rather than a huge negative spike.
    if (state.prevCount !== null) {
      const dt = now - state.prevTs;
      let d = count - state.prevCount;
      if (d < 0) d = 0;
      if (dt > 0) {
        const inst = (d / dt) * 1000;
        state.rate = state.rate ? state.rate + (inst - state.rate) * RATE_EMA : inst;
      }
    }
    state.prevCount = count;
    state.prevTs = now;

    state.lastCount = count;
    state.lastSampleWall = new Date();
    state.samples += 1;

    ring.push(now, count);
    if (state.logging) appendLogRow(new Date(), count);

    state.dirty = true;
    els.chartEmpty.hidden = true;
  }

  // ------------------------------------------------------------------ Render
  let lastSummaryAt = 0;
  function renderLoop(now) {
    if (state.dirty) {
      state.dirty = false;
      updateReadout();
      drawChart();
    }
    if (state.logging && now - lastSummaryAt > 1000) {
      lastSummaryAt = now;
      updateLogSummary();
    }
    requestAnimationFrame(renderLoop);
  }

  // Cache last written strings to avoid needless DOM writes (anti-jitter).
  const lastText = {};
  function write(el, key, text) {
    if (lastText[key] === text) return;
    lastText[key] = text;
    el.textContent = text;
  }

  function updateReadout() {
    const has = state.lastCount !== null;
    // Two equally-sized rate readouts: per 100 ms (the rate is tracked in
    // edges/s, so divide by 10) and per second, both unit-converted.
    write(
      els.mainValue,
      'main',
      has ? formatNumber(toDisplay(state.rate / 10), state.unit) : '--'
    );
    write(els.mainUnit, 'unit', UNIT_LABEL[state.unit] + '/100ms');
    write(
      els.mainValueSec,
      'mainSec',
      has ? formatNumber(toDisplay(state.rate), state.unit) : '--'
    );
    write(els.mainUnitSec, 'unitSec', UNIT_LABEL[state.unit] + '/s');
    write(els.rawCount, 'raw', has ? state.lastCount.toLocaleString() : '--');
    write(els.sampleCount, 'samples', String(state.samples));
    write(
      els.lastUpdate,
      'updated',
      state.lastSampleWall ? state.lastSampleWall.toLocaleTimeString() : '--'
    );
  }

  // --------------------------------------------------------------- Chart draw
  function syncCanvasSize() {
    const dpr = window.devicePixelRatio || 1;
    const cssW = els.chartCanvas.clientWidth;
    const cssH = els.chartCanvas.clientHeight;
    const w = Math.max(1, Math.round(cssW * dpr));
    const h = Math.max(1, Math.round(cssH * dpr));
    if (els.chartCanvas.width !== w || els.chartCanvas.height !== h) {
      els.chartCanvas.width = w;
      els.chartCanvas.height = h;
    }
    return { dpr, cssW, cssH };
  }

  function buildSeries() {
    const n = Math.min(ring.size, state.window);
    if (n < 1) return [];
    const start = ring.size - n;
    const out = [];
    if (state.mode === 'value') {
      for (let k = 0; k < n; k++) out.push(toDisplay(ring.valueAt(start + k)));
    } else {
      for (let k = 1; k < n; k++) {
        const dv = ring.valueAt(start + k) - ring.valueAt(start + k - 1);
        const delta = dv < 0 ? 0 : dv; // reset guard
        if (state.mode === 'delta') {
          out.push(delta);
        } else {
          const dt = ring.timeAt(start + k) - ring.timeAt(start + k - 1);
          out.push(dt > 0 ? (delta / dt) * 100 : 0);
        }
      }
    }
    return out;
  }

  function drawChart() {
    const { dpr, cssW, cssH } = syncCanvasSize();
    if (cssW === 0 || cssH === 0) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    const showRateAxis = state.mode === 'rate';
    const padL = 52;
    const padR = showRateAxis ? 54 : 12;
    const padT = 12;
    const padB = 24;
    const plotW = Math.max(1, cssW - padL - padR);
    const plotH = Math.max(1, cssH - padT - padB);

    const series = buildSeries();
    if (series.length < 2) {
      els.chartEmpty.hidden = false;
      els.chartEmpty.textContent = state.connected ? 'Waiting for data…' : 'Not connected';
      return;
    }

    // Y range
    let yMin;
    let yMax;
    if (state.yAuto) {
      yMin = Infinity;
      yMax = -Infinity;
      for (let i = 0; i < series.length; i++) {
        const v = series[i];
        if (v < yMin) yMin = v;
        if (v > yMax) yMax = v;
      }
      if (!isFinite(yMin) || !isFinite(yMax)) {
        yMin = 0;
        yMax = 1;
      }
      if (yMax === yMin) {
        const half = Math.max(1, Math.abs(yMax) * 0.1);
        yMin -= half;
        yMax += half;
      } else {
        const pad = (yMax - yMin) * 0.08;
        yMin -= pad;
        yMax += pad;
      }
    } else {
      yMin = Math.min(state.yMin, state.yMax);
      yMax = Math.max(state.yMin, state.yMax);
      if (yMax === yMin) yMax = yMin + 1;
    }

    // Grid + Y labels. The left axis always shows the plotted value
    // (edges/100ms in rate mode); in rate mode a secondary right axis shows the
    // same rate in edges/s (exactly 10x the /100ms value), rendered smaller/dim.
    ctx.font = '11px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    const ticks = 4;
    ctx.strokeStyle = 'rgba(34, 58, 99, 0.7)';
    ctx.lineWidth = 1;
    for (let i = 0; i <= ticks; i++) {
      const y = padT + (plotH * i) / ticks;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();
      const value = yMax - ((yMax - yMin) * i) / ticks;
      ctx.fillStyle = '#9fb6d4';
      ctx.textAlign = 'right';
      ctx.fillText(formatNumber(value, state.mode === 'value' ? state.unit : 'counts'), padL - 8, y);
      if (showRateAxis) {
        ctx.fillStyle = '#6f88a8';
        ctx.font = '10px system-ui, sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText(formatNumber(value * 10, 'counts'), padL + plotW + 8, y);
        ctx.font = '11px system-ui, sans-serif';
      }
    }

    // Series line
    const n = series.length;
    const stepX = plotW / (n - 1);
    ctx.strokeStyle = '#4da3ff';
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = padL + stepX * i;
      const norm = (series[i] - yMin) / (yMax - yMin);
      const y = padT + plotH - norm * plotH;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Last-value marker
    const lastX = padL + stepX * (n - 1);
    const lastNorm = (series[n - 1] - yMin) / (yMax - yMin);
    const lastY = padT + plotH - lastNorm * plotH;
    ctx.fillStyle = '#b8f4d4';
    ctx.beginPath();
    ctx.arc(lastX, lastY, 3.2, 0, Math.PI * 2);
    ctx.fill();

    // Axis lines (L-shaped left/bottom; a right edge is added with the /s axis)
    ctx.strokeStyle = '#223a63';
    ctx.beginPath();
    ctx.moveTo(padL, padT);
    ctx.lineTo(padL, padT + plotH);
    ctx.lineTo(padL + plotW, padT + plotH);
    ctx.stroke();
    if (showRateAxis) {
      ctx.beginPath();
      ctx.moveTo(padL + plotW, padT);
      ctx.lineTo(padL + plotW, padT + plotH);
      ctx.stroke();
    }

    // Mode caption
    ctx.textAlign = 'left';
    ctx.fillStyle = '#9fb6d4';
    const caption =
      state.mode === 'value'
        ? 'value (' + UNIT_LABEL[state.unit] + ')'
        : state.mode === 'delta'
        ? 'edges / sample'
        : 'edges / 100ms  ·  edges / s';
    ctx.fillText(caption + ' — ' + n + ' pts', padL + 4, padT + 6);
  }

  // -------------------------------------------------------------------- BLE
  async function connect() {
    if (!checkEnvironment()) return;
    state.userDisconnect = false;
    setBadge('connecting', 'Connecting…');
    log('Requesting device…');
    try {
      state.device = await navigator.bluetooth.requestDevice({
        filters: [{ services: [SERVICE_UUID] }],
        optionalServices: [SERVICE_UUID],
      });
    } catch (err) {
      handleConnectError(err);
      return;
    }
    state.device.addEventListener('gattserverdisconnected', onDisconnected);
    els.devName.textContent = state.device.name || '(unnamed device)';
    try {
      await connectToDevice();
    } catch (err) {
      handleConnectError(err);
    }
  }

  async function connectToDevice() {
    setBadge('connecting', 'Connecting…');
    state.server = await state.device.gatt.connect();
    state.service = await state.server.getPrimaryService(SERVICE_UUID);
    state.charCount = await state.service.getCharacteristic(CHAR_COUNT_UUID);
    try {
      state.charCmd = await state.service.getCharacteristic(CHAR_CMD_UUID);
    } catch (e) {
      state.charCmd = null;
      log('Command characteristic unavailable; device zeroing disabled', 'warn');
    }

    state.connected = true;
    state.reconnectAttempt = 0;
    updateConnectionUI();
    setBadge('connected', 'Connected');
    log('Connected to ' + (state.device.name || 'device'));
    // Logging — and therefore the local auto-save — starts with the connection.
    if (!state.logging) setLogging(true);
    await startStreaming();
  }

  async function startStreaming() {
    const props = state.charCount.properties || {};
    if (props.notify || props.indicate) {
      try {
        state.charCount.addEventListener('characteristicvaluechanged', onNotification);
        await state.charCount.startNotifications();
        state.transport = 'notify';
        els.transportLabel.textContent = 'Notifications';
        log('Subscribed to notifications (0xFFE3)');
        return;
      } catch (err) {
        log('Notification subscribe failed (' + err.message + '); using polling', 'warn');
        state.charCount.removeEventListener('characteristicvaluechanged', onNotification);
      }
    } else {
      log('Characteristic has no notify property; using polling', 'warn');
    }
    startPollingFallback();
  }

  function startPollingFallback() {
    if (!state.charCount || !state.charCount.properties?.read) {
      log('Characteristic is not readable — cannot stream data', 'error');
      setBadge('error', 'Unsupported');
      return;
    }
    stopPollingFallback();
    state.transport = 'poll';
    const interval = clampPollInterval();
    els.transportLabel.textContent = 'Polling @ ' + interval + ' ms';
    log('Polling every ' + interval + ' ms');
    readOnce();
    state.pollTimer = setInterval(readOnce, interval);
  }

  function stopPollingFallback() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function clampPollInterval() {
    let v = Number(els.pollInterval.value);
    if (!Number.isFinite(v)) v = 200;
    return Math.max(50, Math.min(5000, Math.round(v)));
  }

  async function readOnce() {
    if (!state.charCount) return;
    try {
      const view = await state.charCount.readValue();
      const count = parseCount(view);
      if (count !== null) handleSample(count);
    } catch (err) {
      log('Read failed: ' + err.message, 'error');
      stopStreaming();
    }
  }

  function stopStreaming() {
    if (state.charCount) {
      try {
        state.charCount.removeEventListener('characteristicvaluechanged', onNotification);
        if (state.charCount.properties?.notify || state.charCount.properties?.indicate) {
          state.charCount.stopNotifications().catch(() => {});
        }
      } catch (e) {
        /* characteristic may already be invalid after a disconnect */
      }
    }
    stopPollingFallback();
    state.transport = 'idle';
  }

  async function disconnect(userInitiated) {
    state.userDisconnect = userInitiated !== false;
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    stopStreaming();
    try {
      if (state.device && state.device.gatt.connected) {
        state.device.gatt.disconnect();
      }
    } catch (err) {
      log('Disconnect error: ' + err.message, 'warn');
    }
    state.connected = false;
    updateConnectionUI();
    setBadge('idle', 'Idle');
    els.transportLabel.textContent = '—';
    log('Disconnected');
  }

  function onDisconnected() {
    const wasConnected = state.connected;
    state.connected = false;
    stopStreaming();
    updateConnectionUI();
    els.transportLabel.textContent = '—';
    if (wasConnected) {
      log('Device disconnected unexpectedly', 'warn');
      setBadge('error', 'Disconnected');
      if (state.autoReconnect && state.device && !state.userDisconnect) {
        scheduleReconnect();
      }
    }
  }

  function scheduleReconnect() {
    if (state.reconnectTimer) return;
    const delay = Math.min(15000, 1000 * Math.pow(2, state.reconnectAttempt));
    state.reconnectAttempt += 1;
    setBadge('connecting', 'Reconnecting…');
    log('Reconnecting in ' + Math.round(delay / 1000) + 's…');
    state.reconnectTimer = setTimeout(async () => {
      state.reconnectTimer = null;
      if (!state.device || state.userDisconnect) return;
      try {
        await connectToDevice();
      } catch (err) {
        log('Reconnect failed: ' + err.message, 'warn');
        scheduleReconnect();
      }
    }, delay);
  }

  function handleConnectError(err) {
    state.connected = false;
    updateConnectionUI();
    const name = err && err.name;
    if (name === 'NotFoundError') {
      log('No device selected', 'warn');
      setBadge('idle', 'Idle');
    } else if (name === 'SecurityError') {
      log('Blocked: Web Bluetooth needs a secure context (HTTPS / localhost)', 'error');
      setBadge('error', 'Blocked');
    } else if (name === 'NotSupportedError') {
      log('Bluetooth is not supported or enabled on this device', 'error');
      setBadge('error', 'Unsupported');
    } else {
      log('Connection failed: ' + (err?.message || err), 'error');
      setBadge('error', 'Error');
    }
  }

  // ------------------------------------------------------------- Calibration
  async function zeroCount() {
    if (!state.connected || !state.charCmd) {
      log('Cannot zero: no command characteristic', 'warn');
      return;
    }
    try {
      await state.charCmd.writeValue(new Uint8Array([CMD_ZERO_COUNT]));
      log('Zero-count command sent to device');
    } catch (err) {
      log('Zero-count failed: ' + err.message, 'error');
    }
  }

  // ----------------------------------------------------------------- Logging
  // Rows are kept in memory (for the CSV download) and, when supported, mirrored
  // continuously to a file in the Origin Private File System (OPFS) so the data
  // is saved locally without any download prompt and survives reloads.
  const save = {
    supported: !!(navigator.storage && navigator.storage.getDirectory),
    active: false,
    fileHandle: null,
    fileName: null,
    offset: 0,
    pending: [],
    flushing: false,
    timer: null,
  };
  const encoder = new TextEncoder();

  async function saveStart() {
    if (!save.supported) {
      log('Local auto-save unavailable (OPFS not supported here)', 'warn');
      return;
    }
    await saveStop();
    try {
      const dir = await navigator.storage.getDirectory();
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const dev = (state.device && state.device.name) || 'device';
      save.fileName = dev + '_hall_' + stamp + '.csv';
      save.fileHandle = await dir.getFileHandle(save.fileName, { create: true });
      save.offset = 0;
      save.pending = [];
      await saveWrite(CSV_HEADER + '\n');
      save.active = true;
      save.timer = setInterval(saveFlush, 1000);
      log('Auto-saving locally to ' + save.fileName);
      updateLogSummary();
      refreshLocalFiles();
    } catch (err) {
      save.active = false;
      save.fileHandle = null;
      log('Local auto-save could not start: ' + err.message, 'warn');
    }
  }

  async function saveStop() {
    if (save.timer) {
      clearInterval(save.timer);
      save.timer = null;
    }
    // Let any in-flight flush finish, then write out whatever is left.
    while (save.flushing) await new Promise((r) => setTimeout(r, 10));
    await saveFlush();
    save.active = false;
    save.fileHandle = null;
    updateLogSummary();
  }

  function saveAppend(line) {
    if (save.active) save.pending.push(line + '\n');
  }

  async function saveWrite(text) {
    const bytes = encoder.encode(text).length;
    const writable = await save.fileHandle.createWritable({ keepExistingData: true });
    await writable.seek(save.offset);
    await writable.write(text);
    await writable.close();
    save.offset += bytes;
  }

  async function saveFlush() {
    if (!save.active || save.flushing || save.pending.length === 0) return;
    save.flushing = true;
    const text = save.pending.join('');
    save.pending = [];
    try {
      await saveWrite(text);
    } catch (err) {
      log('Local auto-save write failed: ' + err.message, 'error');
    } finally {
      save.flushing = false;
    }
  }

  function appendLogRow(date, count) {
    if (state.logRows.length >= MAX_LOG_ROWS) {
      // Drop the oldest quarter in one shot to avoid per-row O(n) shifts.
      state.logRows.splice(0, Math.floor(MAX_LOG_ROWS / 4));
      state.logTruncated = true;
    }
    const row = [
      date.toISOString(),
      Math.round(performance.now()),
      count,
      // Rate in edges / 100 ms and edges / s (same values as the live readout).
      (state.rate / 10).toFixed(2),
      state.rate.toFixed(2),
    ];
    state.logRows.push(row);
    saveAppend(row.join(','));
  }

  function setLogging(on) {
    if (state.logging === on) return;
    state.logging = on;
    els.btnLogToggle.setAttribute('aria-pressed', on ? 'true' : 'false');
    els.btnLogToggle.textContent = on ? 'Stop logging' : 'Start logging';
    log(on ? 'Data logging started' : 'Data logging stopped');
    if (on) saveStart();
    else saveStop();
    updateLogSummary();
  }

  function toggleLogging() {
    setLogging(!state.logging);
  }

  function updateLogSummary() {
    const n = state.logRows.length;
    let text = n === 0 ? 'No samples logged.' : n.toLocaleString() + ' samples logged.';
    if (state.logTruncated) text += ' Older rows dropped (cap ' + MAX_LOG_ROWS + ').';
    if (save.active && save.fileName) text += ' Auto-saving to ' + save.fileName + '.';
    else if (!save.supported) text += ' Local auto-save unavailable in this browser.';
    els.logSummary.textContent = text;
    els.btnDownloadCSV.disabled = n === 0;
    els.btnClearLog.disabled = n === 0;
  }

  async function refreshLocalFiles() {
    if (!save.supported || !els.localFilesList) return;
    try {
      const dir = await navigator.storage.getDirectory();
      const names = [];
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind === 'file' && name.endsWith('.csv')) names.push(name);
      }
      names.sort().reverse();
      els.localFilesList.textContent = '';
      if (names.length === 0) {
        els.localFilesList.hidden = true;
        log('No local files saved yet');
        return;
      }
      names.slice(0, 25).forEach((name) => {
        const row = document.createElement('div');
        row.className = 'localfile';
        const label = document.createElement('span');
        label.textContent = name;
        const btn = document.createElement('button');
        btn.className = 'btn btn--ghost';
        btn.textContent = 'Download';
        btn.addEventListener('click', () => downloadLocalFile(name));
        row.appendChild(label);
        row.appendChild(btn);
        els.localFilesList.appendChild(row);
      });
      els.localFilesList.hidden = false;
      log('Local files: ' + names.length);
    } catch (err) {
      log('Could not list local files: ' + err.message, 'warn');
    }
  }

  async function downloadLocalFile(name) {
    try {
      const dir = await navigator.storage.getDirectory();
      const handle = await dir.getFileHandle(name);
      const file = await handle.getFile();
      const url = URL.createObjectURL(file);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      log('Downloaded ' + name);
    } catch (err) {
      log('Download failed: ' + err.message, 'error');
    }
  }

  function downloadCSV() {
    if (state.logRows.length === 0) return;
    const lines = [CSV_HEADER];
    for (let i = 0; i < state.logRows.length; i++) {
      lines.push(state.logRows[i].join(','));
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const dev = (state.device && state.device.name) || 'device';
    a.href = url;
    a.download = dev + '_hall_count_' + new Date().toISOString().replace(/[:.]/g, '-') + '.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    log('CSV downloaded (' + state.logRows.length + ' rows)');
  }

  function clearLog() {
    state.logRows = [];
    state.logTruncated = false;
    updateLogSummary();
    log('Log cleared');
  }

  // ------------------------------------------------------------------- View
  function resetView() {
    ring.clear();
    state.samples = 0;
    state.lastCount = null;
    state.prevCount = null;
    state.prevTs = null;
    state.rate = 0;
    state.lastSampleWall = null;
    state.malformed = 0;
    Object.keys(lastText).forEach((k) => delete lastText[k]);
    updateReadout();
    state.dirty = true;
    drawChart();
    log('View reset');
  }

  function updateConnectionUI() {
    const on = state.connected;
    els.btnConnect.disabled = on || !('bluetooth' in navigator);
    els.btnDisconnect.disabled = !on;
    els.btnZero.disabled = !on || !state.charCmd;
    els.pollInterval.disabled = on && state.transport === 'notify';
  }

  // ------------------------------------------------------------------- Init
  function bindUI() {
    els.btnConnect.addEventListener('click', connect);
    els.btnDisconnect.addEventListener('click', () => disconnect(true));
    els.autoReconnect.addEventListener('change', () => {
      state.autoReconnect = els.autoReconnect.checked;
      if (!state.autoReconnect && state.reconnectTimer) {
        clearTimeout(state.reconnectTimer);
        state.reconnectTimer = null;
      }
    });

    els.unitSelect.addEventListener('change', () => {
      state.unit = els.unitSelect.value;
      state.dirty = true;
      updateReadout();
    });
    els.pprInput.addEventListener('change', () => {
      let v = Number(els.pprInput.value);
      if (!Number.isFinite(v) || v < 1) v = 1;
      state.ppr = v;
      els.pprInput.value = String(v);
      state.dirty = true;
      updateReadout();
    });

    els.chartMode.addEventListener('change', () => {
      state.mode = els.chartMode.value;
      state.dirty = true;
    });
    els.windowSize.addEventListener('change', () => {
      state.window = Number(els.windowSize.value) || 300;
      state.dirty = true;
    });
    els.yAuto.addEventListener('change', () => {
      state.yAuto = els.yAuto.checked;
      els.yMin.disabled = state.yAuto;
      els.yMax.disabled = state.yAuto;
      state.dirty = true;
    });
    els.yMin.addEventListener('change', () => {
      state.yMin = Number(els.yMin.value) || 0;
      state.dirty = true;
    });
    els.yMax.addEventListener('change', () => {
      state.yMax = Number(els.yMax.value) || 0;
      state.dirty = true;
    });

    els.btnLogToggle.addEventListener('click', toggleLogging);
    els.btnDownloadCSV.addEventListener('click', downloadCSV);
    els.btnClearLog.addEventListener('click', clearLog);
    els.btnLocalFiles.addEventListener('click', refreshLocalFiles);
    els.btnZero.addEventListener('click', zeroCount);
    els.btnResetView.addEventListener('click', resetView);
    els.btnClearConsole.addEventListener('click', () => {
      els.logBox.textContent = '';
    });

    els.pollInterval.addEventListener('change', () => {
      els.pollInterval.value = String(clampPollInterval());
      if (state.transport === 'poll') startPollingFallback();
    });

    if ('ResizeObserver' in window) {
      new ResizeObserver(() => {
        state.dirty = true;
      }).observe(els.chartCanvas);
    } else {
      window.addEventListener('resize', () => {
        state.dirty = true;
      });
    }
    window.addEventListener('orientationchange', () => {
      state.dirty = true;
    });

    // Flush any buffered local-save rows before the page is frozen/closed.
    window.addEventListener('pagehide', saveFlush);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') saveFlush();
    });
  }

  function init() {
    checkEnvironment();
    bindUI();
    updateConnectionUI();
    updateLogSummary();
    updateReadout();
    setBadge('idle', 'Idle');
    log(
      save.supported
        ? 'Dashboard ready. Logging auto-saves locally on connect.'
        : 'Dashboard ready. Press Connect to pair with SPDMTR.'
    );
    refreshLocalFiles();
    requestAnimationFrame(renderLoop);
  }

  init();
})();
