/**
 * Korg PCM / KSF / KMP Sample Info & WAV Exporter
 * Reads real PCM/KSF/KMP buffers and wraps raw PCM audio in a standard RIFF WAVE header for browser download.
 */

export interface SampleMetadata {
  sampleRate: number;
  channels: number;
  bitDepth: number;
  durationSec: number;
  dataOffset: number;
}

export function inspectPcmSample(buffer: ArrayBuffer, actualFileSize?: number): SampleMetadata {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  let sampleRate = 44100;
  let channels = 1;
  let bitDepth = 16;
  let dataOffset = 0;

  // Check if KORG KSF chunk structure ("SMP1" / "DATA") exists
  const headerStr = buffer.byteLength >= 4
    ? String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])
    : '';

  if (headerStr === 'RIFF' && buffer.byteLength >= 44) {
    channels = view.getUint16(22, true) || 1;
    sampleRate = view.getUint32(24, true) || 44100;
    bitDepth = view.getUint16(34, true) || 16;
    dataOffset = 44;
  } else {
    // Scan for KSF "SMP1" / "SMD1" / "DATA" chunks
    const scanLen = Math.min(bytes.length - 20, 1024);
    for (let i = 0; i < scanLen; i++) {
      const tag = String.fromCharCode(bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]);
      if (tag === 'SMP1' && i + 32 < bytes.length) {
        for (const srOff of [24, 28, 32]) {
          if (i + srOff + 4 <= bytes.length) {
            const srBE = view.getUint32(i + srOff, false);
            const srLE = view.getUint32(i + srOff, true);
            if (srBE >= 8000 && srBE <= 96000) { sampleRate = srBE; break; }
            if (srLE >= 8000 && srLE <= 96000) { sampleRate = srLE; break; }
          }
        }
      }
      if (tag === 'SMD1' && i + 20 < bytes.length) {
        const srBE = view.getUint32(i + 8, false);
        const srLE = view.getUint32(i + 8, true);
        if (srBE >= 8000 && srBE <= 96000) sampleRate = srBE;
        else if (srLE >= 8000 && srLE <= 96000) sampleRate = srLE;
        channels = bytes[i + 14] === 2 ? 2 : 1;
        dataOffset = i + 20;
        break;
      }
      if (tag === 'DATA' && i + 12 < bytes.length) {
        dataOffset = i + 8;
        break;
      }
    }
  }

  const totalLen = actualFileSize ?? buffer.byteLength;
  const pcmBytes = Math.max(0, totalLen - dataOffset);
  const bytesPerSec = sampleRate * channels * (bitDepth / 8);
  const durationSec = bytesPerSec > 0 ? pcmBytes / bytesPerSec : 0;

  return { sampleRate, channels, bitDepth, durationSec, dataOffset };
}

export function exportBufferAsWav(buffer: ArrayBuffer, fileName: string) {
  const meta = inspectPcmSample(buffer);
  const bytes = new Uint8Array(buffer);

  // If already a RIFF WAV file, download directly
  if (bytes.length >= 4 && String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) === 'RIFF') {
    const blob = new Blob([buffer], { type: 'audio/wav' });
    triggerDownload(blob, fileName.replace(/\.[^/.]+$/, '') + '.wav');
    return;
  }

  const pcmPayload = bytes.slice(meta.dataOffset);
  const wavHeader = new ArrayBuffer(44);
  const view = new DataView(wavHeader);

  const writeStr = (off: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };

  const blockAlign = meta.channels * (meta.bitDepth / 8);
  const byteRate = meta.sampleRate * blockAlign;

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + pcmPayload.byteLength, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, meta.channels, true);
  view.setUint32(24, meta.sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, meta.bitDepth, true);
  writeStr(36, 'data');
  view.setUint32(40, pcmPayload.byteLength, true);

  const blob = new Blob([wavHeader, pcmPayload], { type: 'audio/wav' });
  triggerDownload(blob, fileName.replace(/\.[^/.]+$/, '') + '.wav');
}

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
