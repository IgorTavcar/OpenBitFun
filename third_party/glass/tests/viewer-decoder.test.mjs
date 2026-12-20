import assert from 'node:assert/strict';
import test from 'node:test';
import { decoderSupports } from '../web/proto.js';
import { createRasterDecoder, setDecoderStep, VideoStream } from '../web/video-stream.js';

function install(t, name, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else delete globalThis[name];
  });
}

test('missing, rejecting, throwing and stalled codec services do not block connection', async () => {
  assert.equal(await decoderSupports(null, {}), false);
  for (const isConfigSupported of [
    () => Promise.reject(new Error('no device')),
    () => { throw new Error('unsupported codec'); },
    () => new Promise(() => {}),
    () => ({ supported: false }),
  ]) {
    assert.equal(await decoderSupports({ isConfigSupported }, {}, 5), false);
  }
  const encoder = { isConfigSupported: cfg => ({ supported: cfg.codec === 'opus' }) };
  assert.equal(await decoderSupports(encoder, { codec: 'opus' }), true);
});

test('a silent decoder gets a fresh keyframe, then gives way to another codec', () => {
  setDecoderStep(0);
  const events = [];
  const video = new VideoStream(0, {
    log() {},
    requestKeyframe: () => events.push('keyframe'),
    post: msg => events.push(msg.type),
  });
  function stalledDecoder(id) {
    video.decoder = { close: () => events.push('close' + id) };
    video.acks.set(id, { at: 1000, id });
  }
  stalledDecoder(1);
  video.checkStall(2000);
  assert.deepEqual(events, []);
  video.checkStall(2500);
  assert.deepEqual(events, ['keyframe', 'close1']);
  stalledDecoder(2);
  video.checkStall(2500);
  assert.deepEqual(events, ['keyframe', 'close1', 'close2', 'decoderExhausted']);
  assert.equal(video.acks.size, 0);
  assert.equal(video.decoder, undefined);
  video.checkStall(6000);
  assert.equal(events.length, 4);
  setDecoderStep(0);
});

test('a suspended stream never advances fallback using its previous decoder', async t => {
  let resolve;
  install(t, 'VideoDecoder', { isConfigSupported: () => new Promise(r => { resolve = r; }) });
  const events = [];
  setDecoderStep(0);
  const video = new VideoStream(0, { log() {}, post: msg => events.push(msg.type) });
  const probe = video.stepDownDecoder();
  video.release();
  resolve({ supported: true });
  await probe;
  assert.deepEqual(events, []);
});

test('raster decoding uses an image when the bitmap API fails or stalls, and closes late bitmaps', async t => {
  const urls = [];
  const freed = [];
  install(t, 'Image', class {
    async decode() { urls.push(this.src); }
  });
  t.mock.method(URL, 'revokeObjectURL', url => freed.push(url));
  t.mock.method(URL, 'createObjectURL', () => 'blob:synthetic-' + urls.length);
  let late;
  let closed = 0;
  const bitmap = { close: () => closed++ };
  let attempt = 0;
  install(t, 'createImageBitmap', async () => {
    if (++attempt === 1) return bitmap;
    if (attempt === 2) throw new Error('unsupported JPEG');
    if (attempt === 3) return new Promise(r => { late = r; });
    return bitmap;
  });
  const jpeg = { type: 'image/jpeg' };
  const png = { type: 'image/png' };
  const decode = createRasterDecoder(5);
  assert.equal(await decode(jpeg), bitmap);
  assert.equal(urls.length, 0);
  assert.ok(await decode(jpeg) instanceof Image);
  assert.ok(await decode(jpeg) instanceof Image);
  assert.equal(attempt, 2);
  assert.ok(await decode(png) instanceof Image);
  assert.ok(await decode(png) instanceof Image);
  assert.equal(attempt, 3);
  assert.equal(await createRasterDecoder(5)(jpeg), bitmap);
  assert.equal(attempt, 4);
  assert.deepEqual(urls, ['blob:synthetic-0', 'blob:synthetic-1', 'blob:synthetic-2', 'blob:synthetic-3']);
  assert.deepEqual(freed, urls);
  assert.equal(closed, 0);
  late(bitmap);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, 1);
});

// Annex B samples from x265, including an input that needs a conformance window.
const wide = Buffer.from('00000001420101016000000300900000030000030078a003b080104753e595952930bc05a02000000300200000030021', 'hex');
const hd = Buffer.from('0000000142010101600000030090000003000003005da00280802d16595952930bc05a020000030002000003000210', 'hex');

function makeSurface(t) {
  const events = [];
  install(t, 'VideoDecoder', class {
    constructor({ output }) { this.output = output; }
    configure(config) { this.config = config; this.state = 'configured'; }
    close() { this.state = 'closed'; }
  });
  const video = new VideoStream(0, {
    log() {}, hostNowUs() {}, stats: { frames: 0 },
    firstFrame: () => events.push('painted'),
    ack: () => events.push('ack'),
    post: msg => events.push(msg.type),
  });
  video.ctx = { canvas: {}, drawImage: (_, ...rect) => events.push(rect) };
  function frame(displayWidth, displayHeight) {
    return { timestamp: 1, displayWidth, displayHeight, close: () => events.push('released') };
  }
  return { events, video, frame };
}

test('HEVC config follows each SPS and crops padded output only once', t => {
  const { video, events, frame } = makeSurface(t);
  assert.ok(video.ensureDecoder(wide, true));
  const decoder = video.decoder;
  assert.equal(decoder.config.codedWidth, 1888);
  assert.equal(decoder.config.codedHeight, 1040);
  decoder.output(frame(1888, 1040));
  assert.deepEqual(events.splice(0), ['codec', 'size', [0, 0, 1886, 1028, 0, 0, 1886, 1028], 'painted', 'released']);
  decoder.output(frame(1886, 1028));
  assert.deepEqual(events.splice(0), [[0, 0], 'painted', 'released']);
  assert.ok(video.ensureDecoder(hd, true));
  assert.equal(decoder.state, 'closed');
  assert.equal(video.decoder.config.codedWidth, 1280);
  assert.equal(video.decoder.config.codedHeight, 720);
  decoder.output(frame(1280, 720));
  video.decoder.output(frame(1280, 720));
  assert.deepEqual(events, ['codec', 'released', 'size', [0, 0], 'painted', 'released']);
});

test('incorrectly sized HEVC cannot unlock input or acknowledge a cropped desktop', t => {
  const { video, events, frame } = makeSurface(t);
  assert.ok(video.ensureDecoder(wide, true));
  const decoder = video.decoder;
  video.acks.set(1, { at: performance.now(), id: 1 });
  decoder.output(frame(1280, 720));
  decoder.output(frame(1886, 1028));
  assert.equal(decoder.state, 'closed');
  assert.equal(video.decoder, undefined);
  assert.equal(video.acks.size, 0);
  assert.deepEqual(events, ['codec', 'released', 'decoderExhausted', 'released']);
});

test('truncated and unbounded HEVC parameters do not start a decoder', t => {
  const { video, events } = makeSurface(t);
  for (const invalid of [wide.subarray(0, 20), Buffer.concat([wide.subarray(0, 22), Buffer.alloc(1000)])]) {
    assert.equal(video.ensureDecoder(invalid, true), false);
    assert.equal(video.decoder, undefined);
  }
  assert.deepEqual(events, ['decoderExhausted', 'decoderExhausted']);
});

// Constrained Baseline and High profile IDRs, coded as 66 rows of macroblocks.
for (const sps of ['6742c028d900780217e6c044000003000400000300f03c60c920', '67640028acd940780217e6c044000003000400000300f03c60c658']) {
  test('AVC config preserves the visible desktop after fallback, profile ' + sps.slice(2, 4), t => {
    const { video, events, frame } = makeSurface(t);
    assert.ok(video.ensureDecoder(wide, true));
    const hevc = video.decoder;
    for (const start of ['00000001', '000001']) {
      assert.ok(video.ensureDecoder(Buffer.from(start + sps + '00000168ff', 'hex')));
      assert.equal(hevc.state, 'closed');
      const decoder = video.decoder;
      assert.equal(decoder.config.codedWidth, 1920);
      assert.equal(decoder.config.codedHeight, 1056);
      events.length = 0;
      decoder.output(frame(1920, 1056));
      assert.ok(events.some(Array.isArray));
      assert.deepEqual(events.find(Array.isArray), [0, 0, 1920, 1046, 0, 0, 1920, 1046]);
      decoder.output(frame(1920, 1046));
      assert.deepEqual(events.slice(-3), [[0, 0], 'painted', 'released']);
      events.length = 0;
      decoder.output(frame(1280, 720));
      assert.deepEqual(events, ['released', 'decoderExhausted']);
    }
  });
}

test('truncated AVC parameters cannot unlock the desktop', t => {
  const { video, events } = makeSurface(t);
  assert.equal(video.ensureDecoder(Buffer.from('0000000167640028ac', 'hex')), false);
  assert.equal(video.decoder, undefined);
  assert.deepEqual(events, ['decoderExhausted']);
});
