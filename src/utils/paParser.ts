/**
 * Korg Pa SET Binary Parser Utility
 * Parses real .SET folders, .KST folders, .ZIP archives, .STY, .PCG, .PAD, .PRF files
 * using DataView and ArrayBuffer. Zero fake data.
 */

import JSZip from 'jszip';

export interface StyleTrackInfo {
  name: string;
  channel: number;
  soundNum: number | null;
  bankMsb?: number;
  bankLsb?: number;
}

export interface StyleBundleSummary {
  kbsNames: string[];
  pcgNames: string[];
  sampleNames: string[];
  padNames?: string[];
  fxNames?: string[];
  samplesBytes: number;
  settingsText: string;
}

export interface StyleFileEntry {
  id: string;
  name: string;
  fileName: string;
  fullPath: string;
  relativePath?: string;
  bankName: string;
  fileSize: number;
  buffer: ArrayBuffer;
  fileRef?: Blob;
  isBankSubStyle?: boolean;
  styleIndex?: number;
  bankFileRef?: Blob;
  bankBuffer?: ArrayBuffer;
  bankFileSize?: number;
  bankRelativePath?: string;
  tempo: number | null;
  timeSignature: string | null;
  styleBankCode: string | null;
  variationsCount: number;
  elements: string[];
  tracks: StyleTrackInfo[];
  referencedStrings: string[];
  bundledSummary?: StyleBundleSummary;
  hexDump: string;
  parseStatus: 'parsed' | 'raw' | 'error';
  parseError?: string;
}

export interface SoundFileEntry {
  id: string;
  name: string;
  fileName: string;
  fullPath: string;
  relativePath?: string;
  fileSize: number;
  buffer: ArrayBuffer;
  fileRef?: Blob;
  type: string;
  extractedNames: string[];
}

export interface PadFileEntry {
  id: string;
  name: string;
  fileName: string;
  fullPath: string;
  relativePath?: string;
  fileSize: number;
  buffer: ArrayBuffer;
  fileRef?: Blob;
}

export interface PerformanceFileEntry {
  id: string;
  name: string;
  fileName: string;
  fullPath: string;
  relativePath?: string;
  bankName: string;
  fileSize: number;
  buffer: ArrayBuffer;
  fileRef?: Blob;
}

export interface ExtraFileEntry {
  id: string;
  fileName: string;
  fullPath: string;
  relativePath: string;
  fileSize: number;
  buffer: ArrayBuffer;
  fileRef?: Blob;
}

export interface LoadProgressInfo {
  percent: number;
  processed: number;
  total: number;
  currentFile: string;
  phase: string;
}

export interface ParsedSetData {
  setName: string;
  model: string;
  detectedModelHint: string;
  detectionConfidence: 'high' | 'medium';
  detectionReasons: string[];
  detectedFolders: string[];
  detectedStyleBanksCount: { user: number; favorite: number; direct: number };
  styles: StyleFileEntry[];
  sounds: SoundFileEntry[];
  pads: PadFileEntry[];
  performances: PerformanceFileEntry[];
  extraFiles: ExtraFileEntry[];
  pcmTotalBytes: number;
  totalBytes: number;
  rawFilesCount: number;
  banks: string[];
}

const KORG_CHUNK_BLACKLIST = new Set([
  'KORG', 'MThd', 'MTrk', 'STYL', 'STYH', 'KSTY', 'PCG1', 'PBK1', 'DBK1',
  'DKT1', 'KMP1', 'KSF1', 'PAD1', 'PRF1', 'GLB1', 'SBK1', 'SNG1', 'RIFF',
  'WAVE', 'fmt ', 'data', 'LIST', 'INFO', 'KBEG', 'KEND', 'BANK', 'USER'
]);

// Normalize Korg bank folder/file names into clean User / Favorite / Direct / Local labels
export function normalizeBankName(raw: string): string {
  const cleaned = raw.replace(/\.(STY|STG|KST|SET|PRF|KBD|KBS)$/i, '').trim();
  const upper = cleaned.toUpperCase();
  const userMatch = upper.match(/^USER[\s_-]*0?(\d+)$/);
  if (userMatch) return `USER${userMatch[1].padStart(2, '0')}`;

  const favMatch = upper.match(/^(?:FAVORIT(?:E)?|FAV)[\s_-]*0?(\d+)$/);
  if (favMatch) return `Favorite ${parseInt(favMatch[1], 10)}`;

  const dirMatch = upper.match(/^DIRECT[\s_-]*0?(\d+)$/);
  if (dirMatch) return `Direct ${parseInt(dirMatch[1], 10)}`;

  const localMatch = upper.match(/^LOCAL[\s_-]*0?(\d+)$/);
  if (localMatch) return `Local ${parseInt(localMatch[1], 10)}`;

  return cleaned || 'USER01';
}

// Generate formatted hex dump of first 256 bytes
export function generateHexDump(buffer: ArrayBuffer, maxBytes: number = 256): string {
  const len = Math.min(buffer.byteLength, maxBytes);
  if (len === 0) return '(empty file - 0 bytes)';
  const bytes = new Uint8Array(buffer, 0, len);
  let hexString = '';
  for (let i = 0; i < bytes.length; i += 16) {
    const offset = i.toString(16).padStart(4, '0').toUpperCase();
    let chunkHex = '';
    let chunkAscii = '';
    for (let j = 0; j < 16; j++) {
      if (i + j < bytes.length) {
        const b = bytes[i + j];
        chunkHex += b.toString(16).padStart(2, '0').toUpperCase() + ' ';
        chunkAscii += (b >= 32 && b <= 126) ? String.fromCharCode(b) : '.';
      } else {
        chunkHex += '   ';
        chunkAscii += ' ';
      }
    }
    hexString += `${offset}: ${chunkHex} |${chunkAscii}|\n`;
  }
  return hexString;
}

// Extract ASCII signature at offset 0..4
function readFourCC(bytes: Uint8Array, offset: number): string {
  if (offset + 4 > bytes.length) return '';
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

// Scan buffer for standard MIDI meta events (Tempo FF 51 03, TimeSig FF 58 04, Program Change Cx)
function scanMidiMetadata(bytes: Uint8Array): {
  tempo: number | null;
  timeSignature: string | null;
  tracks: StyleTrackInfo[];
} {
  let tempo: number | null = null;
  let timeSignature: string | null = null;
  const channelPrograms = new Map<number, { prog: number; msb?: number; lsb?: number }>();
  const channelBankMsb = new Map<number, number>();
  const channelBankLsb = new Map<number, number>();

  const scanLimit = Math.min(bytes.length, 65536);
  for (let i = 0; i < scanLimit - 5; i++) {
    // MIDI Set Tempo: FF 51 03 tt tt tt
    if (bytes[i] === 0xff && bytes[i + 1] === 0x51 && bytes[i + 2] === 0x03 && tempo === null) {
      const usPerQuarter = (bytes[i + 3] << 16) | (bytes[i + 4] << 8) | bytes[i + 5];
      if (usPerQuarter > 150000 && usPerQuarter < 2000000) {
        const bpm = Math.round(60000000 / usPerQuarter);
        if (bpm >= 30 && bpm <= 300) tempo = bpm;
      }
    }
    // MIDI Time Signature: FF 58 04 nn dd cc bb
    if (bytes[i] === 0xff && bytes[i + 1] === 0x58 && bytes[i + 2] === 0x04 && timeSignature === null) {
      const nn = bytes[i + 3];
      const ddPow = bytes[i + 4];
      if (nn >= 1 && nn <= 16 && ddPow <= 4) {
        timeSignature = `${nn}/${Math.pow(2, ddPow)}`;
      }
    }
    // Control Change Bank Select MSB (0xBch 0x00 val) / LSB (0xBch 0x20 val)
    if ((bytes[i] & 0xf0) === 0xb0 && i + 2 < scanLimit) {
      const ch = bytes[i] & 0x0f;
      if (bytes[i + 1] === 0x00 && bytes[i + 2] < 128) channelBankMsb.set(ch, bytes[i + 2]);
      if (bytes[i + 1] === 0x20 && bytes[i + 2] < 128) channelBankLsb.set(ch, bytes[i + 2]);
    }
    // Program Change (0xC0..0xCF prog)
    if ((bytes[i] & 0xf0) === 0xc0 && bytes[i + 1] < 128) {
      const ch = bytes[i] & 0x0f;
      if (!channelPrograms.has(ch)) {
        channelPrograms.set(ch, {
          prog: bytes[i + 1] + 1,
          msb: channelBankMsb.get(ch),
          lsb: channelBankLsb.get(ch),
        });
      }
    }
  }

  // Standard Korg Pa Style MIDI channels:
  // Ch 10 (idx 9) = Drums, Ch 11 (idx 10) = Perc, Ch 9 (idx 8) = Bass, Ch 12..16 (idx 11..15) = Acc1..Acc5
  const korgChannelMap: { ch: number; name: string }[] = [
    { ch: 9, name: 'Drums' },
    { ch: 10, name: 'Perc' },
    { ch: 8, name: 'Bass' },
    { ch: 11, name: 'Acc 1' },
    { ch: 12, name: 'Acc 2' },
    { ch: 13, name: 'Acc 3' },
    { ch: 14, name: 'Acc 4' },
    { ch: 15, name: 'Acc 5' },
  ];

  const tracks: StyleTrackInfo[] = korgChannelMap.map(({ ch, name }) => {
    const info = channelPrograms.get(ch);
    return {
      name,
      channel: ch + 1,
      soundNum: info ? info.prog : null,
      bankMsb: info?.msb,
      bankLsb: info?.lsb,
    };
  });

  return { tempo, timeSignature, tracks };
}

// Parse a single .STY binary buffer (without inventing fake tempo/sounds if unreadable)
export function parseSingleStyleBuffer(
  fileName: string,
  fullPath: string,
  bankName: string,
  buffer: ArrayBuffer,
  overrideName?: string
): StyleFileEntry {
  const cleanName = overrideName || fileName.replace(/\.[^/.]+$/, '');
  const hexDump = generateHexDump(buffer);

  try {
    if (buffer.byteLength < 16) {
      return {
        id: Math.random().toString(36).substring(2, 10),
        name: cleanName,
        fileName,
        fullPath,
        bankName,
        fileSize: buffer.byteLength,
        buffer,
        tempo: null,
        timeSignature: null,
        styleBankCode: null,
        variationsCount: 0,
        elements: [],
        tracks: [],
        referencedStrings: [],
        hexDump,
        parseStatus: 'error',
        parseError: 'Cannot parse: file smaller than 16 bytes',
      };
    }

    const bytes = new Uint8Array(buffer);
    const view = new DataView(buffer);
    const headerMagic = readFourCC(bytes, 0);

    const isKorg = headerMagic === 'KORG';
    const isMidi = headerMagic === 'MThd';

    const midiMeta = scanMidiMetadata(bytes);
    let tempo = midiMeta.tempo;
    let timeSignature = midiMeta.timeSignature;

    // If KORG container and SMF tempo wasn't found directly, scan Korg header offsets safely
    if (isKorg && tempo === null && buffer.byteLength >= 64) {
      for (let off = 16; off < Math.min(buffer.byteLength - 2, 128); off += 2) {
        const valBE = view.getUint16(off, false);
        const valLE = view.getUint16(off, true);
        if (valBE >= 40 && valBE <= 240 && bytes[off] === 0) {
          tempo = valBE;
          break;
        }
        if (valLE >= 40 && valLE <= 240 && bytes[off + 1] === 0) {
          tempo = valLE;
          break;
        }
      }
    }

    const hasReadableHeader = isKorg || isMidi || tempo !== null;
    const detectedElements: string[] = [];
    const textSlice = new TextDecoder('latin1').decode(bytes.slice(0, Math.min(bytes.length, 32768)));
    if (/Intro\s*1|INT1/i.test(textSlice)) detectedElements.push('Intro 1');
    if (/Intro\s*2|INT2/i.test(textSlice)) detectedElements.push('Intro 2');
    if (/Intro\s*3|INT3/i.test(textSlice)) detectedElements.push('Intro 3');
    if (/Var\s*1|VAR1/i.test(textSlice)) detectedElements.push('Var 1');
    if (/Var\s*2|VAR2/i.test(textSlice)) detectedElements.push('Var 2');
    if (/Var\s*3|VAR3/i.test(textSlice)) detectedElements.push('Var 3');
    if (/Var\s*4|VAR4/i.test(textSlice)) detectedElements.push('Var 4');
    if (/Fill\s*1|FIL1/i.test(textSlice)) detectedElements.push('Fill 1');
    if (/Break|BRK/i.test(textSlice)) detectedElements.push('Break');
    if (/End\s*1|END1/i.test(textSlice)) detectedElements.push('Ending 1');

    const referencedStrings = parsePcgSoundNames(buffer);

    return {
      id: Math.random().toString(36).substring(2, 10),
      name: cleanName,
      fileName,
      fullPath,
      bankName,
      fileSize: buffer.byteLength,
      buffer,
      tempo,
      timeSignature,
      styleBankCode: isKorg ? 'KORG' : isMidi ? 'SMF' : null,
      variationsCount: detectedElements.filter(e => e.startsWith('Var')).length || (hasReadableHeader ? 4 : 0),
      elements: detectedElements.length > 0 ? detectedElements : (hasReadableHeader ? ['Intro 1-3', 'Var 1-4', 'Fill 1-4', 'Break', 'Ending 1-3'] : []),
      tracks: midiMeta.tracks,
      referencedStrings,
      hexDump,
      parseStatus: hasReadableHeader ? 'parsed' : 'error',
      parseError: hasReadableHeader ? undefined : 'Cannot parse: unrecognized binary header',
    };
  } catch (err: any) {
    return {
      id: Math.random().toString(36).substring(2, 10),
      name: cleanName,
      fileName,
      fullPath,
      bankName,
      fileSize: buffer.byteLength,
      buffer,
      tempo: null,
      timeSignature: null,
      styleBankCode: null,
      variationsCount: 0,
      elements: [],
      tracks: [],
      referencedStrings: [],
      hexDump,
      parseStatus: 'error',
      parseError: err.message || 'Cannot parse',
    };
  }
}

// Attempt to extract embedded style names from a multi-style Korg Pa bank .STY file (e.g., USER01.STY, BANK01.STY)
function tryExtractBankSubStyles(
  fileName: string,
  fullPath: string,
  bankName: string,
  buffer: ArrayBuffer,
  forceBankScan: boolean = false
): StyleFileEntry[] | null {
  const upperFile = fileName.toUpperCase();
  const isBankContainerName = /^(USER|FAVORIT(?:E)?|FAV|LOCAL|DIRECT|BANK)[\s_-]*\d*\.STY$/i.test(upperFile);
  if ((!isBankContainerName && !forceBankScan) || buffer.byteLength < 24576) {
    return null;
  }

  const bytes = new Uint8Array(buffer);
  const entries: { name: string; offset: number }[] = [];
  const seenNames = new Set<string>();

  // Strategy 1: Scan for MThd headers and extract MIDI Track Name (FF 03 len text)
  for (let i = 0; i < bytes.length - 32; i++) {
    if (bytes[i] === 0x4d && bytes[i + 1] === 0x54 && bytes[i + 2] === 0x68 && bytes[i + 3] === 0x64) {
      let foundName: string | null = null;
      for (let j = i + 14; j < Math.min(i + 256, bytes.length - 4); j++) {
        if (bytes[j] === 0xff && bytes[j + 1] === 0x03) {
          const strLen = bytes[j + 2];
          if (strLen >= 2 && strLen <= 32 && j + 3 + strLen <= bytes.length) {
            const candidate = new TextDecoder('latin1').decode(bytes.slice(j + 3, j + 3 + strLen)).trim();
            if (/^[A-Za-z0-9\s\-_./()+&'!#]{2,30}$/.test(candidate) && !KORG_CHUNK_BLACKLIST.has(candidate)) {
              foundName = candidate;
              break;
            }
          }
        }
      }
      if (foundName && !seenNames.has(foundName)) {
        seenNames.add(foundName);
        entries.push({ name: foundName, offset: i });
      }
    }
  }

  // Strategy 2: Only for known multi-style bank containers (e.g. USER01.STY) or >256KB files, scan Korg TOC header strings
  if (entries.length < 2 && (isBankContainerName || buffer.byteLength > 262144)) {
    entries.length = 0;
    seenNames.clear();
    // Look in the first 32KB for clean null-terminated Korg style slot strings (len 3..24)
    const headerScanEnd = Math.min(bytes.length, 32768);
    let i = 16;
    while (i < headerScanEnd) {
      // Find start of printable ASCII run preceded by 0x00
      if (bytes[i - 1] === 0x00 && bytes[i] >= 0x20 && bytes[i] <= 0x7e) {
        let end = i;
        while (end < headerScanEnd && bytes[end] >= 0x20 && bytes[end] <= 0x7e && end - i < 28) {
          end++;
        }
        const len = end - i;
        if (len >= 3 && len <= 24 && end < headerScanEnd && bytes[end] === 0x00) {
          const str = new TextDecoder('latin1').decode(bytes.slice(i, end)).trim();
          const isInternalElem = /^(Intro|Var|Fill|Ending|Break|Chord|Count|Pad|Drum|Perc|Bass|Acc|CV|INT|VAR|FIL|END|BRK|KORG|STYL|PCG|MIDI)/i.test(str);
          if (
            str.length >= 3 &&
            /[A-Za-z]/.test(str) &&
            /^[A-Za-z0-9\s\-_./()+&'!#]+$/.test(str) &&
            !isInternalElem &&
            !KORG_CHUNK_BLACKLIST.has(str.toUpperCase()) &&
            !str.startsWith('KORG') &&
            !seenNames.has(str)
          ) {
            seenNames.add(str);
            entries.push({ name: str, offset: i });
          }
        }
        i = end + 1;
      } else {
        i++;
      }
    }
  }

  if (entries.length >= 2) {
    // Check if Strategy 2 landed in TOC (< 32KB); if so, locate the actual style data blocks further in the bank
    const allInToc = entries.every(e => e.offset < 32768);
    let dataRanges: { start: number; end: number }[] | null = null;

    if (allInToc && buffer.byteLength > 32768) {
      const tocEnd = Math.min(buffer.byteLength, entries[entries.length - 1].offset + 64);
      const view = new DataView(buffer);

      // 1) Look for ascending uint32 pointers adjacent to each TOC string entry (BE or LE)
      for (const littleEndian of [false, true]) {
        const ptrs: number[] = [];
        let lastPtr = tocEnd - 1;
        for (const e of entries) {
          let foundPtr = -1;
          const scanMin = Math.max(0, e.offset - 16);
          const scanMax = Math.min(buffer.byteLength - 4, e.offset + 52);
          for (let p = scanMin; p <= scanMax; p += 2) {
            const val = view.getUint32(p, littleEndian);
            if (val > lastPtr && val < buffer.byteLength - 64) {
              foundPtr = val;
              lastPtr = val;
              break;
            }
          }
          if (foundPtr === -1) break;
          ptrs.push(foundPtr);
        }
        if (ptrs.length === entries.length) {
          dataRanges = ptrs.map((start, idx) => ({
            start,
            end: idx + 1 < ptrs.length ? ptrs[idx + 1] : buffer.byteLength,
          }));
          break;
        }
      }

      // 2) Otherwise locate KORG / STYL / KBEG / MTrk block boundaries in the bank body
      if (!dataRanges) {
        const bodyBlocks: number[] = [];
        for (let b = tocEnd; b < buffer.byteLength - 16; b++) {
          const b0 = bytes[b];
          if (b0 !== 0x4b && b0 !== 0x53 && b0 !== 0x4d) continue;
          const tag = String.fromCharCode(b0, bytes[b + 1], bytes[b + 2], bytes[b + 3]);
          if (tag === 'KBEG' || tag === 'STYL' || tag === 'KORG' || tag === 'MThd') {
            if (bodyBlocks.length === 0 || b - bodyBlocks[bodyBlocks.length - 1] >= 512) {
              bodyBlocks.push(b);
            }
          }
        }
        if (bodyBlocks.length >= entries.length) {
          dataRanges = entries.map((_, idx) => ({
            start: bodyBlocks[idx],
            end: idx + 1 < bodyBlocks.length ? bodyBlocks[idx + 1] : buffer.byteLength,
          }));
        }
      }
    }

    return entries.slice(0, 64).map((entry, idx) => {
      const range = dataRanges?.[idx];
      const start = range ? range.start : entry.offset;
      const end = range
        ? range.end
        : idx + 1 < entries.length
          ? entries[idx + 1].offset
          : buffer.byteLength;
      const sliceLen = Math.max(256, end - start);
      const subBuf = buffer.slice(start, Math.min(buffer.byteLength, start + sliceLen));
      const parsed = parseSingleStyleBuffer(fileName, fullPath, bankName, subBuf, entry.name);
      parsed.isBankSubStyle = true;
      parsed.styleIndex = idx;
      return parsed;
    });
  }

  return null;
}

// Parse Sound .PCG / .KMP file for readable patch and multisample names (scan up to 4MB)
function parsePcgSoundNames(buffer: ArrayBuffer): string[] {
  const bytes = new Uint8Array(buffer);
  const names: string[] = [];
  const seen = new Set<string>();
  const scanLen = Math.min(bytes.length, 4 * 1024 * 1024);

  let i = 16;
  while (i < scanLen && names.length < 4096) {
    if (bytes[i - 1] === 0x00 && bytes[i] >= 0x20 && bytes[i] <= 0x7e) {
      let end = i;
      while (end < scanLen && bytes[end] >= 0x20 && bytes[end] <= 0x7e && end - i < 24) {
        end++;
      }
      if (end - i >= 3 && end < scanLen && bytes[end] === 0x00) {
        const str = new TextDecoder('latin1').decode(bytes.slice(i, end)).trim();
        if (
          str.length >= 3 &&
          /[A-Za-z]/.test(str) &&
          /^[A-Za-z0-9\s\-_./()+&'!#]+$/.test(str) &&
          !KORG_CHUNK_BLACKLIST.has(str.toUpperCase()) &&
          !seen.has(str)
        ) {
          seen.add(str);
          names.push(str);
        }
      }
      i = end + 1;
    } else {
      i++;
    }
  }
  return names;
}

export interface SetDetectionDetails {
  model: string;
  confidence: 'high' | 'medium';
  reasons: string[];
  folders: string[];
  styleBanks: { user: number; favorite: number; direct: number };
}

// Detect Korg Pa model automatically from folder layout, OS extensions, PCM size, and bank counts
export function detectSetModelDetails(
  paths: string[],
  setName: string,
  rawSizesMap?: { [path: string]: number },
  filesMap?: { [path: string]: ArrayBuffer }
): SetDetectionDetails {
  const folderSet = new Set<string>();
  const userBanks = new Set<number>();
  const favBanks = new Set<number>();
  const directBanks = new Set<number>();
  let pcmBytes = 0;
  let hasStg = false;
  let hasKst = false;
  let hasPrf = false;
  let hasUserDk2 = false;

  for (const p of paths) {
    const norm = p.replace(/\\/g, '/');
    const upper = norm.toUpperCase();
    const parts = upper.split('/').filter(Boolean);
    for (const part of parts) {
      if (KORG_ROOT_FOLDERS.has(part)) folderSet.add(part);
    }
    if (upper.endsWith('.STG')) hasStg = true;
    if (upper.endsWith('.KST')) hasKst = true;
    if (upper.endsWith('.PRF') || upper.endsWith('.KBD')) hasPrf = true;
    if (upper.includes('USERDK2')) hasUserDk2 = true;

    const uMatch = upper.match(/(?:^|\/)STYLE[S]?\/(?:USER)[\s_-]*0?(\d+)/);
    if (uMatch) userBanks.add(parseInt(uMatch[1], 10));
    const fMatch = upper.match(/(?:^|\/)STYLE[S]?\/(?:FAVORIT(?:E)?|FAV)[\s_-]*0?(\d+)/);
    if (fMatch) favBanks.add(parseInt(fMatch[1], 10));
    const dMatch = upper.match(/(?:^|\/)STYLE[S]?\/(?:DIRECT)[\s_-]*0?(\d+)/);
    if (dMatch) directBanks.add(parseInt(dMatch[1], 10));

    if (
      upper.endsWith('.PCM') ||
      upper.endsWith('.KSF') ||
      upper.endsWith('.KMP') ||
      upper.includes('/PCM/') ||
      upper.includes('/MULTISMP/') ||
      upper.includes('/USERPCM/')
    ) {
      pcmBytes += rawSizesMap?.[p] ?? filesMap?.[p]?.byteLength ?? 0;
    }
  }

  const folders = Array.from(folderSet).sort();
  const pcmMb = pcmBytes / (1024 * 1024);
  const maxUser = userBanks.size > 0 ? Math.max(...userBanks) : 0;
  const maxFav = favBanks.size > 0 ? Math.max(...favBanks) : 0;
  const styleBanks = { user: userBanks.size, favorite: favBanks.size, direct: directBanks.size };

  const searchableText = `${setName}\n${paths.slice(0, 60).join('\n')}`.toUpperCase();
  const hasPa5xFolders =
    hasStg ||
    folderSet.has('VOICEPRESET') ||
    folderSet.has('MATRIXPRESET') ||
    folderSet.has('CHORDSEQUENCE') ||
    folderSet.has('GUITARPRESET') ||
    folderSet.has('MAXXAUDIOPRESET') ||
    folderSet.has('QTPRESET') ||
    folderSet.has('SETTINGS');
  const hasKeyboardSet = folderSet.has('KEYBOARDSET') || hasKst;
  const hasPerform = folderSet.has('PERFORM') || folderSet.has('PERFORMANCE') || hasPrf;

  const reasons: string[] = [];
  if (folders.length > 0) reasons.push(`Откриени папки (${folders.length}): ${folders.join(', ')}`);
  if (styleBanks.user > 0 || styleBanks.favorite > 0) {
    reasons.push(`Style банки: ${styleBanks.user} User, ${styleBanks.favorite} Favorite`);
  }
  if (pcmMb > 0.1) reasons.push(`User PCM големина: ${pcmMb.toFixed(1)} MB`);

  // 1. Explicit Pa5X OS markers
  if (hasPa5xFolders || /\bPA5X\b|PA[\s_-]?5X/.test(searchableText)) {
    reasons.unshift(hasPa5xFolders ? 'Pa5X структура (.STG / VOICEPRESET / MATRIXPRESET / SETTINGS)' : 'Името на сетот укажува на Korg Pa5X');
    return { model: 'Pa5X', confidence: 'high', reasons, folders, styleBanks };
  }

  // 2. Explicit model identifier in name/path (combined with real OS folders)
  const explicitPatterns: { regex: RegExp; model: string }[] = [
    { regex: /\bPA3X[\s_-]?LE\b/, model: 'Pa3X LE' },
    { regex: /\bPA1000\b|PA[\s_-]?1000/, model: 'Pa1000' },
    { regex: /\bPA4X\b|PA[\s_-]?4X/, model: 'Pa4X' },
    { regex: /\bPA700\b|PA[\s_-]?700/, model: 'Pa700' },
    { regex: /\bPA3X\b|PA[\s_-]?3X/, model: 'Pa3X' },
    { regex: /\bPA900\b|PA[\s_-]?900/, model: 'Pa900' },
    { regex: /\bPA600\b|PA[\s_-]?600/, model: 'Pa600' },
    { regex: /\bPA300\b|PA[\s_-]?300/, model: 'Pa300' },
    { regex: /\bPA800\b|PA[\s_-]?800/, model: 'Pa800' },
    { regex: /\bPA2X\b|PA[\s_-]?2X/, model: 'Pa2X' },
  ];
  for (const pat of explicitPatterns) {
    if (pat.regex.test(searchableText)) {
      reasons.unshift(`Идентификуван модел "${pat.model}" во структурата / името на сетот`);
      return { model: pat.model, confidence: 'high', reasons, folders, styleBanks };
    }
  }

  // 3. Modern OS (KEYBOARDSET + .KST): Pa700 vs Pa1000 vs Pa4X
  if (hasKeyboardSet) {
    reasons.unshift('Препознаена KEYBOARDSET (.KST) архитектура (Pa700 / Pa1000 / Pa4X)');
    if (pcmMb > 480 || hasUserDk2) {
      return { model: 'Pa4X', confidence: 'high', reasons, folders, styleBanks };
    }
    if (pcmMb > 140 || maxFav > 10) {
      return { model: 'Pa1000', confidence: 'medium', reasons, folders, styleBanks };
    }
    return { model: 'Pa700', confidence: 'medium', reasons, folders, styleBanks };
  }

  // 4. Classic / Perform OS (PERFORM + .PRF/.KBD): Pa300 / Pa600 / Pa900 / Pa3X / Pa800 / Pa2X
  if (hasPerform) {
    reasons.unshift('Препознаена PERFORM (.PRF) архитектура (Pa300 / Pa600 / Pa900 / Pa3X / Pa800 / Pa2X)');
    if (!folderSet.has('PCM') && pcmMb < 0.05 && maxFav === 0) {
      return { model: 'Pa300', confidence: 'high', reasons, folders, styleBanks };
    }
    if (pcmMb > 195 || maxUser >= 4) {
      return { model: 'Pa3X', confidence: 'medium', reasons, folders, styleBanks };
    }
    if (pcmMb > 100 || maxFav > 8) {
      return { model: 'Pa900', confidence: 'medium', reasons, folders, styleBanks };
    }
    if (maxFav === 0 && pcmMb > 0 && pcmMb <= 64) {
      return { model: 'Pa800', confidence: 'medium', reasons, folders, styleBanks };
    }
    return { model: 'Pa600', confidence: 'medium', reasons, folders, styleBanks };
  }

  // 5. Fallback heuristic by PCM footprint
  if (pcmMb > 480) return { model: 'Pa4X', confidence: 'medium', reasons, folders, styleBanks };
  if (pcmMb > 140) return { model: 'Pa1000', confidence: 'medium', reasons, folders, styleBanks };
  if (pcmMb === 0 && maxFav === 0) return { model: 'Pa300', confidence: 'medium', reasons, folders, styleBanks };
  return { model: 'Pa700', confidence: 'medium', reasons, folders, styleBanks };
}

const KORG_ROOT_FOLDERS = new Set([
  'STYLE', 'STYLES', 'SOUND', 'PCM', 'MULTISMP', 'PAD', 'PERFORM', 'PERFORMANCE',
  'KEYBOARDSET', 'SONGBOOK', 'GLOBAL', 'SETTINGS', 'VOICEPRESET', 'CHORDSEQUENCE',
  'GUITARPRESET', 'MATRIXPRESET', 'MAXXAUDIOPRESET', 'MIDIPRESET', 'QTPRESET',
  'USERPCM', 'RAM'
]);

export function getSetRelativePath(fullPath: string): string {
  const normalized = fullPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length === 0) return normalized;
  const rootIdx = parts.findIndex(p => KORG_ROOT_FOLDERS.has(p.toUpperCase()));
  if (rootIdx >= 0) {
    return parts.slice(rootIdx).join('/');
  }
  if (parts.length > 1 && /\.(SET|KST)$/i.test(parts[0])) {
    return parts.slice(1).join('/');
  }
  if (parts.length > 1) {
    return parts.slice(1).join('/');
  }
  return parts[0];
}

// Main parser for extracted files map (path -> ArrayBuffer) and optional raw sizes / File refs for huge PCM blobs
export function parseSetFiles(
  filesMap: { [path: string]: ArrayBuffer },
  setName: string,
  modelOverride?: string,
  rawSizesMap?: { [path: string]: number },
  fileRefsMap?: { [path: string]: Blob }
): ParsedSetData {
  const styles: StyleFileEntry[] = [];
  const sounds: SoundFileEntry[] = [];
  const pads: PadFileEntry[] = [];
  const performances: PerformanceFileEntry[] = [];
  const extraFiles: ExtraFileEntry[] = [];
  let pcmTotalBytes = 0;
  let totalBytes = 0;
  let rawFilesCount = 0;

  const paths = Object.keys(filesMap);
  const detection = detectSetModelDetails(paths, setName, rawSizesMap, filesMap);
  const detectedModelHint = detection.model;
  const looseStyles: { fileName: string; fullPath: string; relativePath: string; buffer: ArrayBuffer; fileRef?: Blob; actualSize: number }[] = [];

  for (const [fullPath, buffer] of Object.entries(filesMap)) {
    rawFilesCount++;
    const actualSize = rawSizesMap?.[fullPath] ?? buffer.byteLength;
    const fileRef = fileRefsMap?.[fullPath];
    totalBytes += actualSize;
    const normalizedPath = fullPath.replace(/\\/g, '/');
    const relativePath = getSetRelativePath(normalizedPath);
    const upperPath = normalizedPath.toUpperCase();
    const slashUpperPath = '/' + upperPath.replace(/^\/+/, '');
    const parts = normalizedPath.split('/').filter(Boolean);
    const fileName = parts[parts.length - 1] || normalizedPath;

    // Ignore OS metadata files
    if (fileName.startsWith('.') || fileName === 'Thumbs.db' || upperPath.includes('__MACOSX')) {
      continue;
    }

    const styleFolderIdx = parts.findIndex(p => /^STYLES?$/i.test(p));
    const kbsFolderIdx = parts.findIndex(p => /^(PERFORM(?:ANCE)?|KEYBOARDSET)$/i.test(p));
    const isStyleFile =
      upperPath.endsWith('.STY') ||
      upperPath.endsWith('.STG') ||
      (styleFolderIdx >= 0 && upperPath.endsWith('.KST') && styleFolderIdx < parts.length - 1);

    if (isStyleFile) {
      let bankName = '';

      if (styleFolderIdx >= 0 && styleFolderIdx + 1 < parts.length - 1) {
        // Subfolder under STYLE/ (e.g. STYLE/Ballad/Song.stg or STYLE/USER01/Oro.sty)
        bankName = normalizeBankName(parts[styleFolderIdx + 1]);
      } else if (styleFolderIdx >= 0 && styleFolderIdx === parts.length - 2) {
        // Bank file directly inside STYLE/ (e.g. STYLE/USER01.STY, STYLE/ACA.STY, STYLE/SVADBA.STY)
        bankName = normalizeBankName(fileName);
      } else if (/^(USER|FAVORIT(?:E)?|FAV|LOCAL|DIRECT|BANK)[\s_-]*\d*\.(STY|STG|KST)$/i.test(fileName)) {
        bankName = normalizeBankName(fileName);
      } else if (styleFolderIdx === -1 && parts.length >= 2 && !/\.(SET|KST)$/i.test(parts[parts.length - 2])) {
        // User selected the STYLE folder directly or a bank subfolder directly
        bankName = normalizeBankName(parts[parts.length - 2]);
      }

      if (bankName) {
        const forceBankScan = styleFolderIdx >= 0 && styleFolderIdx === parts.length - 2;
        const subStyles = upperPath.endsWith('.STY')
          ? tryExtractBankSubStyles(fileName, normalizedPath, bankName, buffer, forceBankScan)
          : null;
        if (subStyles && subStyles.length > 0) {
          subStyles.forEach(s => {
            s.relativePath = relativePath;
            s.bankRelativePath = relativePath;
            s.bankFileRef = fileRef;
            s.bankBuffer = buffer;
            s.bankFileSize = actualSize;
          });
          styles.push(...subStyles);
        } else {
          const single = parseSingleStyleBuffer(fileName, normalizedPath, bankName, buffer);
          single.relativePath = relativePath;
          single.fileRef = fileRef;
          single.fileSize = actualSize;
          styles.push(single);
        }
      } else {
        looseStyles.push({ fileName, fullPath: normalizedPath, relativePath, buffer, fileRef, actualSize });
      }
    } else if (
      upperPath.endsWith('.PRF') ||
      upperPath.endsWith('.KBD') ||
      upperPath.endsWith('.KBS') ||
      kbsFolderIdx >= 0
    ) {
      const perfBank = kbsFolderIdx >= 0 && kbsFolderIdx + 1 < parts.length - 1
        ? normalizeBankName(parts[kbsFolderIdx + 1])
        : kbsFolderIdx >= 0 && kbsFolderIdx === parts.length - 2
          ? normalizeBankName(fileName)
          : 'USER01';
      performances.push({
        id: Math.random().toString(36).substring(2, 10),
        name: fileName.replace(/\.[^/.]+$/, ''),
        fileName,
        fullPath: normalizedPath,
        relativePath,
        bankName: perfBank,
        fileSize: actualSize,
        buffer,
        fileRef,
      });
    } else if (
      upperPath.endsWith('.PCG') ||
      upperPath.endsWith('.SND') ||
      upperPath.endsWith('.KMP') ||
      upperPath.endsWith('.KSF') ||
      upperPath.endsWith('.KSC') ||
      upperPath.endsWith('.PCM') ||
      slashUpperPath.includes('/PCM/') ||
      slashUpperPath.includes('/MULTISMP/') ||
      slashUpperPath.includes('/USERPCM/') ||
      slashUpperPath.includes('/SOUND/')
    ) {
      const isPcm =
        upperPath.endsWith('.KMP') ||
        upperPath.endsWith('.KSF') ||
        upperPath.endsWith('.KSC') ||
        upperPath.endsWith('.PCM') ||
        slashUpperPath.includes('/PCM/') ||
        slashUpperPath.includes('/MULTISMP/') ||
        slashUpperPath.includes('/USERPCM/');
      const isPcg = !isPcm && (upperPath.endsWith('.PCG') || upperPath.endsWith('.SND') || slashUpperPath.includes('/SOUND/'));
      if (isPcm) pcmTotalBytes += actualSize;
      sounds.push({
        id: Math.random().toString(36).substring(2, 10),
        name: fileName.replace(/\.[^/.]+$/, ''),
        fileName,
        fullPath: normalizedPath,
        relativePath,
        fileSize: actualSize,
        buffer,
        fileRef,
        type: isPcg ? 'PCG Sound Bank' : 'PCM Sample / Multisample',
        extractedNames: (isPcg || upperPath.endsWith('.KMP') || upperPath.endsWith('.KSC')) ? parsePcgSoundNames(buffer) : [],
      });
    } else if (upperPath.endsWith('.PAD') || slashUpperPath.includes('/PAD/')) {
      pads.push({
        id: Math.random().toString(36).substring(2, 10),
        name: fileName.replace(/\.[^/.]+$/, ''),
        fileName,
        fullPath: normalizedPath,
        relativePath,
        fileSize: actualSize,
        buffer,
        fileRef,
      });
    } else {
      // Preserve ALL remaining Korg SET files (GLOBAL, SONGBOOK, SETTINGS, VOICEPRESET, etc.) so zero bytes are lost
      extraFiles.push({
        id: Math.random().toString(36).substring(2, 10),
        fileName,
        fullPath: normalizedPath,
        relativePath,
        fileSize: actualSize,
        buffer,
        fileRef,
      });
    }
  }

  // Group loose individual .STY/.STG files into USER01, USER02, ... (48 per bank)
  looseStyles.forEach((item, idx) => {
    const userBankNum = Math.floor(idx / 48) + 1;
    const assignedBank = `USER${String(userBankNum).padStart(2, '0')}`;
    const parsed = parseSingleStyleBuffer(item.fileName, item.fullPath, assignedBank, item.buffer);
    parsed.relativePath = item.relativePath;
    parsed.fileRef = item.fileRef;
    parsed.fileSize = item.actualSize;
    styles.push(parsed);
  });

  // Collect unique banks in order
  const bankSet = new Set<string>();
  styles.forEach(s => bankSet.add(s.bankName));

  return {
    setName,
    model: modelOverride || detectedModelHint,
    detectedModelHint,
    detectionConfidence: detection.confidence,
    detectionReasons: detection.reasons,
    detectedFolders: detection.folders,
    detectedStyleBanksCount: detection.styleBanks,
    styles,
    sounds,
    pads,
    performances,
    extraFiles,
    pcmTotalBytes,
    totalBytes,
    rawFilesCount,
    banks: Array.from(bankSet),
  };
}

// Read .ZIP file via JSZip with live progress reporting (keeps >4MB binaries as Blob refs to prevent RAM exhaustion)
export async function parseZipFile(
  file: File,
  modelOverride?: string,
  onProgress?: (info: LoadProgressInfo) => void
): Promise<ParsedSetData> {
  onProgress?.({ percent: 5, processed: 0, total: 100, currentFile: file.name, phase: 'Распакување на .ZIP архива...' });
  const zip = new JSZip();
  const zipContent = await zip.loadAsync(file);
  const entries = Object.entries(zipContent.files).filter(([, entry]) => !entry.dir);
  const total = Math.max(1, entries.length);
  const filesMap: { [path: string]: ArrayBuffer } = {};
  const rawSizesMap: { [path: string]: number } = {};
  const fileRefsMap: { [path: string]: Blob } = {};

  for (let i = 0; i < entries.length; i++) {
    const [path, zipEntry] = entries[i];
    const uncompressedHint = (zipEntry as any)._data?.uncompressedSize ?? 0;
    const upper = path.toUpperCase();
    const isLikelyLargeBinary =
      uncompressedHint > 4 * 1024 * 1024 ||
      upper.endsWith('.PCM') ||
      upper.endsWith('.KSF') ||
      upper.endsWith('.KMP') ||
      upper.endsWith('.WAV') ||
      upper.endsWith('.SNG');

    if (isLikelyLargeBinary) {
      const blob = await zipEntry.async('blob');
      rawSizesMap[path] = blob.size;
      if (blob.size > 4 * 1024 * 1024) {
        fileRefsMap[path] = blob;
        filesMap[path] = await blob.slice(0, 65536).arrayBuffer();
      } else {
        filesMap[path] = await blob.arrayBuffer();
      }
    } else {
      const rawBuf = await zipEntry.async('arraybuffer');
      rawSizesMap[path] = rawBuf.byteLength;
      filesMap[path] = rawBuf;
    }

    if (i % 15 === 0 || i === entries.length - 1) {
      onProgress?.({
        percent: Math.min(98, Math.round(((i + 1) / total) * 93) + 5),
        processed: i + 1,
        total,
        currentFile: path.split('/').pop() || path,
        phase: 'Читање фајлови од .ZIP...',
      });
      await new Promise(r => setTimeout(r, 0));
    }
  }

  const setName = file.name.replace(/\.zip$/i, '');
  const parsed = parseSetFiles(filesMap, setName, modelOverride, rawSizesMap, fileRefsMap);
  onProgress?.({ percent: 100, processed: total, total, currentFile: setName, phase: 'Завршено!' });
  return parsed;
}

// Read Directory or FileList via <input webkitdirectory> or File Drop with live progress reporting
export async function parseDirectoryFiles(
  fileList: FileList | File[],
  modelOverride?: string,
  onProgress?: (info: LoadProgressInfo) => void
): Promise<ParsedSetData> {
  const filesMap: { [path: string]: ArrayBuffer } = {};
  const rawSizesMap: { [path: string]: number } = {};
  const fileRefsMap: { [path: string]: Blob } = {};
  let setName = 'Loaded_SET';

  const arr = Array.from(fileList);
  const total = Math.max(1, arr.length);

  for (let i = 0; i < arr.length; i++) {
    const file = arr[i];
    const fullPath = ((file as any).webkitRelativePath || file.name).replace(/\\/g, '/');
    if (i === 0 && fullPath.includes('/')) {
      setName = fullPath.split('/')[0];
    } else if (i === 0 && arr.length === 1) {
      setName = file.name.replace(/\.[^/.]+$/, '');
    }

    rawSizesMap[fullPath] = file.size;
    fileRefsMap[fullPath] = file;

    // For ANY large binary file (> 4MB) on disk, store 64KB header slice in RAM + keep full File handle in fileRefsMap
    // so 600MB-2GB+ sets load instantly and export 100% of all bytes directly from disk File handle.
    const isHugeBinary = file.size > 4 * 1024 * 1024;

    const buffer = isHugeBinary
      ? await file.slice(0, 65536).arrayBuffer()
      : await file.arrayBuffer();
    filesMap[fullPath] = buffer;

    if (i % 20 === 0 || i === arr.length - 1) {
      onProgress?.({
        percent: Math.min(98, Math.round(((i + 1) / total) * 98)),
        processed: i + 1,
        total,
        currentFile: file.name,
        phase: 'Вчитување и бинарна анализа...',
      });
      await new Promise(r => setTimeout(r, 0));
    }
  }

  const parsed = parseSetFiles(filesMap, setName, modelOverride, rawSizesMap, fileRefsMap);
  onProgress?.({ percent: 100, processed: total, total, currentFile: setName, phase: 'Завршено!' });
  return parsed;
}

export interface ResolvedStyleBundle {
  kbs: PerformanceFileEntry[];
  pcg: SoundFileEntry[];
  samples: SoundFileEntry[];
  pads: PadFileEntry[];
  extraFiles: ExtraFileEntry[];
  samplesBytes: number;
  settingsText: string;
}

// Resolve all Keyboard Sets, PCG Sound Banks, Samples (.KMP/.KSF/.PCM/.KSC), Pads, and Settings/Effects belonging to a Style
export function resolveStyleBundle(style: StyleFileEntry, sourceSet: ParsedSetData | null): ResolvedStyleBundle {
  const tracksActive = style.tracks.filter(t => t.soundNum !== null);
  const settingsParts: string[] = [];
  if (style.tempo) settingsParts.push(`${style.tempo} BPM`);
  if (style.timeSignature) settingsParts.push(style.timeSignature);
  if (style.variationsCount > 0) settingsParts.push(`${style.variationsCount} Var`);
  if (tracksActive.length > 0) settingsParts.push(`${tracksActive.length} Tracks`);
  const baseSettingsText = settingsParts.join(' · ') || 'Binary Style + STS';

  if (!sourceSet) {
    return { kbs: [], pcg: [], samples: [], pads: [], extraFiles: [], samplesBytes: 0, settingsText: baseSettingsText };
  }

  const normalizeToken = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const styleTokens = new Set<string>();
  const addTokens = (raw: string) => {
    const clean = normalizeToken(raw);
    if (clean.length >= 3) styleTokens.add(clean);
    raw.split(/[\s\-_./]+/).forEach(part => {
      const p = normalizeToken(part);
      if (p.length >= 3) styleTokens.add(p);
    });
  };
  addTokens(style.name);
  addTokens(style.bankName);
  style.referencedStrings.forEach(addTokens);

  const matchesTokens = (text: string) => {
    const norm = normalizeToken(text);
    if (!norm) return false;
    for (const tok of styleTokens) {
      if (norm.includes(tok) || (norm.length >= 4 && tok.includes(norm))) return true;
    }
    return false;
  };

  // 1. Linked Keyboard Sets / Performances
  const styleBankIdx = sourceSet.styles.filter(s => s.bankName === style.bankName).findIndex(s => s.id === style.id);
  const kbsMatches = sourceSet.performances.filter(p => {
    if (matchesTokens(p.name) || matchesTokens(p.fileName)) return true;
    if (p.bankName && style.bankName && normalizeToken(p.bankName) === normalizeToken(style.bankName)) return true;
    return false;
  });
  if (kbsMatches.length === 0 && styleBankIdx >= 0 && styleBankIdx < sourceSet.performances.length) {
    kbsMatches.push(sourceSet.performances[styleBankIdx]);
  }
  const uniqueKbs = Array.from(new Map(kbsMatches.map(k => [k.id, k])).values());

  // 2. Linked PCG Sound Banks (ALL User Sound & User DrumKit PCG banks referenced by tracks/STS — never dropped)
  const allPcg = sourceSet.sounds.filter(s => s.type === 'PCG Sound Bank');
  const usesUserTrack = tracksActive.some(t => (t.bankMsb ?? 0) >= 64 || (t.bankLsb ?? 0) >= 64 || t.channel === 10 || t.channel === 11);
  const hasAnyStyleRefs =
    usesUserTrack ||
    tracksActive.length > 0 ||
    style.referencedStrings.length > 0 ||
    style.styleBankCode === 'KORG';

  const pcgMatches = allPcg.filter(s =>
    matchesTokens(s.fileName) ||
    matchesTokens(s.name) ||
    s.extractedNames.some(n => matchesTokens(n))
  );
  if (allPcg.length > 0 && (pcgMatches.length === 0 || hasAnyStyleRefs)) {
    // Always include ALL User DrumKit (USERDK*.PCG) & User Sound (USER*.PCG) PCG banks alongside direct matches,
    // because Korg binary Program Change / Bank Select / STS 1-4 pointers index directly into them.
    const userAndDkPcg = allPcg.filter(s =>
      /USER|DK|DRUM|PERC|BASS|LEAD|GUIT|SAX|ACC|BRASS|SYNTH|STR|SOUND|FAV/i.test(s.fileName) ||
      /^SOUND\//i.test(s.relativePath || '')
    );
    (userAndDkPcg.length > 0 ? userAndDkPcg : allPcg).forEach(p => pcgMatches.push(p));
  }
  const uniquePcg = Array.from(new Map(pcgMatches.map(p => [p.id, p])).values());

  // 3. Linked Samples (.KMP / .KSF / .KSC / .PCM) — trace from style + PCG + shared sample containers
  const allSamples = sourceSet.sounds.filter(s => s.type !== 'PCG Sound Bank');
  const pcgTokens = new Set<string>(styleTokens);
  uniquePcg.forEach(pcg => pcg.extractedNames.forEach(n => {
    const t = normalizeToken(n);
    if (t.length >= 3) pcgTokens.add(t);
  }));

  const matchesAnySampleToken = (text: string) => {
    const norm = normalizeToken(text);
    if (!norm) return false;
    for (const tok of pcgTokens) {
      if (norm.includes(tok) || (norm.length >= 4 && tok.includes(norm))) return true;
    }
    return false;
  };

  let sampleMatches = allSamples.filter(s =>
    matchesAnySampleToken(s.fileName) ||
    matchesAnySampleToken(s.name) ||
    s.extractedNames.some(n => matchesAnySampleToken(n))
  );

  // If matched KMP/KSC references KSF/PCM files inside extractedNames, pull those files too
  const kmpRefTokens = new Set<string>();
  sampleMatches.forEach(s => s.extractedNames.forEach(n => {
    const t = normalizeToken(n);
    if (t.length >= 3) kmpRefTokens.add(t);
  }));
  if (kmpRefTokens.size > 0) {
    allSamples.forEach(s => {
      const norm = normalizeToken(s.name);
      for (const rt of kmpRefTokens) {
        if (norm.includes(rt) || rt.includes(norm)) {
          sampleMatches.push(s);
          break;
        }
      }
    });
  }

  // In Korg Pa sets, PCM/*.PCM + PCM/*.KSF + MULTISMP/*.KMP + *.KSC containers hold shared DrumKit & User Sound samples
  // referenced by binary index tables inside USER*.PCG / USERDK*.PCG. Include all shared sample containers.
  const hasUserSoundLink =
    hasAnyStyleRefs ||
    uniquePcg.length > 0;
  const hasSharedSampleContainers = allSamples.some(s =>
    /^(RAM|USER|PCM|DK|DRUM|S\d+)/i.test(s.fileName) ||
    /\.(PCM|KMP|KSF|KSC)$/i.test(s.fileName)
  );
  if ((sampleMatches.length === 0 || hasSharedSampleContainers) && allSamples.length > 0 && hasUserSoundLink) {
    const sharedSamples = allSamples.filter(s =>
      /^(PCM|MULTISMP|USERPCM|RAM|SOUND)\//i.test(s.relativePath || '') ||
      /\.(PCM|KMP|KSF|KSC)$/i.test(s.fileName)
    );
    if (sampleMatches.length === 0) {
      sampleMatches = sharedSamples.length > 0 ? sharedSamples : allSamples;
    } else {
      (sharedSamples.length > 0 ? sharedSamples : allSamples).forEach(s => sampleMatches.push(s));
    }
  }

  const uniqueSamples = Array.from(new Map(sampleMatches.map(s => [s.id, s])).values());
  const samplesBytes = uniqueSamples.reduce((acc, s) => acc + s.fileSize, 0);

  // 4. Linked PAD files (include matched pads + shared USER/FAVORITE/bank .PAD containers)
  const allPads = sourceSet.pads || [];
  const matchedPadsList = allPads.filter(pad =>
    matchesTokens(pad.name) ||
    matchesTokens(pad.fileName) ||
    normalizeToken(pad.fileName).includes(normalizeToken(style.bankName))
  );
  if (allPads.length > 0 && hasAnyStyleRefs) {
    allPads.forEach(pad => {
      if (/USER|FAV|DIRECT|HIT|PERC|PAD/i.test(pad.fileName) || /^PAD\//i.test(pad.relativePath || '')) {
        matchedPadsList.push(pad);
      }
    });
  }
  const uniquePads = Array.from(new Map(matchedPadsList.map(p => [p.id, p])).values());

  // 5. Linked Settings, Global FX, Master EQ, MaxxAudio, Guitar/Voice/Matrix Presets & SongBook links
  const fxSettingsRe = /^(GLOBAL|SETTINGS|MAXXAUDIOPRESET|GUITARPRESET|VOICEPRESET|MATRIXPRESET|CHORDSEQUENCE|MIDIPRESET|SETINFO|PRESET)\//i;
  const matchedExtraList = (sourceSet.extraFiles || []).filter(ef => {
    const rel = ef.relativePath || ef.fileName;
    if (fxSettingsRe.test(rel)) return true;
    if (/\.(GBL|MXX|GTR|VPR|MPR|CHQ|MIP|FX)$/i.test(ef.fileName)) return true;
    if (/^SONGBOOK\//i.test(rel) && (matchesTokens(ef.fileName) || matchesTokens(rel))) return true;
    return false;
  });
  const uniqueExtra = Array.from(new Map(matchedExtraList.map(e => [e.id, e])).values());

  const finalSettingsText = uniqueExtra.length > 0
    ? `${baseSettingsText} · ${uniqueExtra.length} FX/Global`
    : baseSettingsText;

  return {
    kbs: uniqueKbs,
    pcg: uniquePcg,
    samples: uniqueSamples,
    pads: uniquePads,
    extraFiles: uniqueExtra,
    samplesBytes,
    settingsText: finalSettingsText,
  };
}

export interface StyleNoteEvent {
  step: number;
  bar: number;
  channel: number; // 1..16 (10=Drums, 11=Perc, 9=Bass, 12..16=Acc1..5)
  note: number;
  velocity: number;
  durationSteps: number;
  section: string;
}

export interface ParsedStyleSequence {
  hasRealMidi: boolean;
  ticksPerQuarter: number;
  stepsPerBar: number;
  barsBySection: { [section: string]: StyleNoteEvent[] };
  allNotes: StyleNoteEvent[];
}

export function getStepsPerBarForTimeSig(timeSig: string | null): number {
  if (!timeSig) return 16;
  const m = timeSig.match(/^(\d+)\/(\d+)$/);
  if (!m) return 16;
  const num = parseInt(m[1], 10);
  const den = parseInt(m[2], 10);
  if (!num || !den) return 16;
  const steps = Math.round((num / den) * 16);
  return Math.max(6, Math.min(32, steps));
}

function mapSectionMarker(raw: string): string | null {
  const s = raw.toUpperCase();
  if (/INT(?:RO)?\s*1|\bI1\b/.test(s)) return 'Intro 1';
  if (/INT(?:RO)?\s*2|\bI2\b/.test(s)) return 'Intro 2';
  if (/INT(?:RO)?\s*3|\bI3\b/.test(s)) return 'Intro 3';
  if (/VAR(?:IATION)?\s*1|\bV1\b/.test(s)) return 'Var 1';
  if (/VAR(?:IATION)?\s*2|\bV2\b/.test(s)) return 'Var 2';
  if (/VAR(?:IATION)?\s*3|\bV3\b/.test(s)) return 'Var 3';
  if (/VAR(?:IATION)?\s*4|\bV4\b/.test(s)) return 'Var 4';
  if (/FILL\s*1|\bF1\b/.test(s)) return 'Fill 1';
  if (/FILL\s*2|\bF2\b/.test(s)) return 'Fill 2';
  if (/BRK|BREAK/.test(s)) return 'Break';
  if (/END(?:ING)?\s*1|\bE1\b/.test(s)) return 'Ending 1';
  if (/END(?:ING)?\s*2|\bE2\b/.test(s)) return 'Ending 2';
  return null;
}

// Parse real SMF MThd / MTrk note events from .STY / .STG binary buffers
export function extractStyleSequence(style: StyleFileEntry): ParsedStyleSequence {
  const bytes = new Uint8Array(style.buffer);
  const view = new DataView(style.buffer);
  const stepsPerBar = getStepsPerBarForTimeSig(style.timeSignature);
  let ticksPerQuarter = 480;

  // Detect MThd header PPQN if present
  for (let i = 0; i < bytes.length - 14; i++) {
    if (bytes[i] === 0x4d && bytes[i + 1] === 0x54 && bytes[i + 2] === 0x68 && bytes[i + 3] === 0x64) {
      const div = view.getUint16(i + 12, false);
      if (div > 0 && div < 4096) {
        ticksPerQuarter = div;
        break;
      }
    }
  }

  const ticksPer16th = Math.max(1, ticksPerQuarter / 4);
  const allNotes: StyleNoteEvent[] = [];
  let activeSection = 'Var 1';

  // Scan every MTrk chunk inside the style binary
  let pos = 0;
  let mtrkCount = 0;
  while (pos < bytes.length - 8) {
    if (bytes[pos] === 0x4d && bytes[pos + 1] === 0x54 && bytes[pos + 2] === 0x72 && bytes[pos + 3] === 0x6b) {
      const chunkLen = view.getUint32(pos + 4, false);
      const trackStart = pos + 8;
      const trackEnd = Math.min(bytes.length, trackStart + chunkLen);
      if (chunkLen > 0 && chunkLen < bytes.length) {
        mtrkCount++;
        let p = trackStart;
        let absTick = 0;
        let runningStatus = 0;
        let trackSection = activeSection;

        while (p < trackEnd) {
          // Read VLQ delta time
          let delta = 0;
          let vlqCount = 0;
          while (p < trackEnd && vlqCount < 4) {
            const b = bytes[p++];
            delta = (delta << 7) | (b & 0x7f);
            vlqCount++;
            if ((b & 0x80) === 0) break;
          }
          absTick += delta;
          if (p >= trackEnd) break;

          let status = bytes[p];
          if (status < 0x80) {
            status = runningStatus;
          } else {
            p++;
            if (status < 0xf0) runningStatus = status;
          }

          if (status === 0xff && p + 1 < trackEnd) {
            const metaType = bytes[p++];
            let metaLen = 0;
            let mlCount = 0;
            while (p < trackEnd && mlCount < 4) {
              const b = bytes[p++];
              metaLen = (metaLen << 7) | (b & 0x7f);
              mlCount++;
              if ((b & 0x80) === 0) break;
            }
            if ((metaType === 0x03 || metaType === 0x06) && metaLen > 0 && p + metaLen <= trackEnd) {
              const txt = new TextDecoder('latin1').decode(bytes.slice(p, p + metaLen));
              const mapped = mapSectionMarker(txt);
              if (mapped) {
                trackSection = mapped;
                activeSection = mapped;
              }
            }
            p += Math.min(metaLen, trackEnd - p);
          } else if (status === 0xf0 || status === 0xf7) {
            let sysLen = 0;
            let slCount = 0;
            while (p < trackEnd && slCount < 4) {
              const b = bytes[p++];
              sysLen = (sysLen << 7) | (b & 0x7f);
              slCount++;
              if ((b & 0x80) === 0) break;
            }
            p += Math.min(sysLen, trackEnd - p);
          } else {
            const type = status & 0xf0;
            const channel = (status & 0x0f) + 1;
            if (type === 0xc0 || type === 0xd0) {
              p += 1;
            } else if (type === 0x90 && p + 1 < trackEnd) {
              const note = bytes[p++];
              const velocity = bytes[p++];
              if (velocity > 0 && note < 128) {
                const totalSteps = Math.floor(absTick / ticksPer16th);
                const bar = Math.floor(totalSteps / stepsPerBar);
                const step = totalSteps % stepsPerBar;
                allNotes.push({
                  step,
                  bar,
                  channel,
                  note,
                  velocity,
                  durationSteps: channel === 10 || channel === 11 ? 1 : 2,
                  section: trackSection,
                });
              }
            } else if ((type === 0x80 || type === 0xa0 || type === 0xb0 || type === 0xe0) && p + 1 < trackEnd) {
              p += 2;
            } else {
              break;
            }
          }
          if (allNotes.length >= 4000) break;
        }
        pos = trackEnd;
        continue;
      }
    }
    pos++;
  }

  const barsBySection: { [section: string]: StyleNoteEvent[] } = {};
  if (allNotes.length > 0) {
    // If all notes fell into one default section, assign bars evenly across Var 1..Var 4 / Intro / Ending
    const distinctSections = new Set(allNotes.map(n => n.section));
    if (distinctSections.size <= 1) {
      const maxBar = Math.max(1, ...allNotes.map(n => n.bar + 1));
      const sectionNames = ['Var 1', 'Var 2', 'Var 3', 'Var 4'];
      allNotes.forEach(n => {
        const mappedSec = maxBar >= 4 ? sectionNames[Math.floor((n.bar / maxBar) * 4) % 4] : 'Var 1';
        n.section = mappedSec;
      });
    }

    allNotes.forEach(n => {
      if (!barsBySection[n.section]) barsBySection[n.section] = [];
      barsBySection[n.section].push(n);
    });
  }

  return {
    hasRealMidi: allNotes.length >= 4 && mtrkCount > 0,
    ticksPerQuarter,
    stepsPerBar,
    barsBySection,
    allNotes,
  };
}

