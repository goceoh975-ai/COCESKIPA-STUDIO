/**
 * Zero-Copy Streaming ZIP (STORE) Builder
 * Builds standard .ZIP archives directly from File/Blob handles and ArrayBuffers:
 * 1. `writeStreamingZipToStream`: streams directly to disk via FileSystemWritableFileStream (zero Blob RAM overhead)
 * 2. `buildStreamingZipBlob`: assembles BlobPart[] directly from File/Blob handles without monolithic Uint8Array allocation
 * Supports 600MB - 2GB+ Korg Pa .SET archives smoothly in browser & Electron.
 */

export interface ZipInputEntry {
  path: string;
  data?: Blob | ArrayBuffer | Uint8Array | string;
  isDirectory?: boolean;
  modDate?: Date;
}

export interface ZipBuildProgress {
  percent: number;
  processedBytes: number;
  totalBytes: number;
  currentFile: string;
}

export interface WritableStreamTarget {
  write: (data: Blob | Uint8Array | ArrayBuffer) => Promise<void>;
  close: () => Promise<void>;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function updateCrc32(crc: number, bytes: Uint8Array): number {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function getDosTimeDate(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime: dosTime & 0xffff, dosDate: dosDate & 0xffff };
}

const textEncoder = new TextEncoder();
const CHUNK_SIZE = 2 * 1024 * 1024; // 2MB slices keep peak heap tiny

async function computeBlobCrc32(
  blob: Blob,
  onSlice?: (bytesRead: number) => void
): Promise<number> {
  let crc = 0;
  let offset = 0;
  while (offset < blob.size) {
    const end = Math.min(blob.size, offset + CHUNK_SIZE);
    const sliceBuf = await blob.slice(offset, end).arrayBuffer();
    crc = updateCrc32(crc, new Uint8Array(sliceBuf));
    const readCount = end - offset;
    offset = end;
    onSlice?.(readCount);
  }
  return crc >>> 0;
}

interface CentralRecordMeta {
  nameBytes: Uint8Array;
  crc32: number;
  size: number;
  offset: number;
  dosTime: number;
  dosDate: number;
  isDirectory: boolean;
}

function writeUint64LE(view: DataView, byteOffset: number, value: number): void {
  const low = value >>> 0;
  const high = Math.floor(value / 4294967296) >>> 0;
  view.setUint32(byteOffset, low, true);
  view.setUint32(byteOffset + 4, high, true);
}

function buildLocalHeader(
  nameBytes: Uint8Array,
  crc32: number,
  size: number,
  currentOffset: number,
  dosTime: number,
  dosDate: number
): ArrayBuffer {
  const useZip64Entry = size >= 0xffffffff || currentOffset >= 0xffffffff;
  const zip64ExtraLen = useZip64Entry ? 28 : 0;
  const localHeader = new ArrayBuffer(30 + nameBytes.length + zip64ExtraLen);
  const lhView = new DataView(localHeader);
  const lhBytes = new Uint8Array(localHeader);

  lhView.setUint32(0, 0x04034b50, true);
  lhView.setUint16(4, useZip64Entry ? 45 : 20, true);
  lhView.setUint16(6, 0x0800, true);
  lhView.setUint16(8, 0, true);
  lhView.setUint16(10, dosTime, true);
  lhView.setUint16(12, dosDate, true);
  lhView.setUint32(14, crc32 >>> 0, true);
  lhView.setUint32(18, size >= 0xffffffff ? 0xffffffff : size, true);
  lhView.setUint32(22, size >= 0xffffffff ? 0xffffffff : size, true);
  lhView.setUint16(26, nameBytes.length, true);
  lhView.setUint16(28, zip64ExtraLen, true);
  lhBytes.set(nameBytes, 30);

  if (useZip64Entry) {
    const exOff = 30 + nameBytes.length;
    lhView.setUint16(exOff, 0x0001, true);
    lhView.setUint16(exOff + 2, 24, true);
    writeUint64LE(lhView, exOff + 4, size);
    writeUint64LE(lhView, exOff + 12, size);
    writeUint64LE(lhView, exOff + 20, currentOffset);
  }
  return localHeader;
}

function buildCentralDirAndEocd(
  centralRecords: CentralRecordMeta[],
  centralDirOffset: number
): ArrayBuffer[] {
  const out: ArrayBuffer[] = [];
  let centralDirSize = 0;

  for (const rec of centralRecords) {
    const useZip64Entry = rec.size >= 0xffffffff || rec.offset >= 0xffffffff;
    const zip64ExtraLen = useZip64Entry ? 28 : 0;
    const cdHeader = new ArrayBuffer(46 + rec.nameBytes.length + zip64ExtraLen);
    const cdView = new DataView(cdHeader);
    const cdBytes = new Uint8Array(cdHeader);

    cdView.setUint32(0, 0x02014b50, true);
    cdView.setUint16(4, useZip64Entry ? 45 : 20, true);
    cdView.setUint16(6, useZip64Entry ? 45 : 20, true);
    cdView.setUint16(8, 0x0800, true);
    cdView.setUint16(10, 0, true);
    cdView.setUint16(12, rec.dosTime, true);
    cdView.setUint16(14, rec.dosDate, true);
    cdView.setUint32(16, rec.crc32 >>> 0, true);
    cdView.setUint32(20, rec.size >= 0xffffffff ? 0xffffffff : rec.size, true);
    cdView.setUint32(24, rec.size >= 0xffffffff ? 0xffffffff : rec.size, true);
    cdView.setUint16(28, rec.nameBytes.length, true);
    cdView.setUint16(30, zip64ExtraLen, true);
    cdView.setUint16(32, 0, true);
    cdView.setUint16(34, 0, true);
    cdView.setUint16(36, 0, true);
    cdView.setUint32(38, rec.isDirectory ? 0x10 : 0x20, true);
    cdView.setUint32(42, rec.offset >= 0xffffffff ? 0xffffffff : rec.offset, true);
    cdBytes.set(rec.nameBytes, 46);

    if (useZip64Entry) {
      const exOff = 46 + rec.nameBytes.length;
      cdView.setUint16(exOff, 0x0001, true);
      cdView.setUint16(exOff + 2, 24, true);
      writeUint64LE(cdView, exOff + 4, rec.size);
      writeUint64LE(cdView, exOff + 12, rec.size);
      writeUint64LE(cdView, exOff + 20, rec.offset);
    }

    out.push(cdHeader);
    centralDirSize += cdHeader.byteLength;
  }

  const totalEntries = centralRecords.length;
  const needsZip64Eocd =
    totalEntries >= 0xffff ||
    centralDirSize >= 0xffffffff ||
    centralDirOffset >= 0xffffffff;

  if (needsZip64Eocd) {
    const zip64EocdOffset = centralDirOffset + centralDirSize;
    const z64Eocd = new ArrayBuffer(56);
    const z64View = new DataView(z64Eocd);
    z64View.setUint32(0, 0x06064b50, true);
    writeUint64LE(z64View, 4, 44);
    z64View.setUint16(12, 45, true);
    z64View.setUint16(14, 45, true);
    z64View.setUint32(16, 0, true);
    z64View.setUint32(20, 0, true);
    writeUint64LE(z64View, 24, totalEntries);
    writeUint64LE(z64View, 32, totalEntries);
    writeUint64LE(z64View, 40, centralDirSize);
    writeUint64LE(z64View, 48, centralDirOffset);
    out.push(z64Eocd);

    const z64Loc = new ArrayBuffer(20);
    const locView = new DataView(z64Loc);
    locView.setUint32(0, 0x07064b50, true);
    locView.setUint32(4, 0, true);
    writeUint64LE(locView, 8, zip64EocdOffset);
    locView.setUint32(16, 1, true);
    out.push(z64Loc);
  }

  const eocd = new ArrayBuffer(22);
  const eocdView = new DataView(eocd);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(4, 0, true);
  eocdView.setUint16(6, 0, true);
  eocdView.setUint16(8, totalEntries >= 0xffff ? 0xffff : totalEntries, true);
  eocdView.setUint16(10, totalEntries >= 0xffff ? 0xffff : totalEntries, true);
  eocdView.setUint32(12, centralDirSize >= 0xffffffff ? 0xffffffff : centralDirSize, true);
  eocdView.setUint32(16, centralDirOffset >= 0xffffffff ? 0xffffffff : centralDirOffset, true);
  eocdView.setUint16(20, 0, true);
  out.push(eocd);

  return out;
}

function measureTotalPayload(entries: ZipInputEntry[]): number {
  let totalPayloadBytes = 0;
  for (const entry of entries) {
    if (entry.isDirectory || entry.data === undefined) continue;
    if (typeof entry.data === 'string') {
      totalPayloadBytes += textEncoder.encode(entry.data).byteLength;
    } else if (entry.data instanceof Blob) {
      totalPayloadBytes += entry.data.size;
    } else {
      totalPayloadBytes += entry.data.byteLength;
    }
  }
  return totalPayloadBytes;
}

export async function buildStreamingZipBlob(
  entries: ZipInputEntry[],
  onProgress?: (progress: ZipBuildProgress) => void
): Promise<{ blob: Blob; payloadBytes: number; entryCount: number }> {
  const totalPayloadBytes = measureTotalPayload(entries);
  const blobParts: BlobPart[] = [];
  const centralRecords: CentralRecordMeta[] = [];
  let currentOffset = 0;
  let processedBytes = 0;
  let lastReportedPct = -1;

  const report = (currentFile: string, force = false) => {
    if (!onProgress) return;
    const pct = totalPayloadBytes > 0
      ? Math.min(99, Math.round((processedBytes / totalPayloadBytes) * 98) + 1)
      : 99;
    if (force || pct !== lastReportedPct) {
      lastReportedPct = pct;
      onProgress({
        percent: pct,
        processedBytes,
        totalBytes: totalPayloadBytes,
        currentFile,
      });
    }
  };

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const cleanPath = entry.path.replace(/^\/+/, '').replace(/\\/g, '/');
    const isDir = Boolean(entry.isDirectory) || cleanPath.endsWith('/');
    const finalPath = isDir ? (cleanPath.endsWith('/') ? cleanPath : `${cleanPath}/`) : cleanPath;
    const nameBytes = textEncoder.encode(finalPath);
    const { dosTime, dosDate } = getDosTimeDate(entry.modDate || new Date());

    let crc32 = 0;
    let size = 0;
    let payloadPart: BlobPart | null = null;

    if (!isDir && entry.data !== undefined) {
      if (typeof entry.data === 'string') {
        const encoded = textEncoder.encode(entry.data);
        size = encoded.byteLength;
        crc32 = updateCrc32(0, encoded);
        payloadPart = encoded;
        processedBytes += size;
      } else if (entry.data instanceof Blob) {
        size = entry.data.size;
        crc32 = await computeBlobCrc32(entry.data, readBytes => {
          processedBytes += readBytes;
          report(finalPath);
        });
        payloadPart = entry.data;
      } else if (entry.data instanceof Uint8Array) {
        size = entry.data.byteLength;
        crc32 = updateCrc32(0, entry.data);
        payloadPart = new Uint8Array(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength) as unknown as BlobPart;
        processedBytes += size;
      } else {
        const u8 = new Uint8Array(entry.data);
        size = u8.byteLength;
        crc32 = updateCrc32(0, u8);
        payloadPart = entry.data;
        processedBytes += size;
      }
    }

    const localHeader = buildLocalHeader(nameBytes, crc32, size, currentOffset, dosTime, dosDate);
    centralRecords.push({
      nameBytes,
      crc32,
      size,
      offset: currentOffset,
      dosTime,
      dosDate,
      isDirectory: isDir,
    });

    blobParts.push(localHeader);
    currentOffset += localHeader.byteLength;
    if (payloadPart !== null && size > 0) {
      blobParts.push(payloadPart);
      currentOffset += size;
    }

    if (i % 15 === 0 || i === entries.length - 1) {
      report(finalPath, i === entries.length - 1);
      await new Promise(r => setTimeout(r, 0));
    }
  }

  const trailerParts = buildCentralDirAndEocd(centralRecords, currentOffset);
  blobParts.push(...trailerParts);

  const blob = new Blob(blobParts, { type: 'application/zip' });
  return { blob, payloadBytes: totalPayloadBytes, entryCount: centralRecords.length };
}

// Stream ZIP directly to a disk file handle (FileSystemWritableFileStream) without allocating any Blob in memory
export async function writeStreamingZipToStream(
  entries: ZipInputEntry[],
  writable: WritableStreamTarget,
  onProgress?: (progress: ZipBuildProgress) => void
): Promise<{ totalBytesWritten: number; payloadBytes: number; entryCount: number }> {
  const totalPayloadBytes = measureTotalPayload(entries);
  const centralRecords: CentralRecordMeta[] = [];
  let currentOffset = 0;
  let processedBytes = 0;
  let lastReportedPct = -1;

  const report = (currentFile: string, force = false) => {
    if (!onProgress) return;
    const pct = totalPayloadBytes > 0
      ? Math.min(99, Math.round((processedBytes / totalPayloadBytes) * 98) + 1)
      : 99;
    if (force || pct !== lastReportedPct) {
      lastReportedPct = pct;
      onProgress({
        percent: pct,
        processedBytes,
        totalBytes: totalPayloadBytes,
        currentFile,
      });
    }
  };

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const cleanPath = entry.path.replace(/^\/+/, '').replace(/\\/g, '/');
    const isDir = Boolean(entry.isDirectory) || cleanPath.endsWith('/');
    const finalPath = isDir ? (cleanPath.endsWith('/') ? cleanPath : `${cleanPath}/`) : cleanPath;
    const nameBytes = textEncoder.encode(finalPath);
    const { dosTime, dosDate } = getDosTimeDate(entry.modDate || new Date());

    let crc32 = 0;
    let size = 0;
    let memData: Uint8Array | ArrayBuffer | null = null;
    let blobData: Blob | null = null;

    if (!isDir && entry.data !== undefined) {
      if (typeof entry.data === 'string') {
        const encoded = textEncoder.encode(entry.data);
        size = encoded.byteLength;
        crc32 = updateCrc32(0, encoded);
        memData = encoded;
      } else if (entry.data instanceof Blob) {
        size = entry.data.size;
        crc32 = await computeBlobCrc32(entry.data, readBytes => {
          processedBytes += Math.round(readBytes * 0.4);
          report(finalPath);
        });
        blobData = entry.data;
      } else if (entry.data instanceof Uint8Array) {
        size = entry.data.byteLength;
        crc32 = updateCrc32(0, entry.data);
        memData = entry.data;
      } else {
        const u8 = new Uint8Array(entry.data);
        size = u8.byteLength;
        crc32 = updateCrc32(0, u8);
        memData = entry.data;
      }
    }

    const localHeader = buildLocalHeader(nameBytes, crc32, size, currentOffset, dosTime, dosDate);
    await writable.write(localHeader);
    centralRecords.push({
      nameBytes,
      crc32,
      size,
      offset: currentOffset,
      dosTime,
      dosDate,
      isDirectory: isDir,
    });
    currentOffset += localHeader.byteLength;

    if (blobData && size > 0) {
      let off = 0;
      while (off < blobData.size) {
        const end = Math.min(blobData.size, off + CHUNK_SIZE);
        const chunk = blobData.slice(off, end);
        await writable.write(chunk);
        processedBytes += Math.round((end - off) * 0.6);
        off = end;
        report(finalPath);
      }
      currentOffset += size;
    } else if (memData && size > 0) {
      await writable.write(memData);
      processedBytes += size;
      currentOffset += size;
    }

    if (i % 15 === 0 || i === entries.length - 1) {
      report(finalPath, i === entries.length - 1);
      await new Promise(r => setTimeout(r, 0));
    }
  }

  const trailerParts = buildCentralDirAndEocd(centralRecords, currentOffset);
  for (const part of trailerParts) {
    await writable.write(part);
    currentOffset += part.byteLength;
  }
  await writable.close();

  return { totalBytesWritten: currentOffset, payloadBytes: totalPayloadBytes, entryCount: centralRecords.length };
}
