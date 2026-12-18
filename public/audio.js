// Microphone capture and playback as PCM16 mono at the browser's own rate (about 85 ms chunks),
// the approach of xAI's web voice agent example.

// PCM rates the voice API accepts in session.update.
const SUPPORTED_RATES = [8000, 16000, 22050, 24000, 32000, 44100, 48000];

export function createAudioContext() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx();
  if (SUPPORTED_RATES.includes(ctx.sampleRate)) return ctx;
  ctx.close();
  return new Ctx({ sampleRate: 48000 });
}

export async function startMic(ctx, onChunk) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  const source = ctx.createMediaStreamSource(stream);
  const processor = ctx.createScriptProcessor(4096, 1, 1);
  processor.onaudioprocess = (event) => {
    const input = event.inputBuffer.getChannelData(0);
    let peak = 0;
    const pcm = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      const s = Math.max(-1, Math.min(1, input[i]));
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      peak = Math.max(peak, Math.abs(s));
    }
    onChunk(pcm.buffer, peak);
  };
  source.connect(processor);
  // A ScriptProcessor only runs while connected. Its output stays silent, nothing is written to it.
  processor.connect(ctx.destination);
  return () => {
    processor.disconnect();
    source.disconnect();
    stream.getTracks().forEach((t) => t.stop());
  };
}

// Plays PCM16 chunks back to back and drops everything queued when the caller interrupts.
export function createPlayer(ctx) {
  let nextTime = 0;
  const sources = new Set();
  return {
    play(arrayBuffer) {
      const pcm = new Int16Array(arrayBuffer);
      if (!pcm.length) return;
      const buffer = ctx.createBuffer(1, pcm.length, ctx.sampleRate);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < pcm.length; i += 1) channel[i] = pcm[i] / (pcm[i] < 0 ? 0x8000 : 0x7fff);
      const node = ctx.createBufferSource();
      node.buffer = buffer;
      node.connect(ctx.destination);
      nextTime = Math.max(nextTime, ctx.currentTime + 0.03);
      node.start(nextTime);
      nextTime += buffer.duration;
      sources.add(node);
      node.onended = () => sources.delete(node);
    },
    clear() {
      for (const node of sources) node.stop();
      sources.clear();
      nextTime = 0;
    },
  };
}

// A classic double ring, loud enough to be heard across the room.
export function startRingtone(ctx) {
  let stopped = false;
  const ring = () => {
    if (stopped) return;
    const gain = ctx.createGain();
    gain.gain.value = 0.15;
    gain.connect(ctx.destination);
    for (const freq of [440, 480]) {
      const osc = ctx.createOscillator();
      osc.frequency.value = freq;
      osc.connect(gain);
      osc.start();
      osc.stop(ctx.currentTime + 1.6);
    }
    navigator.vibrate?.([800, 400, 800]);
  };
  ring();
  const timer = setInterval(ring, 3500);
  return () => {
    stopped = true;
    clearInterval(timer);
    navigator.vibrate?.(0);
  };
}
