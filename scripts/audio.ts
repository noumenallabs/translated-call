// Sound for the scripts that play lines into the translator: 16-bit mono at the rate the extension sends.

export const RATE = 16000;
export const FRAME_BYTES = (RATE / 25) * 2; // 40 ms
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const silence = (ms: number) => Buffer.alloc((RATE / 1000) * ms * 2);

export function resample(pcm: Buffer, from: number, to: number): Buffer {
  const count = Math.floor((pcm.length / 2) * (to / from));
  const out = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i++) {
    const at = (i * from) / to;
    const a = Math.floor(at);
    const b = Math.min(a + 1, pcm.length / 2 - 1);
    out.writeInt16LE(Math.round(pcm.readInt16LE(a * 2) * (1 - (at - a)) + pcm.readInt16LE(b * 2) * (at - a)), i * 2);
  }
  return out;
}

export function wav(pcm: Buffer, rate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** A .wav file with 16-bit samples, as one channel at RATE. */
export function readWav(file: Buffer): Buffer {
  if (file.toString("latin1", 0, 4) !== "RIFF" || file.toString("latin1", 8, 12) !== "WAVE") throw new Error("not a .wav file");
  let format: { kind: number; channels: number; rate: number; bits: number } | undefined;
  for (let at = 12; at + 8 <= file.length; ) {
    const name = file.toString("latin1", at, at + 4);
    const size = Math.min(file.readUInt32LE(at + 4), file.length - at - 8);
    const start = at + 8;
    if (name === "fmt ") format = { kind: file.readUInt16LE(start), channels: file.readUInt16LE(start + 2), rate: file.readUInt32LE(start + 4), bits: file.readUInt16LE(start + 14) };
    if (name === "data") {
      if (!format || format.bits !== 16 || (format.kind !== 1 && format.kind !== 0xfffe)) throw new Error("not 16-bit PCM");
      const { channels, rate } = format;
      const count = Math.floor(size / 2 / channels);
      const mono = Buffer.alloc(count * 2);
      for (let i = 0; i < count; i++) {
        let sum = 0;
        for (let c = 0; c < channels; c++) sum += file.readInt16LE(start + (i * channels + c) * 2);
        mono.writeInt16LE(Math.round(sum / channels), i * 2);
      }
      return rate === RATE ? mono : resample(mono, rate, RATE);
    }
    at = start + size + (size % 2);
  }
  throw new Error("no sound in it");
}
