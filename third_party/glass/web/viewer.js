// The Link tunnel terminates on loopback. Only the one-use document bootstrap is in
// the fragment. Never put it in a request path, storage, console or native event.
import { KIND_VIDEO, KIND_AUDIO, KIND_AUDIO_OPUS, VIDEO_HEADER_LEN, readVideoHeader, frameAck, isViewerMessage, redialDelay, silenceLimit, pictureOverdue, decoderSupports } from './proto.js';
import { VideoStream, createRasterDecoder, probeCodecs, probeDecoders, setDecoderStep } from './video-stream.js';
import { createSound, decodesOpus } from './sound.js';
import { attachControls } from './controls.js';

const token = location.hash.slice(1);
history.replaceState(null, '', '/');
let surface = document.getElementById('screen');
const statLine = document.getElementById('stats');
const report = (type, fields) => window.nsh?.postMessage(JSON.stringify({ type, port: location.port, ...fields }));
const sound = createSound(code => report('notice', { code }));
const controls = attachControls({ sendBytes, control, report, resize, preparePaste, cancelPaste: () => finishPaste(false) });
const pixels = () => ({
  width: Math.round(surface.clientWidth * devicePixelRatio),
  height: Math.round(surface.clientHeight * devicePixelRatio),
});
let current, retryTimer, resizeTimer, closed = false, attempts = 0, deadline;
let audio, quality, display, sessionCodecs = [], pendingCodec, protocolReady = false;
const macKeyboard = /Macintosh|Mac OS X/.test(navigator.userAgent);

// Older shells can only paste from the controlled desktop. A capable
// controller explicitly negotiates waiting for the current clipboard write.
// The viewer never receives clipboard contents, tokens or local paths.
let barrier = false, pasteId = 0, awaitingPaste;
function finishPaste(ok) {
  const pending = awaitingPaste;
  if (!pending) return;
  clearTimeout(pending.timeout);
  awaitingPaste = undefined;
  pending.resolve(ok && pending.session === current && current?.live && !document.hidden);
}
function preparePaste() {
  if (!barrier) return Promise.resolve(true);
  if (!current?.live || document.hidden || awaitingPaste) return Promise.resolve(false);
  return new Promise(resolve => {
    const id = ++pasteId;
    const timeout = setTimeout(() => {
      finishPaste(false);
      report('notice', { code: 'clipboard_not_ready' });
    }, 8000);
    awaitingPaste = { session: current, resolve, id, timeout };
    report('preparePaste', { id });
  });
}

function sendBytes(data) {
  const ws = current?.ws;
  if (!current?.accepted || ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > 512 * 1024) {
    // Stale keys or a delayed click after a reconnect is worse than releasing them all.
    return ws.close();
  }
  ws.send(data);
}
function control(msg) { sendBytes(JSON.stringify(msg)); }
function resize() {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => control({ type: 'viewport', ...pixels() }), 130);
}
function release(session) {
  if (!session || session !== current) return;
  clearTimeout(session.resumeTimer);
  finishPaste(false);
  controls.setLive(false);
  session.video?.release();
  sound.stop();
  current = undefined;
  session.ws.close();
}
function end(code) {
  if (closed) return;
  closed = true;
  clearTimeout(retryTimer);
  clearTimeout(resizeTimer);
  clearInterval(watchdog);
  if (!code) {
    controls.release();
    control({ type: 'close' });
  }
  release(current);
  if (code) report('error', { code });
}
function retry(session) {
  if (session !== current || closed) return;
  release(session);
  const now = performance.now();
  deadline ??= now + 24000;
  if (now >= deadline) return end('viewer_disconnected');
  report('reconnecting', {});
  retryTimer = setTimeout(connect, redialDelay(attempts++));
}
function size(width, height) {
  controls.size(width, height);
  control({ type: 'presented', width, height });
}
// A layout message is an ordered boundary on the media socket. Neither
// the previous canvas nor an outstanding JPEG decode belongs to the new
// display. Wait for its first *paint* before sending any input again.
function freezePicture(session) {
  finishPaste(false);
  clearTimeout(session.resumeTimer);
  session.resuming = undefined;
  controls.setLive(false);
  session.live = false;
  session.drawing = undefined;
  session.video?.release();
  surface.style.visibility = 'hidden';
}
function reportLayout(session) {
  report('layout', {
    active: session.hello.layout.active, displays: session.hello.layout.displays,
    missing: session.missing === true,
  });
}
function setLayout(session, layout, initial = false) {
  const has = id => layout.displays.some(d => d.id === id);
  // On redial the host may initially offer the primary screen. Never
  // operate it in place of a previously selected (possibly unplugged) one.
  if (initial && display && display.id !== layout.active) {
    // Request even a missing ID so the host can stop the original
    // source and let the user select an available monitor.
    session.requested = display.id;
    session.waitingSince = performance.now();
    control(display);
  }
  if (!initial) {
    freezePicture(session);
    session.waitingSince ??= performance.now();
  }
  session.hello.layout = layout;
  if (session.requested === layout.active) session.requested = undefined;
  // A redial or a rapid series of switches may yield an intermediate
  // layout in which the previous monitor has disappeared. If our target
  // still exists, wait for that acknowledgement without flashing the picker.
  if (session.requested != null && has(session.requested)) return;
  session.missing = !has(layout.active) || (display != null && display.id !== layout.active);
  if (session.missing) {
    session.requested = undefined;
    session.waitingSince = undefined;
    deadline = undefined;
    if (initial) freezePicture(session);
  } else if (session.requested == null) {
    display = { type: 'display', id: layout.active };
    controls.setLayout(layout);
  }
  reportLayout(session);
}
function clearTouch(session) {
  const hello = session.hello;
  if (hello?.platform === 'windows' && hello.nativeTouch === true && hello.viewOnly === false) {
    sendBytes(Uint8Array.of(0x21, 1));
  }
}
function painted(session) {
  if (session !== current || session.live || session.missing || session.requested != null || document.hidden) return;
  session.live = true;
  session.painted = true;
  session.waitingSince = undefined;
  session.resuming = undefined;
  clearTimeout(session.resumeTimer);
  surface.style.visibility = '';
  attempts = 0;
  deadline = undefined;
  size(surface.width, surface.height);
  // The first rendered-frame ACK precedes this packet on the same socket.
  // A release on the previous screen may have arrived while input was frozen.
  clearTouch(session);
  controls.setLive(true);
  report('frame', { width: surface.width, height: surface.height, codec: session.codec });
}
function fallback(session) {
  if (session !== current || session.switching) return;
  if (session.codec === 'jpeg') return end('decoder_unavailable');
  freezePicture(session);
  session.waitingSince = performance.now();
  session.switching = true;
  sessionCodecs = sessionCodecs.filter(c => c !== session.codec);
  pendingCodec = sessionCodecs.includes('h264') ? 'h264' : 'jpeg';
  setDecoderStep(0);
  control({ type: 'fallback' });
  report('notice', { code: 'decoder_fallback' });
}

function videoFor(session) {
  const video = new VideoStream(0, {
    log() {},
    stats: { frames: 0, dropped: 0, bytes: 0 },
    post(msg) {
      if (session !== current) return;
      if (msg.type === 'size') size(msg.width, msg.height);
      if (msg.type === 'decoderExhausted') fallback(session);
      if (msg.type === 'canvasLost') queueMicrotask(() => {
        if (current !== session) return;
        surface = controls.replaceCanvas();
        video.setCanvas(surface);
        sendBytes(Uint8Array.of(4, 0));
      });
    },
    paused: () => document.hidden || current !== session,
    hostNowUs: () => undefined,
    firstFrame: () => painted(session),
    requestKeyframe() {
      if (current === session) sendBytes(Uint8Array.of(4, 0));
    },
    ack(_, id, ms) {
      if (current === session) sendBytes(frameAck(0, id, ms === undefined ? 0 : Math.max(0.1, ms)));
    },
  });
  video.setCanvas(surface);
  return video;
}

async function raster(session, bytes, id) {
  const start = performance.now();
  if (session.drawing || document.hidden) return sendBytes(frameAck(0, id));
  const ticket = session.drawing = {};
  let bitmap;
  try {
    const blob = new Blob([bytes.subarray(VIDEO_HEADER_LEN)], { type: bytes[0] === 0x32 ? 'image/png' : 'image/jpeg' });
    bitmap = await session.decodeRaster(blob);
    if (session !== current || ticket !== session.drawing || document.hidden) return;
    if (surface.width !== bitmap.width || surface.height !== bitmap.height) {
      surface.width = bitmap.width;
      surface.height = bitmap.height;
      size(bitmap.width, bitmap.height);
    }
    surface.getContext('2d', { alpha: false }).drawImage(bitmap, 0, 0);
    sendBytes(frameAck(0, id, Math.max(0.1, performance.now() - start)));
    painted(session);
  } catch {
    if (current === session && ticket === session.drawing) end('decoder_unavailable');
  } finally {
    bitmap?.close?.();
    if (ticket === session.drawing) session.drawing = undefined;
  }
}
function onPacket(session, buffer) {
  if (!session.accepted) return;
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  if (bytes[0] === KIND_AUDIO || bytes[0] === KIND_AUDIO_OPUS) {
    try { sound.receive(view, bytes); }
    catch { sound.stop(); report('notice', { code: 'audio_unavailable' }); }
    return;
  }
  if (bytes.length <= VIDEO_HEADER_LEN || session.requested != null || session.missing) return;
  const header = readVideoHeader(view);
  const codec = bytes[0] === KIND_VIDEO ? (header.flags & 2 ? 'hevc' : 'h264') : 'jpeg';
  if (session.switching && codec !== pendingCodec) return;
  session.switching = false;
  session.codec = codec;
  if (bytes[0] === 0x31 || bytes[0] === 0x32) return void raster(session, bytes, header.frameId);
  if (bytes[0] === KIND_VIDEO && header.fragCount === 1) {
    try { session.video.onFragment(header, bytes); }
    catch { fallback(session); }
  }
}

function onText(session, msg) {
  switch (msg.type) {
    case 'hello':
      if (msg.protocol !== 2 || session.accepted) return end('unsupported_protocol');
      session.accepted = true;
      session.hello = msg;
      session.codec = msg.codec;
      session.video = videoFor(session);
      controls.setup(msg);
      session.audio = msg.audio;
      sound.enable(msg.audio && (audio ?? true) && !document.hidden);
      if (quality) control(quality);
      if (audio === false) control({ type: 'audio', enabled: false });
      if (document.hidden) control({ type: 'paused', paused: true });
      report('ready', { platform: msg.platform, viewOnly: msg.viewOnly, audio: msg.audio, nativeTouch: msg.nativeTouch === true });
      setLayout(session, msg.layout, true);
      break;
    case 'notice':
      if (msg.code === 'shortcut_layout_unavailable' || msg.code === 'input_text_unavailable') {
        report('notice', { code: msg.code });
      }
      if (msg.code === 'native_touch_unavailable' && session.hello?.nativeTouch) {
        session.hello.nativeTouch = false;
        controls.release();
        controls.setup(session.hello);
        controls.command({ type: 'touch', mode: 'pointAndDrag' });
        report('notice', { code: msg.code });
      }
      // Display removal comes with an ordered layout. A separate notice
      // can be older than the most recent monitor selection.
      if (msg.code === 'audio_unavailable' && audio !== false) {
        audio = false;
        sound.enable(false);
        report('notice', { code: msg.code });
      }
      break;
    case 'shortcutKeys':
      if (session.hello?.viewOnly === false) {
        session.hello.shortcutKeys = msg.shortcutKeys;
        controls.setShortcutKeys?.(msg.shortcutKeys);
      }
      break;
    case 'inputReset':
      // The host released its modifier keys and pointer after a missed
      // round trip. Drop virtual latches, IME drafts and pending paste too.
      finishPaste(false);
      controls.release();
      clearTouch(session);
      break;
    case 'layout':
      setLayout(session, msg);
      break;
    case 'stats': {
      const s = msg.stats;
      if (!statLine.classList.contains('hidden') && s.width > 0 && s.height > 0) {
        statLine.textContent = s.width + '×' + s.height + '  ' + s.codec.toUpperCase() + (s.hardwareEncoder ? ' HW  ' : ' SW  ') +
          Math.round(s.fps) + ' FPS  ' + s.bitrateKbps + ' kbps  ' + s.rttMs + ' ms RTT' +
          '\n↑ ' + Math.round(s.encodeMs) + ' ms  ↓ ' + Math.round(s.decodeMs) + ' ms  ' + s.framesDropped + ' / ' + s.framesEncoded;
      }
      report('stats', { stats: s });
      break;
    }
    case 'error':
      if (['viewer_busy', 'send_timeout', 'viewer_disconnected'].includes(msg.code)) return retry(session);
      end(msg.code);
      break;
  }
}

// Give the host the bytes and elapsed time of the actual viewer download.
// The host decides whether to use this as a conservative startup sample.
function startupSample() {
  const modules = performance.getEntriesByType?.('resource')?.filter(row =>
    row.name.startsWith(location.origin + '/') && row.encodedBodySize > 0 && row.responseStart > 0
  );
  if (!modules?.length) return {};
  // Exclude connection setup, cache hits and dependency waterfalls on a long path.
  const largest = modules.reduce((a, b) => a.encodedBodySize > b.encodedBodySize ? a : b);
  return { loadedBytes: largest.encodedBodySize,
    loadedMs: Math.round(largest.responseEnd - largest.responseStart) };
}

function connect() {
  if (closed) return;
  if (deadline != null && performance.now() >= deadline) return end('viewer_disconnected');
  const ws = new WebSocket('ws://' + location.host + '/stream');
  const session = current = { ws, last: performance.now(), live: false, accepted: false, decodeRaster: createRasterDecoder() };
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => {
    if (session !== current) return ws.close();
    ws.send(JSON.stringify({ protocol: 2, token, codecs: sessionCodecs, macKeyboard,
      nativeTouch: navigator.maxTouchPoints > 0, ...pixels(), ...startupSample() }));
  };
  ws.onmessage = event => {
    if (session !== current) return;
    session.last = performance.now();
    if (typeof event.data === 'string') onText(session, JSON.parse(event.data));
    else onPacket(session, event.data);
  };
  ws.onclose = () => retry(session);
}

const watchdog = setInterval(() => {
  if (!current) return;
  if (document.hidden && current.accepted && deadline == null) return;
  const now = performance.now();
  // HTTP and WS connect on local loopback even when Link is offline.
  // Stop accepting input on the frozen picture. Bound each redial so
  // a stale local tunnel cannot consume the entire reconnect window.
  if (deadline != null && now >= deadline) return end('viewer_disconnected');
  const silence = silenceLimit(current, current.ws.readyState === WebSocket.CONNECTING, deadline == null ? 0 : attempts);
  if (now - current.last > silence) return retry(current);
  if (!document.hidden && pictureOverdue(current, now)) return retry(current);
  if (!current.missing && current.requested == null) current.video?.checkStall();
}, 250);

document.addEventListener('visibilitychange', () => {
  const paused = document.hidden;
  if (paused && current) freezePicture(current);
  sound.enable(!paused && current?.audio && (audio ?? true));
  if (!paused && current?.painted && !current.live && !current.missing) {
    // The OS may have suspended timers, the decoder and even networking.
    // A short pause normally paints immediately. For a longer one keep
    // input frozen and let the native surface show its recovery state.
    const session = current;
    session.resuming = performance.now();
    clearTimeout(session.resumeTimer);
    session.resumeTimer = setTimeout(() => {
      if (current === session && !session.live && !document.hidden && !session.missing) {
        report('reconnecting', {});
      }
    }, 180);
    if (session.resuming - session.last > 2500) return retry(session);
  }
  control({ type: 'paused', paused });
  if (!paused) resize();
});
window.addEventListener('blur', () => finishPaste(false));
window.addEventListener('pagehide', () => end());
window.addEventListener('message', event => {
  if (!isViewerMessage(event, window)) return;
  let msg;
  try { msg = typeof event.data === 'string' ? JSON.parse(event.data) : event.data; } catch { return; }
  if (!msg || closed) return;
  switch (msg.type) {
    case 'pasteBarrier':
      if (barrier !== !!msg.enabled) finishPaste(false);
      barrier = !!msg.enabled;
      break;
    case 'pasteReady':
      if (awaitingPaste && msg.id === awaitingPaste.id) {
        if (msg.ok !== true) report('notice', { code: 'clipboard_not_ready' });
        finishPaste(msg.ok === true);
      }
      break;
    case 'state': {
      const hello = current?.hello;
      if (!hello) break;
      report('ready', { platform: hello.platform, viewOnly: hello.viewOnly, audio: hello.audio, nativeTouch: hello.nativeTouch === true });
      reportLayout(current);
      if (current.live) report('frame', { width: surface.width, height: surface.height, codec: current.codec });
      break;
    }
    case 'stats':
      statLine.classList.toggle('hidden', !msg.enabled);
      break;
    case 'quality':
      control(quality = msg);
      break;
    case 'audio':
      audio = Boolean(msg.enabled);
      sound.enable(audio && current?.audio && !document.hidden);
      control({ type: 'audio', enabled: audio });
      break;
    case 'display':
      if (!current?.accepted || !Number.isInteger(msg.id) ||
          !current.hello.layout.displays.some(d => d.id === msg.id)) break;
      freezePicture(current);
      current.waitingSince = performance.now();
      current.requested = msg.id;
      current.missing = false;
      control(display = { type: 'display', id: msg.id });
      break;
    case 'close':
      end();
      break;
    default:
      controls.command(msg);
  }
});

async function start() {
  if (!/^[a-f0-9]{64}$/i.test(token)) return end('invalid_viewer_token');
  const video = globalThis.VideoDecoder && globalThis.EncodedVideoChunk;
  const [opus, h264, codecs] = await Promise.all([
    decodesOpus(),
    video && decoderSupports(VideoDecoder, { codec: 'avc1.42E01F' }),
    video ? probeCodecs(false) : [],
    video && probeDecoders(() => {}),
  ]);
  if (h264) sessionCodecs.push('h264');
  if (codecs.includes('hevc')) sessionCodecs.push('hevc');
  if (opus) sessionCodecs.push('opus');
  protocolReady = true;
  connect();
}
start().catch(() => {
  if (protocolReady) return end('unsupported_protocol');
  sessionCodecs = [];
  connect();
});
