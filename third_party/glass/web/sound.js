// Adapted from Glass worker.js. Decode only device output. No microphone access.
import { AUDIO_HEADER_LEN, KIND_AUDIO_OPUS, decoderSupports, readAudioHeader } from './proto.js';

const opusConfig = { codec: 'opus', sampleRate: 48000, numberOfChannels: 2 };

export async function decodesOpus() {
  return decoderSupports(globalThis.AudioDecoder, opusConfig);
}

export function createSound(onError) {
  let context, decoder, port;
  // A pending autoplay request may not settle until the next trusted gesture.
  // Let that gesture call resume() synchronously, even while loading the node.
  async function resume() {
    const audio = context;
    if (!audio || document.hidden || (audio.state !== 'suspended' && audio.state !== 'interrupted')) return;
    try {
      await audio.resume();
    } catch {
      if (context === audio && audio.state !== 'running') onError('audio_unavailable');
    }
  }
  async function start() {
    if (context) return resume();
    let audio;
    try {
      audio = context = new AudioContext({ latencyHint: 'interactive' });
      let playing = audio.state === 'running';
      audio.onstatechange = () => {
        if (context !== audio) return;
        const wasPlaying = playing;
        playing = audio.state === 'running';
        if (wasPlaying && !playing) {
          // Do not replay queued output from before an OS interruption.
          closeDecoder();
          port?.postMessage({ reset: true });
          resume();
        }
      };
      await audio.audioWorklet.addModule('/audio-worklet.js');
      if (context !== audio) return;
      const node = new AudioWorkletNode(audio, 'glass-audio', {
        outputChannelCount: [2], processorOptions: { baseLatency: audio.baseLatency },
      });
      port = node.port;
      node.connect(audio.destination);
      resume();
    } catch {
      // Muting, backgrounding or reconnecting can close the context mid-load.
      if (context !== audio) return;
      stop();
      onError('audio_unavailable');
    }
  }
  function closeDecoder() {
    if (decoder && decoder.state !== 'closed') decoder.close();
    decoder = undefined;
  }
  function stop() {
    closeDecoder();
    port = undefined;
    if (context) {
      context.onstatechange = null;
      context.close().catch(() => {});
      context = undefined;
    }
  }
  function output(source, audio) {
    try {
      if (source !== decoder || !port || context?.state !== 'running') return;
      const planes = [];
      for (let i = 0; i < Math.min(audio.numberOfChannels, 2); i++) {
        const plane = new Float32Array(audio.numberOfFrames);
        audio.copyTo(plane, { planeIndex: i, format: 'f32-planar' });
        planes.push(plane);
      }
      port.postMessage({ planes }, planes.map(p => p.buffer));
    } finally {
      audio.close();
    }
  }
  function receive(view, bytes) {
    if (!port || context?.state !== 'running' || bytes.length <= AUDIO_HEADER_LEN) return;
    if (bytes[0] !== KIND_AUDIO_OPUS) {
      const pcm = bytes.slice(AUDIO_HEADER_LEN).buffer;
      port.postMessage({ pcm, channels: view.getUint8(1) }, [pcm]);
      return;
    }
    if (!decoder || decoder.state !== 'configured') {
      const source = decoder = new AudioDecoder({
        output: audio => output(source, audio),
        error: () => {
          if (source !== decoder) return;
          decoder = undefined;
          onError('opus_failed');
        },
      });
      decoder.configure(opusConfig);
    }
    if (decoder.decodeQueueSize > 10) return;
    const { captureUs } = readAudioHeader(view);
    decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: captureUs, data: bytes.subarray(AUDIO_HEADER_LEN) }));
  }
  window.addEventListener('pointerdown', resume, true);
  window.addEventListener('keydown', resume, true);
  window.addEventListener('focus', resume);
  window.addEventListener('pageshow', resume);
  return { receive, stop, enable(on) { if (on) start(); else stop(); } };
}
