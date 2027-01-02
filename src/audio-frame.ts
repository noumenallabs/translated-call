// Shared audio frame measurement and binary WebSocket frame codec.
// Avoids decoding base64 twice and computing RMS four times on every 40 ms audio chunk.

export type AudioDirection = "shopper" | "stylist";

export type AudioStatsSample = {
  sampleCount: number;
  peak: number;
  /** 16-bit integer RMS (0..32768), matching STT and session thresholds. */
  rmsInt16: number;
  /** Normalized RMS (0..1), matching debug diagnostics. */
  rmsNorm: number;
};

/** Single-pass PCM16LE measurement returning both peak and RMS. */
export function measurePcm16(pcm: Buffer): AudioStatsSample {
  const sampleCount = Math.floor(pcm.length / 2);
  if (sampleCount === 0) return { sampleCount: 0, peak: 0, rmsInt16: 0, rmsNorm: 0 };
  let peakInt = 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const s = pcm.readInt16LE(i * 2);
    const abs = s < 0 ? -s : s;
    if (abs > peakInt) peakInt = abs;
    sumSq += s * s;
  }
  const rmsInt16 = Math.sqrt(sumSq / sampleCount);
  return {
    sampleCount,
    peak: peakInt / 32768,
    rmsInt16,
    rmsNorm: rmsInt16 / 32768,
  };
}

/**
 * Compact binary WebSocket audio frame (12-byte header + raw PCM16LE payload):
 *   bytes 0..1 : magic "TC" (0x54, 0x43)
 *   byte  2    : version (1)
 *   byte  3    : direction (0 = stylist, 1 = shopper)
 *   bytes 4..7 : seq (uint32 LE)
 *   bytes 8..11: sampleRate (uint32 LE)
 *   bytes 12.. : PCM16LE audio bytes (must be even length)
 */
export const BINARY_AUDIO_MAGIC_0 = 0x54; // 'T'
export const BINARY_AUDIO_MAGIC_1 = 0x43; // 'C'
export const BINARY_AUDIO_VERSION = 1;
export const BINARY_AUDIO_HEADER_BYTES = 12;
export const MAX_BINARY_PCM_BYTES = 160_000;

export type DecodedAudioFrame = {
  direction: AudioDirection;
  seq: number;
  sampleRate: number;
  pcm: Buffer;
  metrics: AudioStatsSample;
};

export function encodeAudioFrame(frame: {
  direction: AudioDirection;
  seq: number;
  sampleRate: number;
  pcm: Uint8Array;
}): Buffer {
  const out = Buffer.allocUnsafe(BINARY_AUDIO_HEADER_BYTES + frame.pcm.byteLength);
  out[0] = BINARY_AUDIO_MAGIC_0;
  out[1] = BINARY_AUDIO_MAGIC_1;
  out[2] = BINARY_AUDIO_VERSION;
  out[3] = frame.direction === "shopper" ? 1 : 0;
  out.writeUInt32LE(frame.seq >>> 0, 4);
  out.writeUInt32LE(frame.sampleRate >>> 0, 8);
  out.set(frame.pcm, BINARY_AUDIO_HEADER_BYTES);
  return out;
}

export function decodeAudioFrame(raw: Buffer | Uint8Array): DecodedAudioFrame | null {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (buf.length < BINARY_AUDIO_HEADER_BYTES) return null;
  if (buf[0] !== BINARY_AUDIO_MAGIC_0 || buf[1] !== BINARY_AUDIO_MAGIC_1 || buf[2] !== BINARY_AUDIO_VERSION) {
    return null;
  }
  const dirByte = buf[3];
  if (dirByte !== 0 && dirByte !== 1) return null;
  const seq = buf.readUInt32LE(4);
  const sampleRate = buf.readUInt32LE(8);
  if (sampleRate <= 0 || sampleRate > 48000) return null;
  const pcmLen = buf.length - BINARY_AUDIO_HEADER_BYTES;
  if (pcmLen === 0 || pcmLen > MAX_BINARY_PCM_BYTES || pcmLen % 2 !== 0) return null;
  const pcm = buf.subarray(BINARY_AUDIO_HEADER_BYTES);
  return {
    direction: dirByte === 1 ? "shopper" : "stylist",
    seq,
    sampleRate,
    pcm,
    metrics: measurePcm16(pcm),
  };
}
