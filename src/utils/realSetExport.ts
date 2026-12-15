/**
 * Real Export .SET (Direct Disk / USB Folder Export via File System Access API)
 * Writes an unpacked Korg Pa .SET / .KST directory directly to disk or USB drive
 * in 4MB streaming chunks with zero ZIP overhead and zero RAM spikes.
 */

import { ZipInputEntry } from './zipBuilder';

export interface RealSetExportProgress {
  percent: number;
  writtenBytes: number;
  totalBytes: number;
  currentFile: string;
  filesWritten: number;
  totalFiles: number;
}

export interface RealSetExportResult {
  status: 'ok' | 'aborted' | 'blocked_iframe' | 'unsupported';
  folderName: string;
  writtenBytes: number;
  filesWritten: number;
  message?: string;
}

const STREAM_CHUNK = 4 * 1024 * 1024;

export function isDirectoryPickerSupported(): boolean {
  return typeof window !== 'undefined' && typeof (window as any).showDirectoryPicker === 'function';
}

export async function exportRealSetToDisk(
  entries: ZipInputEntry[],
  rawSetName: string,
  onProgress?: (prog: RealSetExportProgress) => void
): Promise<RealSetExportResult> {
  if (!isDirectoryPickerSupported()) {
    return {
      status: 'unsupported',
      folderName: rawSetName,
      writtenBytes: 0,
      filesWritten: 0,
      message: 'Прелистувачот не поддржува директен запис на папка (користете Chrome / Edge / Desktop EXE).',
    };
  }

  let baseDirHandle: any;
  try {
    baseDirHandle = await (window as any).showDirectoryPicker({ mode: 'readwrite' });
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      return { status: 'aborted', folderName: rawSetName, writtenBytes: 0, filesWritten: 0 };
    }
    if (err?.name === 'SecurityError' || /cross origin|sub frame|iframe/i.test(err?.message || '')) {
      return {
        status: 'blocked_iframe',
        folderName: rawSetName,
        writtenBytes: 0,
        filesWritten: 0,
        message: 'Директниот запис на папка е блокиран во iframe преглед. Отворете ја апликацијата во нов таб или користете го .ZIP извозот.',
      };
    }
    throw err;
  }

  const cleanBaseName = (rawSetName || 'Converted_Korg_Set').replace(/[\\/:*?"<>|]/g, '_').trim() || 'Converted_Korg_Set';
  const setFolderName = /\.(SET|KST)$/i.test(cleanBaseName) ? cleanBaseName : `${cleanBaseName}.SET`;
  const rootHandle = await baseDirHandle.getDirectoryHandle(setFolderName, { create: true });

  const fileEntries = entries.filter(e => !e.isDirectory && e.data !== undefined);
  const dirEntries = entries.filter(e => e.isDirectory);

  const dirCache = new Map<string, any>();
  dirCache.set('', rootHandle);

  const ensureDirectory = async (relDirPath: string): Promise<any> => {
    const clean = relDirPath.replace(/^\/+|\/+$/g, '');
    if (!clean) return rootHandle;
    if (dirCache.has(clean)) return dirCache.get(clean);

    const parts = clean.split('/').filter(Boolean);
    let current = rootHandle;
    let accum = '';
    for (const part of parts) {
      accum = accum ? `${accum}/${part}` : part;
      if (dirCache.has(accum)) {
        current = dirCache.get(accum);
      } else {
        current = await current.getDirectoryHandle(part, { create: true });
        dirCache.set(accum, current);
      }
    }
    return current;
  };

  for (const dir of dirEntries) {
    await ensureDirectory(dir.path);
  }

  const encoder = new TextEncoder();
  let totalBytes = 0;
  for (const e of fileEntries) {
    if (typeof e.data === 'string') totalBytes += encoder.encode(e.data).byteLength;
    else if (e.data instanceof Blob) totalBytes += e.data.size;
    else if (e.data) totalBytes += e.data.byteLength;
  }

  let writtenBytes = 0;
  let filesWritten = 0;
  let lastPct = -1;

  const report = (currentFile: string, force = false) => {
    if (!onProgress) return;
    const pct = totalBytes > 0
      ? Math.min(99, Math.round((writtenBytes / totalBytes) * 98) + 1)
      : 99;
    if (force || pct !== lastPct) {
      lastPct = pct;
      onProgress({
        percent: pct,
        writtenBytes,
        totalBytes,
        currentFile,
        filesWritten,
        totalFiles: fileEntries.length,
      });
    }
  };

  for (let i = 0; i < fileEntries.length; i++) {
    const entry = fileEntries[i];
    const cleanPath = entry.path.replace(/^\/+/, '').replace(/\\/g, '/');
    const parts = cleanPath.split('/').filter(Boolean);
    const fileName = parts.pop() || 'file.bin';
    const parentDir = await ensureDirectory(parts.join('/'));
    const fileHandle = await parentDir.getFileHandle(fileName, { create: true });
    const writable = await fileHandle.createWritable();

    try {
      const data = entry.data!;
      if (typeof data === 'string') {
        const buf = encoder.encode(data);
        await writable.write(buf);
        writtenBytes += buf.byteLength;
      } else if (data instanceof Blob) {
        let offset = 0;
        while (offset < data.size) {
          const end = Math.min(data.size, offset + STREAM_CHUNK);
          await writable.write(data.slice(offset, end));
          writtenBytes += end - offset;
          offset = end;
          report(cleanPath);
        }
      } else {
        await writable.write(data);
        writtenBytes += data.byteLength;
      }
      await writable.close();
      filesWritten++;
    } catch (err) {
      try { await writable.abort(); } catch { /* ignore */ }
      throw err;
    }

    if (i % 10 === 0 || i === fileEntries.length - 1) {
      report(cleanPath, i === fileEntries.length - 1);
      await new Promise(r => setTimeout(r, 0));
    }
  }

  return {
    status: 'ok',
    folderName: setFolderName,
    writtenBytes,
    filesWritten,
  };
}
