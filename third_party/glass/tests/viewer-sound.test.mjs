// Replay audio lifecycle races without an audio device or a microphone.
import assert from "node:assert/strict";
import test from "node:test";
import { AUDIO_HEADER_LEN, KIND_AUDIO, KIND_AUDIO_OPUS } from "../web/proto.js";
import { createSound } from "../web/sound.js";

function install(t, globals) {
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old);
      else delete globalThis[key];
    });
  }
}

function playback(t) {
  const contexts = [], decoders = [], notices = [];
  const globals = {
    window: new EventTarget(),
    document: { hidden: false },
    AudioContext: class {
      state = "running";
      module = Promise.withResolvers();
      audioWorklet = { addModule: () => this.module.promise };
      received = [];
      constructor() { contexts.push(this); }
      async resume() { this.state = "running"; }
      async close() { this.state = "closed"; }
    },
    AudioWorkletNode: class {
      constructor(context) {
        this.port = { postMessage: data => context.received.push(data) };
      }
      connect() {}
    },
    AudioDecoder: class {
      constructor(callbacks) { decoders.push(callbacks); }
      configure() { this.state = "configured"; }
      decode() {}
      close() { this.state = "closed"; }
    },
    EncodedAudioChunk: class {},
  };
  install(t, globals);
  const sound = createSound(code => notices.push(code));
  const start = () => {
    sound.enable(true);
    return contexts.at(-1);
  };
  const send = (kind = KIND_AUDIO) => {
    const bytes = new Uint8Array(AUDIO_HEADER_LEN + 4);
    bytes.set([kind, 2]);
    sound.receive(new DataView(bytes.buffer), bytes);
  };
  return { start, send, sound, contexts, decoders, notices };
}

test("rapid mute and unmute while the old worklet is loading", async t => {
  const { start, send, sound, notices } = playback(t);
  const first = start();
  sound.enable(false);
  const next = start();
  assert.notEqual(first, next);
  next.module.resolve();
  first.module.reject(new Error("context closed"));
  await Promise.resolve();
  send();
  assert.equal(first.state, "closed");
  assert.equal(next.received.length, 1);
  assert.deepEqual(notices, []);
});

test("a stalled autoplay request allows a gesture, interruptions allow focus, mute stays muted", async t => {
  const { start, sound, contexts, notices } = playback(t);
  const audio = start();
  audio.state = "suspended";
  const pending = Promise.withResolvers();
  audio.resume = () => pending.promise;
  audio.module.resolve();
  await Promise.resolve();
  delete audio.resume;
  window.dispatchEvent(new Event("pointerdown"));
  assert.equal(audio.state, "running");
  pending.reject(new Error("obsolete autoplay request"));
  await Promise.resolve();
  assert.deepEqual(notices, []);
  audio.state = "interrupted";
  document.hidden = true;
  window.dispatchEvent(new Event("focus"));
  assert.equal(audio.state, "interrupted");
  document.hidden = false;
  window.dispatchEvent(new Event("focus"));
  assert.equal(audio.state, "running");
  audio.state = "suspended";
  audio.onstatechange();
  assert.equal(audio.state, "running");
  assert.deepEqual(audio.received, [{ reset: true }]);
  sound.stop();
  window.dispatchEvent(new Event("focus"));
  window.dispatchEvent(new Event("keydown"));
  assert.equal(audio.state, "closed");
  assert.equal(contexts.length, 1);
});

test("old decoder output and failures cannot reach the next session", async t => {
  const { start, send, sound, decoders, notices } = playback(t);
  start().module.resolve();
  await Promise.resolve();
  send(KIND_AUDIO_OPUS);
  sound.stop();
  const next = start();
  next.module.resolve();
  await Promise.resolve();
  send(KIND_AUDIO_OPUS);
  let released = false;
  decoders[0].output({ close() { released = true; } });
  decoders[0].error();
  send(KIND_AUDIO_OPUS);
  assert.equal(released, true);
  assert.equal(next.received.length, 0);
  assert.equal(decoders.length, 2);
  assert.deepEqual(notices, []);
  decoders[1].error();
  assert.deepEqual(notices, ["opus_failed"]);
});

test("worklet keeps desktop latency, covers Android output bursts and discards stale sound", async t => {
  let Processor;
  install(t, {
    sampleRate: 48000,
    AudioWorkletProcessor: class { port = { postMessage() {} }; },
    registerProcessor(name, type) { assert.equal(name, "glass-audio"); Processor = type; },
  });
  await import("../web/audio-worklet.js");
  const player = baseLatency => new Processor({ processorOptions: { baseLatency } });
  const push = (node, frames, value = 0.5) =>
    node.port.onmessage({ data: { planes: [new Float32Array(frames).fill(value)] } });
  const render = node => {
    const out = new Float32Array(128);
    node.process([], [[out]]);
    return out;
  };
  for (const latency of [undefined, 0, 0.005, 0.020]) {
    const node = player(latency);
    push(node, 40 * 48 - 1);
    assert.equal(render(node)[0], 0);
    push(node, 1);
    assert.equal(render(node)[0], 0.5);
    push(node, 150 * 48);
    assert.equal(node.queued(), 40 * 48);
  }
  const slow = player(5);
  assert.equal(slow.targetFrames, 124 * 48);
  assert.equal(slow.maxFrames, 224 * 48);

  const phone = player(0.090833333);
  const quantum = 34 * 128;
  push(phone, quantum);
  assert.equal(render(phone)[0], 0);
  for (let burst = 0; burst < 12; burst++) {
    push(phone, quantum + (burst % 2 ? 480 : -480));
    for (let i = 0; i < 34; i++) assert.equal(render(phone)[127], 0.5);
  }
  assert.equal(phone.underruns, 0);
  phone.port.onmessage({ data: { reset: true } });
  assert.equal(render(phone)[0], 0);
  push(phone, 2 * quantum, -0.5);
  assert.ok(render(phone).every(sample => sample === -0.5));
});
