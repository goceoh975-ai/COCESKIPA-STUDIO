/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useRef, useEffect, useMemo } from 'react';
import {
  Folder, Upload, ArrowRightLeft, Music, Disc, Sliders, Sparkles, Download,
  CheckCircle, RefreshCw, Layers, HardDrive, Cpu, AlertCircle, Search,
  Check, ChevronRight, ChevronLeft, ChevronDown, X, Eye, Globe, HelpCircle,
  Plus, Trash2, Settings, Database, ArrowRight, ArrowLeft,
  ChevronsRight, ChevronsLeft, Copy, Wrench, Home, Edit3, Cloud,
  Undo2, Redo2, History, Info, Play, Square, Volume2, Lock, KeyRound
} from 'lucide-react';
import JSZip from 'jszip';
import { buildStreamingZipBlob, writeStreamingZipToStream, ZipInputEntry } from './utils/zipBuilder';
import { exportRealSetToDisk } from './utils/realSetExport';
import {
  DEMO_DURATION_MS,
  getSavedLicenseCode,
  saveLicenseCode,
  getOrInitDemoStartTime,
  formatRemainingTime,
} from './utils/license';
import {
  ParsedSetData, StyleFileEntry, PerformanceFileEntry, SoundFileEntry, PadFileEntry, ExtraFileEntry, LoadProgressInfo,
  parseZipFile, parseDirectoryFiles, parseSetFiles, resolveStyleBundle, normalizeBankName
} from './utils/paParser';
import {
  audioEngine, FullStyleAuditionMeta, DEFAULT_AUDIO_SETTINGS
} from './utils/audioEngine';
import {
  KORG_MODELS, TARGET_BANKS_DEFAULT, SOUND_MAPPING_DICTIONARY,
  TARGET_SOUND_OPTIONS, TRANSLATIONS, getKorgModelSpec
} from './utils/korgData';
import {
  GaNivelatorView,
  GaDkTunerView,
  GaSampleManagerView,
  GaEventEditorView,
  GaDrumLabView,
} from './components/ProTools';

type SidebarView =
  | 'home'
  | 'transfer'
  | 'organizer'
  | 'compare'
  | 'normalizer'
  | 'dktuner'
  | 'samples'
  | 'event_editor'
  | 'drumlab';

interface RecentSetEntry {
  name: string;
  model: string;
  stylesCount: number;
  soundsCount: number;
  sizeMb: string;
  openedAt: string;
}

const RECENT_STORAGE_KEY = 'coceski_pa_recent_sets_v1';

// Helper to recursively read dropped directory entries from drag-and-drop with progress & huge PCM optimization
async function readDroppedDataTransfer(
  dataTransfer: DataTransfer,
  onProgress?: (info: LoadProgressInfo) => void
): Promise<{ filesMap: { [path: string]: ArrayBuffer }; rawSizesMap: { [path: string]: number }; fileRefsMap: { [path: string]: Blob }; rootName: string } | { zipFile: File }> {
  const items = Array.from(dataTransfer.items || []);
  const files = Array.from(dataTransfer.files || []);

  if (files.length === 1 && files[0].name.toLowerCase().endsWith('.zip')) {
    return { zipFile: files[0] };
  }

  const collectedFiles: { path: string; file: File }[] = [];
  let rootName = 'Dropped_SET';

  const collectEntry = async (entry: any, pathPrefix: string): Promise<void> => {
    if (entry.isFile) {
      const file: File = await new Promise((resolve, reject) => entry.file(resolve, reject));
      collectedFiles.push({ path: pathPrefix + file.name, file });
    } else if (entry.isDirectory) {
      if (pathPrefix === '') rootName = entry.name;
      const reader = entry.createReader();
      const readAllEntries = async (): Promise<any[]> => {
        const result: any[] = [];
        while (true) {
          const batch: any[] = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
          if (!batch || batch.length === 0) break;
          result.push(...batch);
        }
        return result;
      };
      const subEntries = await readAllEntries();
      for (const sub of subEntries) {
        await collectEntry(sub, `${pathPrefix}${entry.name}/`);
      }
    }
  };

  onProgress?.({ percent: 4, processed: 0, total: 100, currentFile: '', phase: 'Скенирање на папката...' });

  let usedEntries = false;
  for (const item of items) {
    const entry = (item as any).webkitGetAsEntry?.();
    if (entry) {
      usedEntries = true;
      await collectEntry(entry, '');
    }
  }

  if (!usedEntries) {
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const p = ((f as any).webkitRelativePath || f.name).replace(/\\/g, '/');
      if (i === 0) rootName = p.includes('/') ? p.split('/')[0] : f.name.replace(/\.[^/.]+$/, '');
      collectedFiles.push({ path: p, file: f });
    }
  }

  const filesMap: { [path: string]: ArrayBuffer } = {};
  const rawSizesMap: { [path: string]: number } = {};
  const fileRefsMap: { [path: string]: Blob } = {};
  const total = Math.max(1, collectedFiles.length);

  for (let i = 0; i < collectedFiles.length; i++) {
    const { path, file } = collectedFiles[i];
    const cleanPath = path.replace(/\\/g, '/');
    const isHugeBinary = file.size > 4 * 1024 * 1024;
    rawSizesMap[cleanPath] = file.size;
    fileRefsMap[cleanPath] = file;
    filesMap[cleanPath] = isHugeBinary
      ? await file.slice(0, 65536).arrayBuffer()
      : await file.arrayBuffer();

    if (i % 20 === 0 || i === collectedFiles.length - 1) {
      onProgress?.({
        percent: Math.min(98, Math.round(((i + 1) / total) * 95) + 4),
        processed: i + 1,
        total,
        currentFile: file.name,
        phase: 'Вчитување и бинарна анализа...',
      });
      await new Promise(r => setTimeout(r, 0));
    }
  }

  return { filesMap, rawSizesMap, fileRefsMap, rootName };
}

export default function App() {
  const [lang, setLang] = useState<'MK' | 'SRB' | 'EN'>('MK');
  const t = TRANSLATIONS[lang];

  const [activeView, setActiveView] = useState<SidebarView>('home');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  // Source Set (Left) & Target Set (Right)
  const [sourceSet, setSourceSet] = useState<ParsedSetData | null>(null);
  const [sourceModel, setSourceModel] = useState<string>('Pa5X');
  const [selectedSourceBank, setSelectedSourceBank] = useState<string>('ALL');
  const [sourceSearch, setSourceSearch] = useState<string>('');
  const [selectedSourceIds, setSelectedSourceIds] = useState<Set<string>>(new Set());

  const [targetSet, setTargetSet] = useState<ParsedSetData | null>(null);
  const [targetModel, setTargetModel] = useState<string>('Pa4X');
  const [targetRamVariantIdx, setTargetRamVariantIdx] = useState<number>(0);
  const [selectedTargetBank, setSelectedTargetBank] = useState<string>('User 1');
  const [targetSearch, setTargetSearch] = useState<string>('');
  const [targetSlotsByBank, setTargetSlotsByBank] = useState<{ [bank: string]: (StyleFileEntry | null)[] }>({});
  const [selectedTargetSlotRefs, setSelectedTargetSlotRefs] = useState<Set<string>>(new Set()); // `${bank}::${idx}`

  // Dual SET 2 editable Keyboard Sets, PCG Sounds, Samples, Pads, and Extra Folders
  const [targetPerformances, setTargetPerformances] = useState<(PerformanceFileEntry & { isTransferred?: boolean })[]>([]);
  const [targetPcgSounds, setTargetPcgSounds] = useState<(SoundFileEntry & { isTransferred?: boolean })[]>([]);
  const [targetSamples, setTargetSamples] = useState<(SoundFileEntry & { isTransferred?: boolean })[]>([]);
  const [targetPads, setTargetPads] = useState<(PadFileEntry & { isTransferred?: boolean })[]>([]);
  const [targetExtraFiles, setTargetExtraFiles] = useState<ExtraFileEntry[]>([]);
  const [selectedSourceKbsBank, setSelectedSourceKbsBank] = useState<string>('ALL');
  const [selectedTargetKbsBank, setSelectedTargetKbsBank] = useState<string>('ALL');
  const [selectedSourceKbsIds, setSelectedSourceKbsIds] = useState<Set<string>>(new Set());
  const [selectedTargetKbsIds, setSelectedTargetKbsIds] = useState<Set<string>>(new Set());
  const [selectedSourcePcgIds, setSelectedSourcePcgIds] = useState<Set<string>>(new Set());
  const [selectedTargetPcgIds, setSelectedTargetPcgIds] = useState<Set<string>>(new Set());
  const [selectedSourceSampleIds, setSelectedSourceSampleIds] = useState<Set<string>>(new Set());
  const [selectedTargetSampleIds, setSelectedTargetSampleIds] = useState<Set<string>>(new Set());
  const [draggedKbs, setDraggedKbs] = useState<PerformanceFileEntry | null>(null);
  const [draggedPcg, setDraggedPcg] = useState<SoundFileEntry | null>(null);
  const [draggedSample, setDraggedSample] = useState<SoundFileEntry | null>(null);

  // Active sub-tabs & counters in Transfer / Organizer
  const [centerTab, setCenterTab] = useState<'styles' | 'kbs' | 'pcg' | 'samples' | 'mapping'>('styles');
  const [organizerTab, setOrganizerTab] = useState<'styles' | 'kbs' | 'logs'>('styles');
  const [organizerSearch, setOrganizerSearch] = useState<string>('');
  const [organizerExtraPages, setOrganizerExtraPages] = useState<{ [bank: string]: number }>({});
  const [organizerSelectedIds, setOrganizerSelectedIds] = useState<Set<string>>(new Set());
  const [customBanks, setCustomBanks] = useState<string[]>([]);
  const [renamedCount, setRenamedCount] = useState<number>(0);
  const [movedCount, setMovedCount] = useState<number>(0);
  const [removedCount, setRemovedCount] = useState<number>(0);
  const [editsCount, setEditsCount] = useState<number>(0);
  const [showAboutProgram, setShowAboutProgram] = useState<boolean>(false);
  const [showBatchRenameModal, setShowBatchRenameModal] = useState<boolean>(false);
  const [showNewBankModal, setShowNewBankModal] = useState<boolean>(false);
  const [newBankDraft, setNewBankDraft] = useState<string>('');
  const [showToolsDropdown, setShowToolsDropdown] = useState<boolean>(false);
  const [showOrganizerInfo, setShowOrganizerInfo] = useState<boolean>(false);
  const [renamingBankName, setRenamingBankName] = useState<string | null>(null);
  const [bankRenameDraft, setBankRenameDraft] = useState<string>('');
  const [draggedOrgStyle, setDraggedOrgStyle] = useState<StyleFileEntry | null>(null);
  const [batchFind, setBatchFind] = useState<string>('');
  const [batchReplace, setBatchReplace] = useState<string>('');
  const [batchPrefix, setBatchPrefix] = useState<string>('');
  const [renamingStyleId, setRenamingStyleId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState<string>('');

  // Undo / Redo History for Organizer edits
  interface OrganizerSnapshot {
    styles: StyleFileEntry[];
    customBanks: string[];
    renamedCount: number;
    movedCount: number;
    removedCount: number;
    editsCount: number;
  }
  const [undoStack, setUndoStack] = useState<OrganizerSnapshot[]>([]);
  const [redoStack, setRedoStack] = useState<OrganizerSnapshot[]>([]);

  // Conversion Options
  const [optKeepTempo, setOptKeepTempo] = useState(true);
  const [optTranslateSounds, setOptTranslateSounds] = useState(true);
  const [optTranslateDrumKit, setOptTranslateDrumKit] = useState(true);
  const [optOverwrite, setOptOverwrite] = useState(false);
  const [optKeepOriginalNames, setOptKeepOriginalNames] = useState(true);
  const [optAutoCopySounds, setOptAutoCopySounds] = useState(true);
  const [optPreserveOriginalBanks, setOptPreserveOriginalBanks] = useState(true);

  // Sound Mapping Overrides
  const [soundMappingOverrides, setSoundMappingOverrides] = useState<{ [soundId: string]: string }>({});

  // Global UI state
  const [globalSearch, setGlobalSearch] = useState('');
  const [exportName, setExportName] = useState('Converted_Korg_Set');
  const [exportTargetScope, setExportTargetScope] = useState<'auto' | 'target' | 'source'>('auto');
  const [draggedStyle, setDraggedStyle] = useState<StyleFileEntry | null>(null);
  const [inspectStyle, setInspectStyle] = useState<StyleFileEntry | null>(null);
  const [showCompatModal, setShowCompatModal] = useState(false);
  const [showGuideModal, setShowGuideModal] = useState(false);
  const [showLicenseModal, setShowLicenseModal] = useState(false);
  const [showOfflineExeModal, setShowOfflineExeModal] = useState(false);
  const [showExportModelModal, setShowExportModelModal] = useState(false);
  const [pendingExportMode, setPendingExportMode] = useState<'zip' | 'real'>('zip');
  const [pendingExportScope, setPendingExportScope] = useState<'auto' | 'source' | 'target'>('auto');
  const [exportModelChoice, setExportModelChoice] = useState<string>('Pa4X');
  const [exportAdaptBanks, setExportAdaptBanks] = useState<boolean>(true);
  const [exportIncludePcm, setExportIncludePcm] = useState<boolean>(true);
  const [exportIncludeModelFolders, setExportIncludeModelFolders] = useState<boolean>(true);

  // Offline License & 10-Minute Demo State
  const [activatedLicense, setActivatedLicense] = useState<string | null>(() => getSavedLicenseCode());
  const [demoStartedAt] = useState<number>(() => getOrInitDemoStartTime());
  const [demoRemainingMs, setDemoRemainingMs] = useState<number>(() =>
    Math.max(0, DEMO_DURATION_MS - (Date.now() - demoStartedAt))
  );
  const [licenseInput, setLicenseInput] = useState('');
  const [licenseError, setLicenseError] = useState<string | null>(null);
  const [licensePromptReason, setLicensePromptReason] = useState<'save' | 'expired' | 'manual' | null>(null);
  const pendingExportRef = useRef<{ type: 'zip' | 'real'; scope?: 'auto' | 'source' | 'target' } | null>(null);
  const isDemoExpired = !activatedLicense && demoRemainingMs <= 0;

  const [statusBanner, setStatusBanner] = useState<{ type: 'info' | 'success' | 'error'; text: string } | null>(null);
  const [loadingProgress, setLoadingProgress] = useState<LoadProgressInfo | null>(null);
  const [conversionLogs, setConversionLogs] = useState<string[]>([]);

  // Live Full Style + Original Samples Audition Player state
  const [auditionMeta, setAuditionMeta] = useState<FullStyleAuditionMeta | null>(null);
  const [auditionStyleRef, setAuditionStyleRef] = useState<StyleFileEntry | null>(null);
  const [auditionPlaying, setAuditionPlaying] = useState<boolean>(false);
  const [auditionStep, setAuditionStep] = useState<number>(0);
  const [auditionStepsPerBar, setAuditionStepsPerBar] = useState<number>(16);
  const [auditionActiveChannels, setAuditionActiveChannels] = useState<number[]>([]);
  const [auditionChord, setAuditionChord] = useState<string>('Am');
  const [auditionSection, setAuditionSection] = useState<string>('Var 1');
  const [auditionTempo, setAuditionTempo] = useState<number>(126);
  const [auditionMutes, setAuditionMutes] = useState<{ [k: string]: boolean }>({
    drums: false, perc: false, bass: false, acc1: false, acc2: false, acc3: false,
  });
  const [playingSampleId, setPlayingSampleId] = useState<string | null>(null);

  const [recentSets, setRecentSets] = useState<RecentSetEntry[]>(() => {
    try {
      const saved = localStorage.getItem(RECENT_STORAGE_KEY);
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });

  // Refs for hidden file inputs
  const sourceFolderInputRef = useRef<HTMLInputElement>(null);
  const sourceZipInputRef = useRef<HTMLInputElement>(null);
  const targetFolderInputRef = useRef<HTMLInputElement>(null);
  const targetZipInputRef = useRef<HTMLInputElement>(null);
  const addFilesInputRef = useRef<HTMLInputElement>(null);
  const globalSearchRef = useRef<HTMLInputElement>(null);
  const lastExportBlobUrlRef = useRef<string | null>(null);

  useEffect(() => {
    audioEngine.applyAudioSettings(DEFAULT_AUDIO_SETTINGS);
    audioEngine.setOnStepDetailed((step, spb, channels) => {
      setAuditionStep(step);
      setAuditionStepsPerBar(spb);
      setAuditionActiveChannels(channels);
    });
    return () => {
      audioEngine.setOnStepDetailed(undefined);
      audioEngine.stopStyle();
      if (lastExportBlobUrlRef.current) {
        URL.revokeObjectURL(lastExportBlobUrlRef.current);
        lastExportBlobUrlRef.current = null;
      }
    };
  }, []);

  // Ctrl+K shortcut for global search
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        globalSearchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // 10-Minute Demo Countdown Timer
  useEffect(() => {
    if (activatedLicense) return;
    const tick = () => {
      const rem = Math.max(0, DEMO_DURATION_MS - (Date.now() - demoStartedAt));
      setDemoRemainingMs(rem);
      if (rem <= 0) {
        setLicensePromptReason(prev => prev || 'expired');
      }
    };
    tick();
    const timerId = window.setInterval(tick, 1000);
    return () => window.clearInterval(timerId);
  }, [activatedLicense, demoStartedAt]);

  const openLicensePrompt = (reason: 'save' | 'expired' | 'manual') => {
    setLicensePromptReason(reason);
    setLicenseError(null);
    setShowLicenseModal(true);
  };

  const handleActivateLicense = () => {
    const saved = saveLicenseCode(licenseInput);
    if (!saved) {
      setLicenseError('Невалиден License Code. Проверете го кодот и обидете се повторно.');
      return;
    }
    setActivatedLicense(saved);
    setLicenseError(null);
    setLicenseInput('');
    setShowLicenseModal(false);
    setLicensePromptReason(null);
    notify('success', `Лиценцата (${saved}) е успешно активирана! Сите функции и зачувување на сетови се отклучени.`);
    const pending = pendingExportRef.current;
    pendingExportRef.current = null;
    if (pending) {
      window.setTimeout(() => {
        if (pending.type === 'zip') {
          void handleExportZip(pending.scope);
        } else {
          void handleRealExportSet(pending.scope);
        }
      }, 80);
    }
  };

  const addLog = (msg: string) => {
    const ts = new Date().toLocaleTimeString();
    setConversionLogs(prev => [`[${ts}] ${msg}`, ...prev].slice(0, 200));
  };

  const notify = (type: 'info' | 'success' | 'error', text: string) => {
    setStatusBanner({ type, text });
    addLog(text);
  };

  const saveRecentSet = (data: ParsedSetData) => {
    const entry: RecentSetEntry = {
      name: data.setName,
      model: data.model,
      stylesCount: data.styles.length,
      soundsCount: data.sounds.length,
      sizeMb: ((data.pcmTotalBytes || data.totalBytes) / (1024 * 1024)).toFixed(1),
      openedAt: new Date().toLocaleString(),
    };
    const updated = [entry, ...recentSets.filter(r => r.name !== data.setName)].slice(0, 6);
    setRecentSets(updated);
    try {
      localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(updated));
    } catch {
      // ignore storage quota errors
    }
  };

  // Push Undo snapshot before Organizer mutation
  const pushUndoSnapshot = () => {
    if (!sourceSet) return;
    setUndoStack(prev => [
      ...prev.slice(-19),
      {
        styles: sourceSet.styles,
        customBanks,
        renamedCount,
        movedCount,
        removedCount,
        editsCount,
      },
    ]);
    setRedoStack([]);
  };

  const handleUndo = () => {
    if (!sourceSet || undoStack.length === 0) return;
    const prevSnap = undoStack[undoStack.length - 1];
    const currentSnap: OrganizerSnapshot = {
      styles: sourceSet.styles,
      customBanks,
      renamedCount,
      movedCount,
      removedCount,
      editsCount,
    };
    setRedoStack(prev => [...prev, currentSnap]);
    setUndoStack(prev => prev.slice(0, -1));
    setSourceSet(prev => (prev ? { ...prev, styles: prevSnap.styles } : null));
    setCustomBanks(prevSnap.customBanks);
    setRenamedCount(prevSnap.renamedCount);
    setMovedCount(prevSnap.movedCount);
    setRemovedCount(prevSnap.removedCount);
    setEditsCount(prevSnap.editsCount);
    notify('info', 'Вратен претходен чекор (Undo).');
  };

  const handleRedo = () => {
    if (!sourceSet || redoStack.length === 0) return;
    const nextSnap = redoStack[redoStack.length - 1];
    const currentSnap: OrganizerSnapshot = {
      styles: sourceSet.styles,
      customBanks,
      renamedCount,
      movedCount,
      removedCount,
      editsCount,
    };
    setUndoStack(prev => [...prev, currentSnap]);
    setRedoStack(prev => prev.slice(0, -1));
    setSourceSet(prev => (prev ? { ...prev, styles: nextSnap.styles } : null));
    setCustomBanks(nextSnap.customBanks);
    setRenamedCount(nextSnap.renamedCount);
    setMovedCount(nextSnap.movedCount);
    setRemovedCount(nextSnap.removedCount);
    setEditsCount(nextSnap.editsCount);
    notify('info', 'Повторен чекор (Redo).');
  };

  // Populate Target slots + Keyboard Sets + PCG + Samples when loading SET 2
  const populateTargetFromParsed = (data: ParsedSetData) => {
    const slotsMap: { [bank: string]: (StyleFileEntry | null)[] } = {};
    TARGET_BANKS_DEFAULT.forEach(b => {
      slotsMap[b] = Array(48).fill(null);
    });

    data.styles.forEach(st => {
      const bank = mapSourceBankToTarget(st.bankName) || 'User 1';
      if (!slotsMap[bank]) {
        slotsMap[bank] = Array(48).fill(null);
      }
      const emptyIdx = slotsMap[bank].findIndex(x => x === null);
      const cloned: StyleFileEntry = { ...st, bankName: bank };
      if (emptyIdx >= 0) {
        slotsMap[bank][emptyIdx] = cloned;
      } else {
        slotsMap[bank].push(cloned);
      }
    });

    const pcgList = data.sounds.filter(s => s.type === 'PCG Sound Bank');
    const smpList = data.sounds.filter(s => s.type !== 'PCG Sound Bank');

    setTargetSet(data);
    setTargetModel(data.model || targetModel);
    setTargetSlotsByBank(slotsMap);
    setTargetPerformances(data.performances.map(p => ({ ...p })));
    setTargetPcgSounds(pcgList.map(s => ({ ...s })));
    setTargetSamples(smpList.map(s => ({ ...s })));
    setTargetPads((data.pads || []).map(p => ({ ...p })));
    setTargetExtraFiles((data.extraFiles || []).map(e => ({ ...e })));
    setSelectedTargetKbsBank('ALL');
    setSelectedTargetKbsIds(new Set());
    setSelectedTargetPcgIds(new Set());
    setSelectedTargetSampleIds(new Set());
    const firstNonEmpty = Object.keys(slotsMap).find(k => slotsMap[k].some(Boolean)) || 'User 1';
    setSelectedTargetBank(firstNonEmpty);
  };

  // Update style metadata from Event Editor / Nivelator / Organizer
  const handleUpdateStyleMeta = (styleId: string, patch: Partial<StyleFileEntry>) => {
    pushUndoSnapshot();
    setSourceSet(prev => {
      if (!prev) return null;
      return {
        ...prev,
        styles: prev.styles.map(s => (s.id === styleId ? { ...s, ...patch } : s)),
      };
    });
    setEditsCount(c => c + 1);
  };

  // Apply DrumKit from DrumLab directly to Target Set
  const handleApplyKitToTarget = (style: StyleFileEntry, kitLabel: string) => {
    const tagged: StyleFileEntry = {
      ...style,
      elements: Array.from(new Set([...style.elements, `DK:${kitLabel}`])),
    };
    transferStylesIntoTarget([tagged], selectedTargetBank);
  };

  // Load Source SET from FileList or File[] (folder or zip) — opens straight into Organizer (Распоредување)
  const handleLoadSourceFiles = async (filesInput: FileList | File[] | null) => {
    if (!filesInput) return;
    const files = Array.from(filesInput);
    if (files.length === 0) return;

    try {
      setLoadingProgress({
        percent: 2,
        processed: 0,
        total: files.length,
        currentFile: files[0].name,
        phase: 'Подготовка за вчитување на сет...',
      });
      await new Promise(r => setTimeout(r, 0));

      const data = files.length === 1 && files[0].name.toLowerCase().endsWith('.zip')
        ? await parseZipFile(files[0], undefined, info => setLoadingProgress(info))
        : await parseDirectoryFiles(files, undefined, info => setLoadingProgress(info));

    setSourceSet(data);
    setSourceModel(data.detectedModelHint || 'Pa4X');
    if (data.detectedModelHint) {
      setTargetModel(prev => (targetSet ? prev : data.detectedModelHint));
    }
    setSelectedSourceBank('ALL');
      setSourceSearch('');
      setOrganizerSearch('');
      setGlobalSearch('');
      setOrganizerTab(data.styles.length === 0 && data.performances.length > 0 ? 'kbs' : 'styles');
      setSelectedSourceIds(new Set());
      setOrganizerSelectedIds(new Set());
      setOrganizerExtraPages({});
      setCustomBanks([]);
      setUndoStack([]);
      setRedoStack([]);
      setRenamedCount(0);
      setMovedCount(0);
      setRemovedCount(0);
      setEditsCount(0);
      setExportName(`${data.setName} подредено`);
      saveRecentSet(data);
      if (activeView !== 'transfer') setActiveView('organizer');

      if (data.styles.length === 0) {
        notify('info', `Вчитан сет "${data.setName}" · Препознаен: Korg ${data.detectedModelHint} (${data.detectedFolders.length} папки) · ${data.performances.length} Keyboard Set-ови, ${data.sounds.length} звуци.`);
      } else {
        notify('success', `Вчитан сет "${data.setName}" · Автоматски препознаен: Korg ${data.detectedModelHint} (${data.detectedFolders.length} папки · ${data.styles.length} ритми, ${data.performances.length} KBS, ${data.sounds.length} звуци).`);
      }
      await new Promise(r => setTimeout(r, 180));
    } catch (err: any) {
      notify('error', `Грешка при вчитување на сет: ${err.message}`);
    } finally {
      setLoadingProgress(null);
    }
  };

  // Load Target SET from FileList or File[] (folder or zip)
  const handleLoadTargetFiles = async (filesInput: FileList | File[] | null) => {
    if (!filesInput) return;
    const files = Array.from(filesInput);
    if (files.length === 0) return;

    try {
      setLoadingProgress({
        percent: 2,
        processed: 0,
        total: files.length,
        currentFile: files[0].name,
        phase: 'Вчитување и препознавање на целен сет...',
      });
      await new Promise(r => setTimeout(r, 0));

      const data = files.length === 1 && files[0].name.toLowerCase().endsWith('.zip')
        ? await parseZipFile(files[0], undefined, info => setLoadingProgress(info))
        : await parseDirectoryFiles(files, undefined, info => setLoadingProgress(info));

      populateTargetFromParsed(data);
      setExportName(`${data.setName}_Converted`);
      if (activeView !== 'transfer') setActiveView('transfer');
      notify('success', `Вчитан SET 2 "${data.setName}" (препознаен: Korg ${data.detectedModelHint} · ${data.detectedFolders.length} папки): ${data.styles.length} ритми, ${data.performances.length} Keyboard Set-ови, ${data.sounds.length} звуци/семплови.`);
      await new Promise(r => setTimeout(r, 180));
    } catch (err: any) {
      notify('error', `Грешка при вчитување на целен сет: ${err.message}`);
    } finally {
      setLoadingProgress(null);
    }
  };

  // Append extra .STY / .SET / .ZIP into Target Set ("Додај во мојот сет")
  const handleAppendToTarget = async (filesInput: FileList | File[] | null) => {
    if (!filesInput) return;
    const files = Array.from(filesInput);
    if (files.length === 0) return;

    try {
      setLoadingProgress({
        percent: 2,
        processed: 0,
        total: files.length,
        currentFile: files[0].name,
        phase: 'Додавање ритми во целниот сет...',
      });
      await new Promise(r => setTimeout(r, 0));

      const data = files.length === 1 && files[0].name.toLowerCase().endsWith('.zip')
        ? await parseZipFile(files[0], targetModel, info => setLoadingProgress(info))
        : await parseDirectoryFiles(files, targetModel, info => setLoadingProgress(info));

      // Transfer styles along with ALL linked sounds/samples/KBS/pads resolved from the appended set `data`
      const fallbackBank = selectedTargetBank === 'ALL_TARGET' ? 'User 1' : selectedTargetBank;
      setTargetSlotsByBank(prev => {
        const next = { ...prev };
        data.styles.forEach((st, idx) => {
          const destBank = (optPreserveOriginalBanks || selectedTargetBank === 'ALL_TARGET')
            ? (mapSourceBankToTarget(st.bankName) || fallbackBank)
            : fallbackBank;
          if (!next[destBank]) next[destBank] = Array(48).fill(null);
          const bankArr = [...next[destBank]];
          const b = resolveStyleBundle(st, data);
          const adapted: StyleFileEntry = {
            ...st,
            id: `${st.id}_app_${Date.now()}_${idx}`,
            bankName: destBank,
            bundledSummary: {
              kbsNames: b.kbs.map(k => k.name),
              pcgNames: b.pcg.map(p => p.fileName),
              sampleNames: b.samples.map(s => s.fileName),
              samplesBytes: b.samplesBytes,
              settingsText: b.settingsText,
            },
          };
          const emptyIdx = bankArr.findIndex(x => x === null);
          if (emptyIdx >= 0) bankArr[emptyIdx] = adapted;
          else bankArr.push(adapted);
          next[destBank] = bankArr;
        });
        return next;
      });
      if (optAutoCopySounds) {
        if (data.performances.length > 0) transferKbsIntoTarget(data.performances);
        const appendPcg = data.sounds.filter(s => s.type === 'PCG Sound Bank');
        const appendSamples = data.sounds.filter(s => s.type !== 'PCG Sound Bank');
        if (appendPcg.length > 0) {
          setTargetPcgSounds(prev => {
            const map = new Map(prev.map(x => [(x.relativePath || x.fileName).toLowerCase(), x]));
            appendPcg.forEach(item => {
              const key = (item.relativePath || item.fileName).toLowerCase();
              if (optOverwrite || !map.has(key)) map.set(key, { ...item, isTransferred: true });
            });
            return Array.from(map.values());
          });
        }
        if (appendSamples.length > 0) {
          setTargetSamples(prev => {
            const map = new Map(prev.map(x => [(x.relativePath || x.fileName).toLowerCase(), x]));
            appendSamples.forEach(item => {
              const key = (item.relativePath || item.fileName).toLowerCase();
              if (optOverwrite || !map.has(key)) map.set(key, { ...item, isTransferred: true });
            });
            return Array.from(map.values());
          });
        }
        if (data.pads.length > 0) {
          setTargetPads(prev => {
            const map = new Map(prev.map(x => [(x.relativePath || x.fileName).toLowerCase(), x]));
            data.pads.forEach(item => {
              const key = (item.relativePath || item.fileName).toLowerCase();
              if (optOverwrite || !map.has(key)) map.set(key, { ...item, isTransferred: true });
            });
            return Array.from(map.values());
          });
        }
      }
      setActiveView('transfer');
      notify('success', `Додадени ${data.styles.length} ритми, ${data.performances.length} KBS и ${data.sounds.length} звуци/семплови од "${data.setName}" во SET 2.`);
      await new Promise(r => setTimeout(r, 180));
    } catch (err: any) {
      notify('error', `Грешка при додавање: ${err.message}`);
    } finally {
      setLoadingProgress(null);
    }
  };

  // Drop a whole .SET folder or .ZIP file onto Left or Right panel
  const handlePanelFileDrop = async (e: React.DragEvent, side: 'left' | 'right') => {
    e.preventDefault();
    if (draggedStyle || draggedKbs || draggedPcg || draggedSample) return; // Ignore internal asset drags
    if (!e.dataTransfer.files?.length && !e.dataTransfer.items?.length) return;
    try {
      setLoadingProgress({
        percent: 2,
        processed: 0,
        total: Math.max(1, e.dataTransfer.files?.length || e.dataTransfer.items?.length || 1),
        currentFile: '',
        phase: 'Вчитување преку Drag & Drop...',
      });
      await new Promise(r => setTimeout(r, 0));

      const result = await readDroppedDataTransfer(e.dataTransfer, info => setLoadingProgress(info));
      let data: ParsedSetData;
      if ('zipFile' in result) {
        data = await parseZipFile(result.zipFile, side === 'right' ? targetModel : undefined, info => setLoadingProgress(info));
      } else {
        data = parseSetFiles(result.filesMap, result.rootName, side === 'right' ? targetModel : undefined, result.rawSizesMap, result.fileRefsMap);
        setLoadingProgress({ percent: 100, processed: data.rawFilesCount, total: Math.max(1, data.rawFilesCount), currentFile: data.setName, phase: 'Завршено!' });
      }
      if (data.rawFilesCount === 0) return;

      if (side === 'left') {
        setSourceSet(data);
        setSourceModel(data.detectedModelHint || 'Pa4X');
        setSelectedSourceBank('ALL');
        setSourceSearch('');
        setOrganizerSearch('');
        setGlobalSearch('');
        setOrganizerTab(data.styles.length === 0 && data.performances.length > 0 ? 'kbs' : 'styles');
        setSelectedSourceIds(new Set());
        setSelectedSourceKbsIds(new Set());
        setSelectedSourcePcgIds(new Set());
        setSelectedSourceSampleIds(new Set());
        setOrganizerSelectedIds(new Set());
        setOrganizerExtraPages({});
        setCustomBanks([]);
        setUndoStack([]);
        setRedoStack([]);
        setRenamedCount(0);
        setMovedCount(0);
        setRemovedCount(0);
        setEditsCount(0);
        setExportName(`${data.setName} подредено`);
        saveRecentSet(data);
        if (activeView !== 'transfer') setActiveView('organizer');
        notify('success', `Вчитан SET 1 "${data.setName}": ${data.styles.length} ритми во ${data.banks.length} банки.`);
      } else {
        populateTargetFromParsed(data);
        if (activeView !== 'transfer') setActiveView('transfer');
        notify('success', `Вчитан SET 2 "${data.setName}": ${data.styles.length} ритми, ${data.performances.length} Keyboard Set-ови, ${data.sounds.length} звуци/семплови.`);
      }
      await new Promise(r => setTimeout(r, 180));
    } catch (err: any) {
      notify('error', `Грешка при drop вчитување: ${err.message}`);
    } finally {
      setLoadingProgress(null);
    }
  };

  // Current Target RAM Spec
  const currentTargetModelSpec = useMemo(
    () => KORG_MODELS.find(m => m.id === targetModel) || KORG_MODELS[2],
    [targetModel]
  );
  const currentTargetRamLimitMb = useMemo(() => {
    const variant = currentTargetModelSpec.ramVariants[targetRamVariantIdx] || currentTargetModelSpec.ramVariants[0];
    return variant ? variant.ramMb : currentTargetModelSpec.ramMb;
  }, [currentTargetModelSpec, targetRamVariantIdx]);

  // Compute Target RAM & Sample Usage dynamically
  const targetAllTransferredStyles = useMemo(() => {
    const list: { bank: string; slotIdx: number; style: StyleFileEntry }[] = [];
    Object.entries(targetSlotsByBank).forEach(([bank, slots]) => {
      slots.forEach((st, idx) => {
        if (st) list.push({ bank, slotIdx: idx, style: st });
      });
    });
    return list;
  }, [targetSlotsByBank]);

  const targetRamUsedMb = useMemo(() => {
    const styleBytes = targetAllTransferredStyles.reduce((acc, item) => acc + item.style.fileSize, 0);
    const samplesBytes = targetSamples.reduce((acc, s) => acc + s.fileSize, 0);
    const pcgBytes = targetPcgSounds.reduce((acc, s) => acc + s.fileSize, 0);
    const perfBytes = targetPerformances.reduce((acc, p) => acc + p.fileSize, 0);
    const padBytes = targetPads.reduce((acc, p) => acc + p.fileSize, 0);
    const extraBytes = targetExtraFiles.reduce((acc, e) => acc + e.fileSize, 0);
    return (styleBytes + samplesBytes + pcgBytes + perfBytes + padBytes + extraBytes) / (1024 * 1024);
  }, [targetAllTransferredStyles, targetSamples, targetPcgSounds, targetPerformances, targetPads, targetExtraFiles]);

  const sourceSizeMb = useMemo(() => {
    if (!sourceSet) return 0;
    return (sourceSet.totalBytes > 0 ? sourceSet.totalBytes : sourceSet.pcmTotalBytes) / (1024 * 1024);
  }, [sourceSet]);

  const isTargetRamExceeded = currentTargetRamLimitMb > 0 && targetRamUsedMb > currentTargetRamLimitMb;

  // Transfer styles + ALL linked Samples, PCG Sounds, Keyboard Sets, Pads & Settings directly into SET 2 (GA Studio workflow)
  const transferStylesIntoTarget = (
    stylesToMove: StyleFileEntry[],
    destBank: string,
    targetSlotIdx?: number,
    forceSpecificBank: boolean = false
  ) => {
    if (stylesToMove.length === 0) return;

    const bundledKbsMap = new Map<string, PerformanceFileEntry>();
    const bundledPcgMap = new Map<string, SoundFileEntry>();
    const bundledSampleMap = new Map<string, SoundFileEntry>();
    const bundledPadMap = new Map<string, PadFileEntry>();
    const perStyleBundles = new Map<string, ReturnType<typeof resolveStyleBundle>>();

    stylesToMove.forEach(srcStyle => {
      const bundle = resolveStyleBundle(srcStyle, sourceSet);
      perStyleBundles.set(srcStyle.id, bundle);
      if (optAutoCopySounds) {
        bundle.kbs.forEach(k => bundledKbsMap.set((k.relativePath || k.fileName).toLowerCase(), k));
        bundle.pcg.forEach(p => bundledPcgMap.set((p.relativePath || p.fileName).toLowerCase(), p));
        bundle.samples.forEach(s => bundledSampleMap.set((s.relativePath || s.fileName).toLowerCase(), s));
        bundle.pads.forEach(pad => bundledPadMap.set((pad.relativePath || pad.fileName).toLowerCase(), pad));
      }
    });

    const existingPcgKeys = new Set(targetPcgSounds.map(p => (p.relativePath || p.fileName).toLowerCase()));
    const existingSampleKeys = new Set(targetSamples.map(s => (s.relativePath || s.fileName).toLowerCase()));
    const existingPadKeys = new Set(targetPads.map(p => (p.relativePath || p.fileName).toLowerCase()));
    const newPcgItems = Array.from(bundledPcgMap.values()).filter(p => optOverwrite || !existingPcgKeys.has((p.relativePath || p.fileName).toLowerCase()));
    const newSampleItems = Array.from(bundledSampleMap.values()).filter(s => optOverwrite || !existingSampleKeys.has((s.relativePath || s.fileName).toLowerCase()));
    const newKbsItems = Array.from(bundledKbsMap.values());
    const newPadItems = Array.from(bundledPadMap.values()).filter(p => optOverwrite || !existingPadKeys.has((p.relativePath || p.fileName).toLowerCase()));

    const addedBytes =
      stylesToMove.reduce((acc, s) => acc + s.fileSize, 0) +
      newPcgItems.reduce((acc, p) => acc + p.fileSize, 0) +
      newSampleItems.reduce((acc, s) => acc + s.fileSize, 0) +
      newPadItems.reduce((acc, p) => acc + p.fileSize, 0);

    const projectedMb = targetRamUsedMb + addedBytes / (1024 * 1024);
    const ramOverLimit = currentTargetRamLimitMb > 0 && projectedMb > currentTargetRamLimitMb;

    const fallbackDestBank = destBank === 'ALL_TARGET' ? 'User 1' : destBank;
    const preserveSourceBank = targetSlotIdx === undefined && !forceSpecificBank && (optPreserveOriginalBanks || destBank === 'ALL_TARGET');
    const touchedBanks = new Set<string>();

    setTargetSlotsByBank(prev => {
      const next = { ...prev };

      stylesToMove.forEach((srcStyle, i) => {
        const effectiveDestBank = preserveSourceBank
          ? (mapSourceBankToTarget(srcStyle.bankName) || fallbackDestBank)
          : fallbackDestBank;
        touchedBanks.add(effectiveDestBank);

        if (!next[effectiveDestBank]) next[effectiveDestBank] = Array(48).fill(null);
        const bankArr = [...next[effectiveDestBank]];

        const b = perStyleBundles.get(srcStyle.id);
        const adaptedStyle: StyleFileEntry = {
          ...srcStyle,
          id: `${srcStyle.id}_t_${Date.now()}_${i}`,
          bankName: effectiveDestBank,
          name: optKeepOriginalNames ? srcStyle.name : `${srcStyle.name}_${targetModel}`,
          tempo: optKeepTempo ? srcStyle.tempo : (srcStyle.tempo || 120),
          bundledSummary: b ? {
            kbsNames: b.kbs.map(k => k.name),
            pcgNames: b.pcg.map(p => p.fileName),
            sampleNames: b.samples.map(s => s.fileName),
            samplesBytes: b.samplesBytes,
            settingsText: b.settingsText,
          } : undefined,
        };

        const existingIdx = bankArr.findIndex(s => s && s.name === adaptedStyle.name);
        if (existingIdx >= 0 && !optOverwrite) {
          addLog(`Прескокнат "${adaptedStyle.name}" (веќе постои во ${effectiveDestBank}, Overwrite е исклучен).`);
          return;
        }

        if (targetSlotIdx !== undefined && i === 0) {
          bankArr[targetSlotIdx] = adaptedStyle;
        } else if (existingIdx >= 0 && optOverwrite) {
          bankArr[existingIdx] = adaptedStyle;
        } else {
          const emptyIdx = bankArr.findIndex(x => x === null);
          if (emptyIdx >= 0) {
            bankArr[emptyIdx] = adaptedStyle;
          } else {
            bankArr.push(adaptedStyle);
          }
        }
        next[effectiveDestBank] = bankArr;
      });

      return next;
    });

    // Automatically push linked Keyboard Sets, PCG Sounds, Samples, and Pads into SET 2
    if (optAutoCopySounds) {
      if (newKbsItems.length > 0) {
        setTargetPerformances(prev => {
          const next = [...prev];
          newKbsItems.forEach((item, idx) => {
            const existIdx = next.findIndex(p => p.name.toLowerCase() === item.name.toLowerCase() && p.bankName === item.bankName);
            const cloned = { ...item, id: `${item.id}_stb_${Date.now()}_${idx}`, isTransferred: true };
            if (existIdx >= 0 && !optOverwrite) return;
            if (existIdx >= 0 && optOverwrite) next[existIdx] = cloned;
            else next.push(cloned);
          });
          return next;
        });
      }
      if (newPcgItems.length > 0) {
        setTargetPcgSounds(prev => {
          const next = [...prev];
          newPcgItems.forEach((item, idx) => {
            const key = (item.relativePath || item.fileName).toLowerCase();
            const existIdx = next.findIndex(s => (s.relativePath || s.fileName).toLowerCase() === key);
            const cloned = { ...item, id: `${item.id}_stb_${Date.now()}_${idx}`, isTransferred: true };
            if (existIdx >= 0 && !optOverwrite) return;
            if (existIdx >= 0 && optOverwrite) next[existIdx] = cloned;
            else next.push(cloned);
          });
          return next;
        });
      }
      if (newSampleItems.length > 0) {
        setTargetSamples(prev => {
          const next = [...prev];
          newSampleItems.forEach((item, idx) => {
            const key = (item.relativePath || item.fileName).toLowerCase();
            const existIdx = next.findIndex(s => (s.relativePath || s.fileName).toLowerCase() === key);
            const cloned = { ...item, id: `${item.id}_stb_${Date.now()}_${idx}`, isTransferred: true };
            if (existIdx >= 0 && !optOverwrite) return;
            if (existIdx >= 0 && optOverwrite) next[existIdx] = cloned;
            else next.push(cloned);
          });
          return next;
        });
      }
      if (newPadItems.length > 0) {
        setTargetPads(prev => {
          const next = [...prev];
          newPadItems.forEach((item, idx) => {
            const key = (item.relativePath || item.fileName).toLowerCase();
            const existIdx = next.findIndex(p => (p.relativePath || p.fileName).toLowerCase() === key);
            const cloned = { ...item, id: `${item.id}_stb_${Date.now()}_${idx}`, isTransferred: true };
            if (existIdx >= 0 && !optOverwrite) return;
            if (existIdx >= 0 && optOverwrite) next[existIdx] = cloned;
            else next.push(cloned);
          });
          return next;
        });
      }
    }

    setMovedCount(c => c + stylesToMove.length);
    const extras: string[] = [];
    if (optAutoCopySounds) {
      if (newKbsItems.length > 0) extras.push(`${newKbsItems.length} Keyboard Set`);
      if (newPcgItems.length > 0) extras.push(`${newPcgItems.length} PCG`);
      if (newSampleItems.length > 0) extras.push(`${newSampleItems.length} семплови`);
      if (newPadItems.length > 0) extras.push(`${newPadItems.length} PAD`);
    }
    const extraSuffix = extras.length > 0 ? ` + поврзани (${extras.join(', ')})` : '';
    const ramWarn = ramOverLimit ? ` (Внимание: вкупно ${projectedMb.toFixed(1)} MB надминува ${currentTargetRamLimitMb} MB RAM лимит за ${targetModel})` : '';
    const bankSummary = preserveSourceBank
      ? (touchedBanks.size > 1 ? `${touchedBanks.size} оригинални банки (1:1)` : (Array.from(touchedBanks)[0] || fallbackDestBank))
      : fallbackDestBank;
    notify(
      ramOverLimit ? 'info' : 'success',
      `Пренесени ${stylesToMove.length} стил(ови) со сите подесувања (Tempo/Tracks/STS)${extraSuffix} во ${bankSummary}!${ramWarn}`
    );
  };

  // Drag & Drop Style onto a specific slot in Right Panel
  const handleDropStyleOnSlot = (e: React.DragEvent, slotIdx: number) => {
    e.preventDefault();
    e.stopPropagation();
    if (!draggedStyle) return;
    transferStylesIntoTarget([draggedStyle], selectedTargetBank, slotIdx, true);
    setDraggedStyle(null);
  };

  // Full Style + Original Samples Audition handlers
  const handleAuditionStyle = async (style: StyleFileEntry, origin: 'SET 1' | 'SET 2') => {
    void audioEngine.ensureRunning();
    if (auditionPlaying && auditionStyleRef?.id === style.id) {
      audioEngine.stopStyle();
      setAuditionPlaying(false);
      return;
    }

    const activeSetData = origin === 'SET 1' ? sourceSet : targetSet;
    const bundle = resolveStyleBundle(style, activeSetData);
    const allSetSounds = origin === 'SET 1'
      ? (sourceSet?.sounds || [])
      : [...targetPcgSounds, ...targetSamples, ...(targetSet?.sounds || [])];

    const meta = await audioEngine.startFullStyle({
      style,
      origin,
      bundle,
      allSetSounds,
      section: auditionSection,
      chord: auditionChord,
    });

    setAuditionStyleRef(style);
    setAuditionMeta(meta);
    setAuditionTempo(meta.tempo);
    setAuditionSection(meta.section);
    setAuditionStepsPerBar(meta.stepsPerBar);
    setAuditionPlaying(true);

    notify(
      'info',
      meta.activeSampleCount > 0
        ? `Свири "${style.name}" (${meta.tempo} BPM, ${meta.timeSignature}) со ${meta.activeSampleCount} оригинални семплови од ${origin}.`
        : `Свири "${style.name}" (${meta.tempo} BPM, ${meta.timeSignature}) преку виртуелен Korg Pa аранжер.`
    );
  };

  const handleStopAudition = () => {
    audioEngine.stopStyle();
    setAuditionPlaying(false);
  };

  const handlePreviewSample = async (entry: SoundFileEntry) => {
    void audioEngine.ensureRunning();
    setPlayingSampleId(entry.id);
    const res = await audioEngine.previewSingleSample(entry);
    if (!res.ok) {
      notify('error', `Не може да се декодира PCM аудио од "${entry.fileName}" (можеби е заклучен/криптиран формат).`);
      setPlayingSampleId(null);
    } else {
      notify('info', `Семпл "${entry.fileName}": ${res.sampleRate} Hz · ${res.durationSec.toFixed(2)}s`);
      window.setTimeout(() => {
        setPlayingSampleId(prev => (prev === entry.id ? null : prev));
      }, Math.min(2800, Math.max(450, res.durationSec * 1000)));
    }
  };

  const handleToggleAuditionMute = (trackKey: string) => {
    const next = !auditionMutes[trackKey];
    setAuditionMutes(prev => ({ ...prev, [trackKey]: next }));
    audioEngine.setTrackMute(trackKey, next);
  };

  const renderAuditionDeck = () => {
    if (!auditionMeta || !auditionStyleRef) {
      return (
        <div className="mx-5 mt-3 px-4 py-2 bg-[#0c0f22]/90 border border-[#262e57] rounded-xl flex items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2 text-slate-300">
            <Volume2 className="w-4 h-4 text-[#8b7cff] shrink-0" />
            <span>
              Кликнете <strong className="text-[#8b7cff]">▶ Слушни</strong> на било кој стил во <strong>SET 1</strong> или <strong>SET 2</strong> за да го чуете комплет со оригиналните семплови, варијации и акорди пред префрлање.
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {sourceSet && sourceSet.styles.length > 0 && (
              <button
                onClick={() => handleAuditionStyle(sourceSet.styles[0], 'SET 1')}
                className="px-3 py-1 bg-[#6d4aff]/20 hover:bg-[#6d4aff] text-[#8b7cff] hover:text-white border border-[#6d4aff]/40 rounded-lg font-bold text-[11px] flex items-center gap-1.5 transition-colors"
              >
                <Play className="w-3 h-3" /> Слушни прв ритам
              </button>
            )}
          </div>
        </div>
      );
    }

    return (
      <div className="mx-5 mt-3 p-3.5 bg-gradient-to-r from-[#0c0f22] via-[#12162e] to-[#0c0f22] border border-[#22d3ee]/40 rounded-2xl shadow-xl flex flex-col gap-2.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              onClick={() => handleAuditionStyle(auditionStyleRef, auditionMeta.origin)}
              className={`w-9 h-9 rounded-xl flex items-center justify-center font-bold shadow shrink-0 transition-colors ${
                auditionPlaying
                  ? 'bg-rose-600 hover:bg-rose-500 text-white'
                  : 'bg-[#0ea5e9] hover:bg-[#0284c7] text-white'
              }`}
              title={auditionPlaying ? 'Стопирај' : 'Пушти'}
            >
              {auditionPlaying ? <Square className="w-4 h-4" /> : <Play className="w-4 h-4 ml-0.5" />}
            </button>

            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className={`text-[9px] font-mono font-bold px-1.5 py-0.5 rounded ${
                  auditionMeta.origin === 'SET 1' ? 'bg-[#6d4aff]/20 text-[#8b7cff]' : 'bg-[#22d3ee]/20 text-[#22d3ee]'
                }`}>
                  {auditionMeta.origin}
                </span>
                <span className="font-black text-white text-sm truncate">{auditionMeta.styleName}</span>
                <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-[#0c0f22] border border-[#262e57] text-[#22d3ee]">
                  {auditionMeta.timeSignature} · {auditionTempo} BPM
                </span>
                <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-[#0c0f22] border border-[#262e57] text-[#8b7cff]">
                  {auditionMeta.activeSampleCount > 0
                    ? `Оригинални семплови: ${auditionMeta.activeSampleCount}`
                    : 'Pa Аранжер (нема .KSF/.PCM семпл)'}
                </span>
                {auditionMeta.hasRealMidi && (
                  <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-[#22d3ee]/15 text-[#22d3ee]">
                    SMF MIDI Декодирано
                  </span>
                )}
              </div>
              {auditionMeta.loadedOriginalSamples.length > 0 && (
                <div className="text-[10px] font-mono text-slate-400 truncate max-w-2xl mt-0.5">
                  Семплови: {auditionMeta.loadedOriginalSamples.slice(0, 6).join(', ')}
                  {auditionMeta.loadedOriginalSamples.length > 6 ? ` (+${auditionMeta.loadedOriginalSamples.length - 6})` : ''}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <div className="flex items-center gap-1.5 bg-[#0c0f22] border border-[#262e57] rounded-lg px-2 py-1">
              <span className="text-[10px] font-mono text-slate-400">BPM</span>
              <input
                type="range"
                min={55}
                max={215}
                value={auditionTempo}
                onChange={e => {
                  const v = Number(e.target.value);
                  setAuditionTempo(v);
                  audioEngine.setTempo(v);
                }}
                className="w-20 accent-[#6d4aff]"
              />
              <span className="text-[11px] font-mono font-bold text-[#8b7cff] w-7">{auditionTempo}</span>
            </div>

            {auditionMeta.origin === 'SET 1' && (
              <button
                onClick={() => transferStylesIntoTarget([auditionStyleRef], selectedTargetBank)}
                className="px-3 py-1.5 rounded-xl bg-[#0ea5e9] hover:bg-[#0284c7] text-white font-bold text-[11px] flex items-center gap-1.5 shadow shrink-0"
              >
                <ArrowRight className="w-3.5 h-3.5" /> Префрли комплет во SET 2
              </button>
            )}

            <button
              onClick={() => {
                handleStopAudition();
                setAuditionMeta(null);
              }}
              className="p-1.5 rounded-lg bg-[#0c0f22] text-slate-400 hover:text-white border border-[#262e57]"
              title="Затвори плеер"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* ROW 2: SECTIONS + CHORDS + BEAT STEP BAR + TRACK MUTES */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#262e57]/80 pt-2">
          <div className="flex items-center gap-1 flex-wrap">
            {['Intro 1', 'Var 1', 'Var 2', 'Var 3', 'Var 4', 'Fill 1', 'Ending 1'].map(sec => (
              <button
                key={sec}
                onClick={() => {
                  setAuditionSection(sec);
                  audioEngine.setAuditionSection(sec);
                }}
                className={`px-2 py-1 rounded text-[10px] font-mono font-bold transition-colors ${
                  auditionSection === sec
                    ? 'bg-[#6d4aff] text-white'
                    : 'bg-[#0c0f22] border border-[#262e57] text-slate-400 hover:text-white'
                }`}
              >
                {sec}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1 flex-wrap">
            {['C', 'Cm', 'D', 'Dm', 'Em', 'F', 'G', 'Am', 'Bm'].map(ch => (
              <button
                key={ch}
                onClick={() => {
                  setAuditionChord(ch);
                  audioEngine.setCurrentChord(ch);
                }}
                className={`px-2 py-1 rounded text-[10px] font-mono font-bold ${
                  auditionChord === ch
                    ? 'bg-[#0ea5e9] text-white'
                    : 'bg-[#0c0f22] border border-[#262e57] text-slate-400 hover:text-white'
                }`}
              >
                {ch}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1">
            {[
              { id: 'drums', ch: 10, label: 'Drums' },
              { id: 'perc', ch: 11, label: 'Perc' },
              { id: 'bass', ch: 9, label: 'Bass' },
              { id: 'acc1', ch: 12, label: 'Acc1' },
              { id: 'acc2', ch: 13, label: 'Acc2' },
              { id: 'acc3', ch: 14, label: 'Acc3' },
            ].map(tr => {
              const firing = auditionPlaying && auditionActiveChannels.includes(tr.ch);
              return (
                <button
                  key={tr.id}
                  onClick={() => handleToggleAuditionMute(tr.id)}
                  title={auditionMeta.trackAssignments[tr.label] || tr.label}
                  className={`px-2 py-1 rounded text-[10px] font-mono font-bold border flex items-center gap-1 ${
                    auditionMutes[tr.id]
                      ? 'bg-rose-950/50 border-rose-500/40 text-rose-400 line-through'
                      : firing
                        ? 'bg-[#6d4aff]/25 border-[#6d4aff] text-white'
                        : 'bg-[#0c0f22] border-[#262e57] text-[#22d3ee]'
                  }`}
                >
                  <span className={`w-1.5 h-1.5 rounded-full ${firing ? 'bg-[#6d4aff]' : auditionMutes[tr.id] ? 'bg-rose-500' : 'bg-[#0ea5e9]'}`} />
                  {tr.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* STEP VISUALIZER */}
        <div className="flex items-center gap-1">
          {Array.from({ length: auditionStepsPerBar }).map((_, idx) => (
            <div
              key={idx}
              className={`flex-1 h-1.5 rounded-full transition-all ${
                auditionPlaying && auditionStep === idx
                  ? 'bg-gradient-to-r from-[#6d4aff] to-[#22d3ee]'
                  : idx % 4 === 0
                    ? 'bg-[#262e57]'
                    : 'bg-[#0c0f22]'
              }`}
            />
          ))}
        </div>
      </div>
    );
  };

  // Transfer buttons ">" and ">>"
  const handleTransferSelected = () => {
    if (!sourceSet || selectedSourceIds.size === 0) {
      notify('info', 'Изберете барем еден ритам од левиот сет.');
      return;
    }
    const items = sourceSet.styles.filter(s => selectedSourceIds.has(s.id));
    transferStylesIntoTarget(items, selectedTargetBank);
    setSelectedSourceIds(new Set());
  };

  const mapSourceBankToTarget = (rawBank?: string): string => {
    const bank = (rawBank || 'User 1').trim();
    const uMatch = bank.match(/^USER[\s_-]*0?(\d+)$/i);
    if (uMatch) return `User ${parseInt(uMatch[1], 10)}`;
    const fMatch = bank.match(/^(?:FAVORIT(?:E)?|FAV)[\s_-]*0?(\d+)$/i);
    if (fMatch) return `Favorite ${parseInt(fMatch[1], 10)}`;
    const dMatch = bank.match(/^DIRECT[\s_-]*0?(\d+)$/i);
    if (dMatch) return `Direct ${parseInt(dMatch[1], 10)}`;
    const lMatch = bank.match(/^LOCAL[\s_-]*0?(\d+)$/i);
    if (lMatch) return `Local ${parseInt(lMatch[1], 10)}`;
    return bank;
  };

  const handleTransferAllVisible = () => {
    if (!sourceSet) return;
    const isFullSetVisible =
      selectedSourceBank === 'ALL' &&
      !sourceSearch.trim() &&
      !globalSearch.trim();
    if (isFullSetVisible) {
      const targetHasContent = Boolean(targetSet) || targetAllTransferredStyles.length > 0 || targetSamples.length > 0;
      if (!targetHasContent) {
        handleReplicateFullSet();
        return;
      }
      // Target Set already has data: merge ALL banks + ALL PCG/Samples/KBS/Pads/Extra cleanly
      pushUndoSnapshot();
      setTargetSlotsByBank(prev => {
        const next = { ...prev };
        sourceSet.styles.forEach((st, idx) => {
          const mappedBank = mapSourceBankToTarget(st.bankName) || 'User 1';
          if (!next[mappedBank]) next[mappedBank] = Array(48).fill(null);
          const arr = [...next[mappedBank]];
          const existIdx = arr.findIndex(s => s && s.name === st.name);
          const cloned: StyleFileEntry = { ...st, id: `${st.id}_all_${Date.now()}_${idx}`, bankName: mappedBank };
          if (existIdx >= 0 && !optOverwrite) {
            next[mappedBank] = arr;
            return;
          }
          if (existIdx >= 0 && optOverwrite) {
            arr[existIdx] = cloned;
          } else {
            const emptyIdx = arr.findIndex(x => x === null);
            if (emptyIdx >= 0) arr[emptyIdx] = cloned;
            else arr.push(cloned);
          }
          next[mappedBank] = arr;
        });
        return next;
      });
      if (optAutoCopySounds) {
        if (sourceSet.performances.length > 0) transferKbsIntoTarget(sourceSet.performances);
        const srcPcg = sourceSet.sounds.filter(s => s.type === 'PCG Sound Bank');
        const srcSamples = sourceSet.sounds.filter(s => s.type !== 'PCG Sound Bank');
        if (srcPcg.length > 0) {
          setTargetPcgSounds(prev => {
            const map = new Map(prev.map(x => [(x.relativePath || x.fileName).toLowerCase(), x]));
            srcPcg.forEach((v, i) => {
              const k = (v.relativePath || v.fileName).toLowerCase();
              if (optOverwrite || !map.has(k)) map.set(k, { ...v, id: `${v.id}_all_${i}`, isTransferred: true });
            });
            return Array.from(map.values());
          });
        }
        if (srcSamples.length > 0) {
          setTargetSamples(prev => {
            const map = new Map(prev.map(x => [(x.relativePath || x.fileName).toLowerCase(), x]));
            srcSamples.forEach((v, i) => {
              const k = (v.relativePath || v.fileName).toLowerCase();
              if (optOverwrite || !map.has(k)) map.set(k, { ...v, id: `${v.id}_all_${i}`, isTransferred: true });
            });
            return Array.from(map.values());
          });
        }
        if ((sourceSet.pads || []).length > 0) {
          setTargetPads(prev => {
            const map = new Map(prev.map(x => [(x.relativePath || x.fileName).toLowerCase(), x]));
            (sourceSet.pads || []).forEach((v, i) => {
              const k = (v.relativePath || v.fileName).toLowerCase();
              if (optOverwrite || !map.has(k)) map.set(k, { ...v, id: `${v.id}_all_${i}`, isTransferred: true });
            });
            return Array.from(map.values());
          });
        }
        if ((sourceSet.extraFiles || []).length > 0) {
          setTargetExtraFiles(prev => {
            const map = new Map(prev.map(x => [(x.relativePath || x.fileName).toLowerCase(), x]));
            (sourceSet.extraFiles || []).forEach(v => {
              const k = (v.relativePath || v.fileName).toLowerCase();
              if (optOverwrite || !map.has(k)) map.set(k, { ...v });
            });
            return Array.from(map.values());
          });
        }
      }
      notify('success', `Пренесени сите ${sourceSet.styles.length} ритми, KBS, PCG, семплови и додатни фајлови од "${sourceSet.setName}" во SET 2.`);
      return;
    }
    if (filteredSourceStyles.length === 0) return;
    transferStylesIntoTarget(filteredSourceStyles, selectedTargetBank);
  };

  // Remove "<" or "<<" from target
  const handleRemoveSelectedTarget = () => {
    if (selectedTargetSlotRefs.size === 0) return;
    setTargetSlotsByBank(prev => {
      const next = { ...prev };
      selectedTargetSlotRefs.forEach(refKey => {
        const [bank, idxStr] = refKey.split('::');
        const idx = parseInt(idxStr, 10);
        if (next[bank] && next[bank][idx]) {
          const updated = [...next[bank]];
          updated[idx] = null;
          next[bank] = updated;
        }
      });
      return next;
    });
    addLog(`Отстранети ${selectedTargetSlotRefs.size} ставки од целниот сет.`);
    setSelectedTargetSlotRefs(new Set());
  };

  const handleClearTarget = () => {
    const emptyMap: { [bank: string]: (StyleFileEntry | null)[] } = {};
    TARGET_BANKS_DEFAULT.forEach(b => {
      emptyMap[b] = Array(48).fill(null);
    });
    setTargetSlotsByBank(emptyMap);
    setTargetSet(null);
    setTargetPerformances([]);
    setTargetPcgSounds([]);
    setTargetSamples([]);
    setTargetPads([]);
    setTargetExtraFiles([]);
    setSelectedTargetSlotRefs(new Set());
    setSelectedTargetKbsIds(new Set());
    setSelectedTargetPcgIds(new Set());
    setSelectedTargetSampleIds(new Set());
    notify('info', 'Целниот сет (SET 2) е испразнет (сите банки, Keyboard Set-ови, PCG и семплови се празни).');
  };

  // Transfer Keyboard Sets (SET 1 -> SET 2)
  const transferKbsIntoTarget = (items: PerformanceFileEntry[]) => {
    if (items.length === 0) return;
    let added = 0;
    setTargetPerformances(prev => {
      const next = [...prev];
      items.forEach((item, idx) => {
        const existIdx = next.findIndex(p => p.name.toLowerCase() === item.name.toLowerCase() && p.bankName === item.bankName);
        const cloned = {
          ...item,
          id: `${item.id}_t_${Date.now()}_${idx}`,
          isTransferred: true,
        };
        if (existIdx >= 0 && !optOverwrite) return;
        if (existIdx >= 0 && optOverwrite) {
          next[existIdx] = cloned;
          added++;
        } else {
          next.push(cloned);
          added++;
        }
      });
      return next;
    });
    setMovedCount(c => c + items.length);
    addLog(`Префрлени ${added || items.length} Keyboard Set-ови од SET 1 во SET 2.`);
    notify('success', `Префрлени ${items.length} Keyboard Set-ови во SET 2.`);
  };

  // Transfer PCG Sound Banks (SET 1 -> SET 2)
  const transferPcgIntoTarget = (items: SoundFileEntry[]) => {
    if (items.length === 0) return;
    const addedBytes = items.reduce((acc, s) => acc + s.fileSize, 0);
    const projectedMb = targetRamUsedMb + addedBytes / (1024 * 1024);
    if (currentTargetRamLimitMb > 0 && projectedMb > currentTargetRamLimitMb) {
      notify('error', `RAM надминат за ${targetModel} (${projectedMb.toFixed(1)} MB > ${currentTargetRamLimitMb} MB)!`);
      return;
    }
    setTargetPcgSounds(prev => {
      const next = [...prev];
      items.forEach((item, idx) => {
        const existIdx = next.findIndex(s => s.fileName.toLowerCase() === item.fileName.toLowerCase());
        const cloned = { ...item, id: `${item.id}_t_${Date.now()}_${idx}`, isTransferred: true };
        if (existIdx >= 0 && !optOverwrite) return;
        if (existIdx >= 0 && optOverwrite) next[existIdx] = cloned;
        else next.push(cloned);
      });
      return next;
    });
    setMovedCount(c => c + items.length);
    addLog(`Префрлени ${items.length} PCG звучни банки од SET 1 во SET 2.`);
    notify('success', `Префрлени ${items.length} PCG звучни банки во SET 2.`);
  };

  // Transfer PCM / KMP / KSF Samples (SET 1 -> SET 2)
  const transferSamplesIntoTarget = (items: SoundFileEntry[]) => {
    if (items.length === 0) return;
    const addedBytes = items.reduce((acc, s) => acc + s.fileSize, 0);
    const projectedMb = targetRamUsedMb + addedBytes / (1024 * 1024);
    if (currentTargetRamLimitMb > 0 && projectedMb > currentTargetRamLimitMb) {
      notify('error', `RAM надминат за ${targetModel} (${projectedMb.toFixed(1)} MB > ${currentTargetRamLimitMb} MB)! Преносот на семплови е блокиран.`);
      return;
    }
    setTargetSamples(prev => {
      const next = [...prev];
      items.forEach((item, idx) => {
        const existIdx = next.findIndex(s => s.fileName.toLowerCase() === item.fileName.toLowerCase());
        const cloned = { ...item, id: `${item.id}_t_${Date.now()}_${idx}`, isTransferred: true };
        if (existIdx >= 0 && !optOverwrite) return;
        if (existIdx >= 0 && optOverwrite) next[existIdx] = cloned;
        else next.push(cloned);
      });
      return next;
    });
    setMovedCount(c => c + items.length);
    addLog(`Префрлени ${items.length} семплови (${(addedBytes / (1024 * 1024)).toFixed(1)} MB) од SET 1 во SET 2.`);
    notify('success', `Префрлени ${items.length} семплови во SET 2.`);
  };

  // Replicate 100% of Set 1 into Set 2 (Full 1:1 Copy of all styles, keyboard sets, PCG, PCM samples, pads, extra folders)
  const handleReplicateFullSet = () => {
    if (!sourceSet) {
      notify('error', 'Вчитајте изворен сет прво.');
      return;
    }
    pushUndoSnapshot();

    const nextSlots: { [bank: string]: (StyleFileEntry | null)[] } = {};
    TARGET_BANKS_DEFAULT.forEach(b => {
      nextSlots[b] = Array(48).fill(null);
    });

    const firstTargetBank = Object.keys(nextSlots)[0] || 'User 1';
    sourceSet.styles.forEach((st, idx) => {
      const mappedBank = mapSourceBankToTarget(st.bankName) || firstTargetBank;
      if (!nextSlots[mappedBank]) {
        nextSlots[mappedBank] = Array(48).fill(null);
      }
      const arr = nextSlots[mappedBank];
      const emptyIdx = arr.findIndex(x => x === null);
      const clonedStyle: StyleFileEntry = {
        ...st,
        id: `${st.id}_repl_${idx}`,
        bankName: mappedBank,
      };
      if (emptyIdx >= 0) {
        arr[emptyIdx] = clonedStyle;
      } else {
        arr.push(clonedStyle);
      }
    });
    setTargetSlotsByBank(nextSlots);

    setTargetPerformances((sourceSet.performances || []).map((p, idx) => ({ ...p, id: `${p.id}_repl_${idx}`, isTransferred: true })));

    const pcgList: (SoundFileEntry & { isTransferred?: boolean })[] = [];
    const sampleList: (SoundFileEntry & { isTransferred?: boolean })[] = [];
    (sourceSet.sounds || []).forEach((s, idx) => {
      const cloned = { ...s, id: `${s.id}_repl_${idx}`, isTransferred: true };
      if (s.type === 'PCG Sound Bank') {
        pcgList.push(cloned);
      } else {
        sampleList.push(cloned);
      }
    });
    setTargetPcgSounds(pcgList);
    setTargetSamples(sampleList);
    setTargetPads((sourceSet.pads || []).map((p, idx) => ({ ...p, id: `${p.id}_repl_${idx}`, isTransferred: true })));
    setTargetExtraFiles((sourceSet.extraFiles || []).map(e => ({ ...e })));

    notify('success', `Успешно пресликан целиот сет 100% (${sourceSet.setName})! Сите ${sourceSet.styles.length} ритми, ${sourceSet.performances.length} KBS, ${pcgList.length} PCG, ${sampleList.length} семплови, ${(sourceSet.pads || []).length} PAD и ${(sourceSet.extraFiles || []).length} додатни фајлови (${sourceSizeMb.toFixed(1)} MB) се префрлени во SET 2.`);
  };

  // GA Magic Auto-Transfer (transfers Styles + all linked Samples, PCG, Keyboard Sets, Pads & Extra Settings)
  const handleGaMagic = () => {
    if (!sourceSet || sourceSet.styles.length === 0) {
      notify('error', 'Вчитајте изворен сет прво за да стартувате GA Magic.');
      return;
    }
    let bankIdx = 0;
    let added = 0;
    const nextSlots: { [bank: string]: (StyleFileEntry | null)[] } = {};
    TARGET_BANKS_DEFAULT.forEach(b => {
      nextSlots[b] = [...(targetSlotsByBank[b] || Array(48).fill(null))];
    });
    Object.keys(targetSlotsByBank).forEach(b => {
      if (!nextSlots[b]) nextSlots[b] = [...targetSlotsByBank[b]];
    });

    const magicKbs = new Map<string, PerformanceFileEntry>();
    const magicPcg = new Map<string, SoundFileEntry>();
    const magicSamples = new Map<string, SoundFileEntry>();
    const magicPads = new Map<string, PadFileEntry>();

    let runningBytes = targetRamUsedMb * 1024 * 1024;

    for (const st of sourceSet.styles) {
      let targetBank = mapSourceBankToTarget(st.bankName);
      if (!nextSlots[targetBank]) {
        nextSlots[targetBank] = Array(48).fill(null);
      }
      // Advance bankIdx only when falling back; preserve original bank structure first
      if (!targetBank) {
        while (bankIdx < TARGET_BANKS_DEFAULT.length && nextSlots[TARGET_BANKS_DEFAULT[bankIdx]].every(x => x !== null)) {
          bankIdx++;
        }
        targetBank = TARGET_BANKS_DEFAULT[bankIdx] || 'User 1';
      }
      const arr = nextSlots[targetBank];
      const b = resolveStyleBundle(st, sourceSet);
      const magicStyle: StyleFileEntry = {
        ...st,
        id: `${st.id}_magic_${added}`,
        bankName: targetBank,
        bundledSummary: {
          kbsNames: b.kbs.map(k => k.name),
          pcgNames: b.pcg.map(p => p.fileName),
          sampleNames: b.samples.map(s => s.fileName),
          samplesBytes: b.samplesBytes,
          settingsText: b.settingsText,
        },
      };
      const emptyIdx = arr.findIndex(x => x === null);
      if (emptyIdx >= 0) {
        arr[emptyIdx] = magicStyle;
      } else {
        arr.push(magicStyle);
      }
      if (optAutoCopySounds) {
        b.kbs.forEach(k => magicKbs.set((k.relativePath || k.fileName).toLowerCase(), k));
        b.pcg.forEach(p => magicPcg.set((p.relativePath || p.fileName).toLowerCase(), p));
        b.samples.forEach(s => magicSamples.set((s.relativePath || s.fileName).toLowerCase(), s));
        b.pads.forEach(pad => magicPads.set((pad.relativePath || pad.fileName).toLowerCase(), pad));
      }
      runningBytes += st.fileSize;
      added++;
    }

    setTargetSlotsByBank(nextSlots);
    if (optAutoCopySounds) {
      if (magicKbs.size > 0) transferKbsIntoTarget(Array.from(magicKbs.values()));
      if (magicPcg.size > 0) {
        setTargetPcgSounds(prev => {
          const map = new Map(prev.map(x => [(x.relativePath || x.fileName).toLowerCase(), x]));
          magicPcg.forEach((v, k) => { if (!map.has(k)) map.set(k, { ...v, isTransferred: true }); });
          return Array.from(map.values());
        });
      }
      if (magicSamples.size > 0) {
        setTargetSamples(prev => {
          const map = new Map(prev.map(x => [(x.relativePath || x.fileName).toLowerCase(), x]));
          magicSamples.forEach((v, k) => {
            if (!map.has(k)) {
              runningBytes += v.fileSize;
              map.set(k, { ...v, isTransferred: true });
            }
          });
          return Array.from(map.values());
        });
      }
      if (magicPads.size > 0) {
        setTargetPads(prev => {
          const map = new Map(prev.map(x => [(x.relativePath || x.fileName).toLowerCase(), x]));
          magicPads.forEach((v, k) => { if (!map.has(k)) map.set(k, { ...v, isTransferred: true }); });
          return Array.from(map.values());
        });
      }
      if ((sourceSet.extraFiles || []).length > 0) {
        setTargetExtraFiles(prev => {
          const map = new Map(prev.map(x => [(x.relativePath || x.fileName).toLowerCase(), x]));
          (sourceSet.extraFiles || []).forEach(e => {
            const key = (e.relativePath || e.fileName).toLowerCase();
            if (!map.has(key)) map.set(key, { ...e });
          });
          return Array.from(map.values());
        });
      }
    }
    notify('success', `GA Magic: Автоматски распоредени ${added} ритми со сите подесувања, Keyboard Set-ови, PCG и семплови во ${targetModel}.`);
  };

  // Export whole application as PC Offline ZIP package
  const handleDownloadPcAppZip = async () => {
    notify('info', 'Се подготвува офлајн PC пакетот (.ZIP)... Ве молиме почекајте.');
    try {
      const zip = new JSZip();

      const electronJsContent = `const { app, BrowserWindow } = require('electron');\nconst path = require('path');\n\nfunction createWindow() {\n  const mainWindow = new BrowserWindow({\n    width: 1440,\n    height: 900,\n    webPreferences: { nodeIntegration: false, contextIsolation: true },\n    autoHideMenuBar: true,\n    title: 'GA Studio v3 - COCESKI'\n  });\n  mainWindow.loadURL('http://localhost:3000');\n}\n\napp.whenReady().then(createWindow);\napp.on('window-all-closed', () => { if (process.platform !== 'win32') app.quit(); });`;
      zip.file('electron.js', electronJsContent);

      const readmeContent = `# COCESKI PA SET CONVERTER - GA Studio v3 (PC Offline Edition)

## Упатство за инсталација и офлајн работа на PC (Windows):

1. Инсталирајте Node.js (https://nodejs.org) доколку веќе го немате.
2. Отпакувајте го овој ZIP архив во нова папка на вашиот компјутер.
3. Отворете терминал (Command Prompt / PowerShell) во таа папка.
4. Инсталирајте ги зависностите со командата:
   npm install
5. Стартувајте ја апликацијата локално офлајн со командата:
   npm run dev
   (или отворете ја во прелистувачот на http://localhost:3000)
`;
      zip.file('README_PC.txt', readmeContent);

      const pkgJsonContent = `{
  "name": "coceski-ga-studio-pc",
  "private": true,
  "version": "3.0.0",
  "type": "module",
  "main": "electron.js",
  "scripts": {
    "dev": "tsx server.ts",
    "start": "node server.ts",
    "build": "vite build",
    "electron:dev": "vite build && electron ."
  },
  "dependencies": {
    "@google/genai": "^2.4.0",
    "@tailwindcss/vite": "^4.3.3",
    "@types/jszip": "^3.4.0",
    "@vitejs/plugin-react": "^6.1.1",
    "dotenv": "^17.2.3",
    "express": "^4.21.2",
    "jszip": "^3.10.2",
    "lucide-react": "^0.546.0",
    "motion": "^12.23.24",
    "react": "^19.0.1",
    "react-dom": "^19.0.1",
    "vite": "^8.3.0",
    "vite-plugin-pwa": "^2.0.0",
    "electron": "^34.0.0"
  },
  "devDependencies": {
    "@types/node": "^22.14.0",
    "@types/react": "^19.3.0",
    "@types/react-dom": "^19.3.0",
    "autoprefixer": "^10.4.21",
    "esbuild": "^0.25.0",
    "tailwindcss": "^4.3.3",
    "tsx": "^4.21.0",
    "typescript": "^7.0.2",
    "@types/express": "^4.17.21"
  }
}`;
      zip.file('package.json', pkgJsonContent);
      zip.file('index.html', `<!doctype html>
<html lang="mk">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>COCESKI PA SET CONVERTER - Studio Workstation</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>`);

      const content = await zip.generateAsync({ type: 'blob' });
      const url = URL.createObjectURL(content);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'COCESKI_GA_STUDIO_PC_OFFLINE.zip';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      notify('success', 'Офлајн PC пакетот е успешно преземен!');
    } catch (err: any) {
      notify('error', `Грешка при генерирање на ZIP: ${err?.message || 'непозната грешка'}`);
    }
  };

  const handleDownloadSingleHtml = async () => {
    try {
      const res = await fetch('./coceski_studio_standalone.html');
      const htmlText = await res.text();
      const blob = new Blob([htmlText], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'coceski_studio.html';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      notify('success', 'Самостојниот index.html фајл е успешно преземен!');
    } catch (err: any) {
      notify('error', 'Грешка при преземање на фајлот: ' + err?.message);
    }
  };

  // Collect & verify ALL files for Export (.ZIP or Real .SET Folder) adapted for chosen target Korg Pa model
  const collectExportPackage = (
    scopeOverride?: 'auto' | 'source' | 'target',
    exportModelOverride?: string,
    exportOpts?: {
      adaptBanks?: boolean;
      includePcm?: boolean;
      includeModelFolders?: boolean;
    }
  ) => {
    const hasTargetState =
      Boolean(targetSet) ||
      targetAllTransferredStyles.length > 0 ||
      targetPerformances.length > 0 ||
      targetPcgSounds.length > 0 ||
      targetSamples.length > 0 ||
      targetPads.length > 0 ||
      targetExtraFiles.length > 0;

    const requestedScope = scopeOverride ?? exportTargetScope;
    const useTarget = requestedScope === 'target'
      ? true
      : requestedScope === 'source'
        ? false
        : hasTargetState;

    const chosenModelId = exportModelOverride || targetModel;
    const chosenSpec = getKorgModelSpec(chosenModelId);
    const chosenProfile = chosenSpec.exportProfile;
    const adaptBanks = exportOpts?.adaptBanks ?? exportAdaptBanks;
    const includePcm = exportOpts?.includePcm ?? exportIncludePcm;
    const includeModelFolders = exportOpts?.includeModelFolders ?? exportIncludeModelFolders;

    const stylesToExport = useTarget
      ? targetAllTransferredStyles
      : (sourceSet?.styles.map((st, idx) => ({ bank: st.bankName || 'User 1', slotIdx: idx, style: st })) || []);

    const performancesToExport = useTarget
      ? targetPerformances
      : (sourceSet?.performances || []);

    const pcgToExport = useTarget
      ? targetPcgSounds
      : (sourceSet?.sounds.filter(s => s.type === 'PCG Sound Bank') || []);

    const samplesToExport = includePcm
      ? (useTarget
          ? targetSamples
          : (sourceSet?.sounds.filter(s => s.type !== 'PCG Sound Bank') || []))
      : [];

    const padsToExport = useTarget
      ? targetPads
      : (sourceSet?.pads || []);

    const pa5xOnlyRootFolders = new Set([
      'CHORDSEQUENCE',
      'GUITARPRESET',
      'MATRIXPRESET',
      'MAXXAUDIOPRESET',
      'MIDIPRESET',
      'QTPRESET',
      'VOICEPRESET',
    ]);

    const extraToExport = (useTarget ? targetExtraFiles : (sourceSet?.extraFiles || [])).filter(extra => {
      const rel = (extra.relativePath || extra.fileName || '').replace(/^\/+/, '').replace(/\\/g, '/');
      if (!includePcm) {
        if (/^(PCM|MULTISMP|USERPCM|RAM)\//i.test(rel) || /\.(PCM|KMP|KSF)$/i.test(rel)) {
          return false;
        }
      }
      if (adaptBanks && chosenModelId !== 'Pa5X') {
        const topFolder = rel.split('/')[0]?.toUpperCase();
        if (topFolder && pa5xOnlyRootFolders.has(topFolder)) {
          return false;
        }
      }
      return true;
    });

    const zipEntries: ZipInputEntry[] = [];
    const usedPaths = new Set<string>();
    const createdDirPaths = new Set<string>();
    let verifiedPayloadBytes = 0;
    const truncatedWarnings: string[] = [];

    const addUniqueDir = (dirPath: string) => {
      const normalized = dirPath.replace(/^\/+/, '').replace(/\/+$/, '') + '/';
      if (!createdDirPaths.has(normalized.toLowerCase())) {
        createdDirPaths.add(normalized.toLowerCase());
        zipEntries.push({ path: normalized, isDirectory: true });
      }
    };

    const addUniqueZipFile = (rawPath: string, data: Blob | ArrayBuffer, expectedBytes: number) => {
      const cleanPath = rawPath.replace(/^\/+/, '').replace(/\\/g, '/');
      let finalPath = cleanPath;
      if (usedPaths.has(finalPath.toLowerCase())) {
        const dotIdx = cleanPath.lastIndexOf('.');
        const base = dotIdx > 0 ? cleanPath.slice(0, dotIdx) : cleanPath;
        const ext = dotIdx > 0 ? cleanPath.slice(dotIdx) : '';
        let counter = 2;
        while (usedPaths.has(`${base}_${counter}${ext}`.toLowerCase())) {
          counter++;
        }
        finalPath = `${base}_${counter}${ext}`;
      }
      usedPaths.add(finalPath.toLowerCase());
      const sizeBytes = data instanceof Blob ? data.size : data.byteLength;
      if (expectedBytes > sizeBytes) {
        truncatedWarnings.push(`${finalPath} (${sizeBytes} / ${expectedBytes})`);
      }
      verifiedPayloadBytes += sizeBytes;
      zipEntries.push({ path: finalPath, data });
    };

    if (includeModelFolders) {
      chosenProfile.folders.forEach(folderName => {
        if (!includePcm && (folderName === 'PCM' || folderName === 'MULTISMP')) return;
        addUniqueDir(folderName);
      });
      for (let i = 1; i <= chosenProfile.styleUserBanks; i++) {
        addUniqueDir(`STYLE/USER${String(i).padStart(2, '0')}`);
      }
      for (let i = 1; i <= chosenProfile.styleFavoriteBanks; i++) {
        addUniqueDir(`STYLE/FAVORITE${String(i).padStart(2, '0')}`);
      }
      for (let i = 1; i <= chosenProfile.styleUserBanks; i++) {
        addUniqueDir(`${chosenProfile.perfFolder}/USER${String(i).padStart(2, '0')}`);
      }
    }

    const adaptLogicalBankForModel = (rawBank: string): string => {
      const normalized = mapSourceBankToTarget(rawBank);
      if (!adaptBanks) return normalized;

      const uMatch = normalized.match(/^User\s+(\d+)$/i);
      if (uMatch) {
        const num = Math.max(1, parseInt(uMatch[1], 10));
        return `User ${Math.min(num, chosenProfile.styleUserBanks)}`;
      }
      const fMatch = normalized.match(/^Favorite\s+(\d+)$/i);
      if (fMatch) {
        const num = Math.max(1, parseInt(fMatch[1], 10));
        if (chosenProfile.styleFavoriteBanks <= 0) {
          const fallbackUserIdx = ((num - 1) % Math.max(1, chosenProfile.styleUserBanks)) + 1;
          return `User ${fallbackUserIdx}`;
        }
        return `Favorite ${Math.min(num, chosenProfile.styleFavoriteBanks)}`;
      }
      return normalized;
    };

    const formatKorgBankFolder = (rawBank: string) => {
      const uMatch = (rawBank || '').match(/^User[\s_-]*0?(\d+)$/i);
      if (uMatch) return `USER${uMatch[1].padStart(2, '0')}`;
      const fMatch = (rawBank || '').match(/^(?:Favorite|Favorit|Fav)[\s_-]*0?(\d+)$/i);
      if (fMatch) return `FAVORITE${fMatch[1].padStart(2, '0')}`;
      const dMatch = (rawBank || '').match(/^Direct[\s_-]*0?(\d+)$/i);
      if (dMatch) return `DIRECT${dMatch[1].padStart(2, '0')}`;
      const lMatch = (rawBank || '').match(/^Local[\s_-]*0?(\d+)$/i);
      if (lMatch) return `LOCAL${lMatch[1].padStart(2, '0')}`;
      return (rawBank || 'USER01').replace(/\s+/g, '_').toUpperCase();
    };

    const writtenBankContainers = new Set<string>();
    stylesToExport.forEach(({ bank, slotIdx, style }) => {
      const adaptedBank = adaptLogicalBankForModel(bank);
      const bankFolderName = formatKorgBankFolder(adaptedBank);
      const safeBaseName = (style.name || `Style_${slotIdx + 1}`).replace(/[\\/:*?"<>|]/g, '_');
      const extMatch = (style.fileName || '').match(/(\.[^.]+)$/);
      const ext = extMatch ? extMatch[1] : '.STY';

      // Preserve intact original Korg multi-style bank containers (e.g. STYLE/USER01.STY) 1:1 when target bank matches
      if (
        style.isBankSubStyle &&
        style.bankRelativePath &&
        (style.bankFileRef || style.bankBuffer) &&
        mapSourceBankToTarget(style.bankName) === adaptedBank
      ) {
        const containerKey = style.bankRelativePath.toLowerCase();
        if (!writtenBankContainers.has(containerKey)) {
          writtenBankContainers.add(containerKey);
          const containerSize =
            style.bankFileSize ??
            (style.bankFileRef ? style.bankFileRef.size : style.bankBuffer!.byteLength);
          addUniqueZipFile(
            style.bankRelativePath,
            style.bankFileRef ?? style.bankBuffer!,
            containerSize
          );
        }
        return;
      }

      const outName = style.isBankSubStyle
        ? `${safeBaseName}${ext}`
        : (style.fileName || `${slotIdx + 1}_${safeBaseName}${ext}`);
      const originalMatchesTargetBank =
        style.relativePath &&
        /^STYLES?\//i.test(style.relativePath) &&
        mapSourceBankToTarget(style.bankName) === adaptedBank &&
        (() => {
          const relParts = style.relativePath.replace(/\\/g, '/').split('/').filter(Boolean);
          const relBankRaw = relParts.length >= 3 ? relParts[1] : (relParts[1] || '');
          return mapSourceBankToTarget(normalizeBankName(relBankRaw)) === adaptedBank;
        })();
      const outPath = originalMatchesTargetBank
        ? style.relativePath!
        : `STYLE/${bankFolderName}/${outName}`;
      addUniqueZipFile(outPath, style.fileRef ?? style.buffer, style.fileSize);
    });

    performancesToExport.forEach(perf => {
      const adaptedPerfBank = adaptLogicalBankForModel(perf.bankName || 'User 1');
      const bankFolderName = formatKorgBankFolder(adaptedPerfBank);
      let outPath: string;
      if (perf.relativePath && /^(KEYBOARDSET|PERFORM|PERFORMANCE)\//i.test(perf.relativePath)) {
        if (adaptBanks) {
          const rest = perf.relativePath.replace(/^(KEYBOARDSET|PERFORM|PERFORMANCE)\//i, '');
          const parts = rest.split('/').filter(Boolean);
          if (parts.length >= 2) {
            parts[0] = formatKorgBankFolder(adaptLogicalBankForModel(normalizeBankName(parts[0])));
            outPath = `${chosenProfile.perfFolder}/${parts.join('/')}`;
          } else {
            outPath = `${chosenProfile.perfFolder}/${rest}`;
          }
        } else {
          outPath = perf.relativePath;
        }
      } else {
        outPath = `${chosenProfile.perfFolder}/${bankFolderName}/${perf.fileName}`;
      }
      addUniqueZipFile(outPath, perf.fileRef ?? perf.buffer, perf.fileSize);
    });

    pcgToExport.forEach(pcg => {
      const outPath = pcg.relativePath && /^SOUND\//i.test(pcg.relativePath)
        ? pcg.relativePath
        : `SOUND/${pcg.fileName}`;
      addUniqueZipFile(outPath, pcg.fileRef ?? pcg.buffer, pcg.fileSize);
    });

    samplesToExport.forEach(smp => {
      const outPath = smp.relativePath && /^(PCM|MULTISMP|USERPCM|RAM)\//i.test(smp.relativePath)
        ? smp.relativePath
        : (smp.fileName.toUpperCase().endsWith('.KMP') ? `MULTISMP/${smp.fileName}` : `PCM/${smp.fileName}`);
      addUniqueZipFile(outPath, smp.fileRef ?? smp.buffer, smp.fileSize);
    });

    padsToExport.forEach(pad => {
      const outPath = pad.relativePath && /^PAD\//i.test(pad.relativePath)
        ? pad.relativePath
        : `PAD/${pad.fileName}`;
      addUniqueZipFile(outPath, pad.fileRef ?? pad.buffer, pad.fileSize);
    });

    extraToExport.forEach(extra => {
      let outPath = extra.relativePath || extra.fileName;
      if (adaptBanks) {
        if (chosenModelId === 'Pa5X' && /^GLOBAL\//i.test(outPath)) {
          outPath = outPath.replace(/^GLOBAL\//i, 'SETTINGS/');
        } else if (chosenModelId !== 'Pa5X' && /^SETTINGS\//i.test(outPath)) {
          outPath = outPath.replace(/^SETTINGS\//i, 'GLOBAL/');
        }
      }
      addUniqueZipFile(outPath, extra.fileRef ?? extra.buffer, extra.fileSize);
    });

    const totalExportBytes = verifiedPayloadBytes;

    return {
      useTarget,
      chosenModelId,
      chosenProfile,
      isEmpty:
        stylesToExport.length === 0 &&
        performancesToExport.length === 0 &&
        pcgToExport.length === 0 &&
        samplesToExport.length === 0 &&
        padsToExport.length === 0 &&
        extraToExport.length === 0,
      zipEntries,
      verifiedPayloadBytes,
      totalExportBytes,
      truncatedWarnings,
      counts: {
        styles: stylesToExport.length,
        kbs: performancesToExport.length,
        pcg: pcgToExport.length,
        samples: samplesToExport.length,
        pads: padsToExport.length,
        extra: extraToExport.length,
      },
    };
  };

  // Open Model Selection Modal before Export / Download (.ZIP or Real .SET)
  const openExportModelPicker = (mode: 'zip' | 'real', scopeOverride?: 'auto' | 'source' | 'target') => {
    if (!activatedLicense && !getSavedLicenseCode()) {
      pendingExportRef.current = { type: mode, scope: scopeOverride };
      openLicensePrompt(isDemoExpired ? 'expired' : 'save');
      return;
    }

    const probe = collectExportPackage(scopeOverride, undefined, { includePcm: true });
    if (probe.isEmpty) {
      notify(
        'error',
        mode === 'real'
          ? 'Нема ставки за Real Export .SET. Вчитајте сет или префрлете ставки во SET 2.'
          : 'Нема ставки за извоз. Вчитајте сет или префрлете ритми, Keyboard Set-ови, PCG или семплови во SET 2.'
      );
      return;
    }

    const defaultModel = scopeOverride === 'source' ? sourceModel : targetModel;
    const defaultSpec = getKorgModelSpec(defaultModel);
    setPendingExportMode(mode);
    setPendingExportScope(scopeOverride ?? exportTargetScope);
    setExportModelChoice(defaultModel);
    setExportIncludePcm(defaultSpec.exportProfile.supportsUserPcm);
    setExportAdaptBanks(true);
    setExportIncludeModelFolders(true);
    setShowExportModelModal(true);
  };

  // Triggered by all Download / Export .ZIP buttons -> asks user which Korg Pa model to export for
  const handleExportZip = async (scopeOverride?: 'auto' | 'source' | 'target') => {
    openExportModelPicker('zip', scopeOverride);
  };

  // Triggered by all Real Export .SET buttons -> asks user which Korg Pa model to export for
  const handleRealExportSet = async (scopeOverride?: 'auto' | 'source' | 'target') => {
    openExportModelPicker('real', scopeOverride);
  };

  // Execute .ZIP Export after choosing target Korg Pa model & settings
  const executeExportZip = async (chosenModelId: string, scopeOverride?: 'auto' | 'source' | 'target') => {
    const pkg = collectExportPackage(scopeOverride, chosenModelId, {
      adaptBanks: exportAdaptBanks,
      includePcm: exportIncludePcm,
      includeModelFolders: exportIncludeModelFolders,
    });
    if (pkg.isEmpty) {
      notify('error', 'Нема ставки за извоз. Вчитајте сет или префрлете ритми, Keyboard Set-ови, PCG или семплови во SET 2.');
      return;
    }
    if (pkg.truncatedWarnings.length > 0) {
      addLog(`Внимание: ${pkg.truncatedWarnings.length} фајлови без целосен Blob референтен запис: ${pkg.truncatedWarnings.slice(0, 3).join(', ')}`);
    }

    const fileBaseName = (exportName || 'Converted_Set').replace(/[\\/:*?"<>|]/g, '_').trim() || 'Converted_Set';
    const expectedMb = (pkg.verifiedPayloadBytes / (1024 * 1024)).toFixed(1);

    try {
      setShowExportModelModal(false);
      setLoadingProgress({
        percent: 2,
        processed: 0,
        total: 100,
        currentFile: `${fileBaseName}.zip`,
        phase: `Подготовка на .ZIP за Korg ${chosenModelId} (${pkg.useTarget ? 'SET 2' : 'SET 1'} · ${expectedMb} MB)...`,
      });
      await new Promise(r => setTimeout(r, 0));

      // Try File System Access save picker first (zero Blob URL size limits on 600MB-2GB+ files)
      if (typeof (window as any).showSaveFilePicker === 'function') {
        try {
          const handle = await (window as any).showSaveFilePicker({
            suggestedName: `${fileBaseName}_${chosenModelId}.zip`,
            types: [{ description: 'Korg SET ZIP Archive', accept: { 'application/zip': ['.zip'] } }],
          });
          const writable = await handle.createWritable();
          const res = await writeStreamingZipToStream(pkg.zipEntries, writable, prog => {
            setLoadingProgress({
              percent: prog.percent,
              processed: prog.percent,
              total: 100,
              currentFile: prog.currentFile || `${fileBaseName}.zip`,
              phase: `Директно запишување .ZIP за ${chosenModelId} (${expectedMb} MB)...`,
            });
          });
          notify(
            'success',
            `Извезен "${fileBaseName}_${chosenModelId}.zip" за Korg ${chosenModelId} (${(res.totalBytesWritten / (1024 * 1024)).toFixed(1)} MB · ${pkg.counts.styles} ритми, ${pkg.counts.kbs} KBS, ${pkg.counts.pcg} PCG, ${pkg.counts.samples} семплови, ${pkg.counts.pads} PAD).`
          );
          return;
        } catch (pickerErr: any) {
          if (pickerErr?.name === 'AbortError') {
            notify('info', 'Извозот во .ZIP е откажан.');
            return;
          }
        }
      }

      const { blob } = await buildStreamingZipBlob(pkg.zipEntries, prog => {
        setLoadingProgress({
          percent: prog.percent,
          processed: prog.percent,
          total: 100,
          currentFile: prog.currentFile || `${fileBaseName}.zip`,
          phase: `Пакување на .ZIP сет за Korg ${chosenModelId} (${expectedMb} MB)...`,
        });
      });

      if (lastExportBlobUrlRef.current) {
        URL.revokeObjectURL(lastExportBlobUrlRef.current);
      }
      const url = URL.createObjectURL(blob);
      lastExportBlobUrlRef.current = url;
      const a = document.createElement('a');
      a.href = url;
      a.download = `${fileBaseName}_${chosenModelId}.zip`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      notify(
        'success',
        `Извезен "${fileBaseName}_${chosenModelId}.zip" за Korg ${chosenModelId} (${(blob.size / (1024 * 1024)).toFixed(1)} MB · ${pkg.counts.styles} ритми, ${pkg.counts.kbs} KBS, ${pkg.counts.pcg} PCG, ${pkg.counts.samples} семплови, ${pkg.counts.pads} PAD).`
      );
    } catch (err: any) {
      notify('error', `Грешка при извоз на .ZIP: ${err?.message || 'непозната грешка'}`);
    } finally {
      setLoadingProgress(null);
    }
  };

  // Execute Real Export .SET after choosing target Korg Pa model & settings
  const executeRealExportSet = async (chosenModelId: string, scopeOverride?: 'auto' | 'source' | 'target') => {
    const pkg = collectExportPackage(scopeOverride, chosenModelId, {
      adaptBanks: exportAdaptBanks,
      includePcm: exportIncludePcm,
      includeModelFolders: exportIncludeModelFolders,
    });
    if (pkg.isEmpty) {
      notify('error', 'Нема ставки за Real Export .SET. Вчитајте сет или префрлете ставки во SET 2.');
      return;
    }

    const expectedMb = (pkg.verifiedPayloadBytes / (1024 * 1024)).toFixed(1);
    try {
      setShowExportModelModal(false);
      setLoadingProgress({
        percent: 2,
        processed: 0,
        total: 100,
        currentFile: `${exportName || 'Converted_Korg_Set'}.SET`,
        phase: `Подготовка за Real Export .SET за Korg ${chosenModelId} (${pkg.useTarget ? 'SET 2' : 'SET 1'} · ${expectedMb} MB)...`,
      });
      await new Promise(r => setTimeout(r, 0));

      const res = await exportRealSetToDisk(pkg.zipEntries, exportName || 'Converted_Korg_Set', prog => {
        setLoadingProgress({
          percent: prog.percent,
          processed: prog.filesWritten,
          total: Math.max(1, prog.totalFiles),
          currentFile: prog.currentFile,
          phase: `Запишување реален .SET за ${chosenModelId} (${(prog.writtenBytes / (1024 * 1024)).toFixed(1)} / ${expectedMb} MB)...`,
        });
      });

      if (res.status === 'ok') {
        notify(
          'success',
          `Real Export завршен! Креиран "${res.folderName}" за Korg ${chosenModelId} (${(res.writtenBytes / (1024 * 1024)).toFixed(1)} MB · ${res.filesWritten} фајлови · ${pkg.chosenProfile.folders.length} папки).`
        );
      } else if (res.status === 'aborted') {
        notify('info', 'Изборот на папка за Real Export .SET е откажан.');
      } else {
        notify('info', res.message || 'Користете го .ZIP извозот или отворете во нов таб / Desktop EXE.');
      }
    } catch (err: any) {
      notify('error', `Грешка при Real Export .SET: ${err?.message || 'непозната грешка'}`);
    } finally {
      setLoadingProgress(null);
    }
  };

  // Source Banks list (discovered banks + custom banks, naturally sorted)
  const sourceBanksList = useMemo(() => {
    if (!sourceSet) return [];
    const counts: { [b: string]: number } = {};
    sourceSet.styles.forEach(s => {
      counts[s.bankName] = (counts[s.bankName] || 0) + 1;
    });
    customBanks.forEach(b => {
      if (!(b in counts)) counts[b] = 0;
    });
    return Object.entries(counts)
      .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
      .map(([name, count]) => ({ name, count }));
  }, [sourceSet, customBanks]);

  // Filtered Source Styles
  const filteredSourceStyles = useMemo(() => {
    if (!sourceSet) return [];
    const q = (sourceSearch || globalSearch).trim().toLowerCase();
    return sourceSet.styles.filter(s => {
      const bankOk = selectedSourceBank === 'ALL' || s.bankName === selectedSourceBank;
      const searchOk = !q || s.name.toLowerCase().includes(q) || s.fileName.toLowerCase().includes(q);
      return bankOk && searchOk;
    });
  }, [sourceSet, selectedSourceBank, sourceSearch, globalSearch]);

  // Target Banks list (all default User 1..10, Favorite 1..10, Direct 1..3 + any extra banks from loaded Target Set)
  const targetBanksList = useMemo(() => {
    const bankSet = new Set<string>([...TARGET_BANKS_DEFAULT, ...customBanks, ...Object.keys(targetSlotsByBank)]);
    return Array.from(bankSet).map(bank => {
      const slots = targetSlotsByBank[bank] || [];
      const count = slots.filter(Boolean).length;
      return { name: bank, count, total: Math.max(48, slots.length) };
    });
  }, [targetSlotsByBank, customBanks]);

  // Filtered Target Slots for active bank (or ALL target styles)
  const currentTargetBankSlots = useMemo(() => {
    if (selectedTargetBank === 'ALL_TARGET') {
      return targetAllTransferredStyles.map(item => item.style);
    }
    const raw = targetSlotsByBank[selectedTargetBank] || Array(48).fill(null);
    return raw;
  }, [selectedTargetBank, targetSlotsByBank, targetAllTransferredStyles]);

  // SET 1 & SET 2 PCG Sounds vs PCM Samples splits
  const sourcePcgSounds = useMemo(
    () => (sourceSet?.sounds || []).filter(s => s.type === 'PCG Sound Bank'),
    [sourceSet]
  );
  const sourceSamples = useMemo(
    () => (sourceSet?.sounds || []).filter(s => s.type !== 'PCG Sound Bank'),
    [sourceSet]
  );

  // Keyboard Sets banks & filters (SET 1 & SET 2)
  const sourceKbsBanks = useMemo(() => {
    const counts: { [b: string]: number } = {};
    (sourceSet?.performances || []).forEach(p => {
      counts[p.bankName || 'USER01'] = (counts[p.bankName || 'USER01'] || 0) + 1;
    });
    return Object.entries(counts)
      .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
      .map(([name, count]) => ({ name, count }));
  }, [sourceSet]);

  const targetKbsBanks = useMemo(() => {
    const counts: { [b: string]: number } = {};
    targetPerformances.forEach(p => {
      counts[p.bankName || 'USER01'] = (counts[p.bankName || 'USER01'] || 0) + 1;
    });
    return Object.entries(counts)
      .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
      .map(([name, count]) => ({ name, count }));
  }, [targetPerformances]);

  const filteredSourceKbs = useMemo(() => {
    const q = (sourceSearch || globalSearch).trim().toLowerCase();
    return (sourceSet?.performances || []).filter(p => {
      const bankOk = selectedSourceKbsBank === 'ALL' || p.bankName === selectedSourceKbsBank;
      const qOk = !q || p.name.toLowerCase().includes(q) || p.fileName.toLowerCase().includes(q);
      return bankOk && qOk;
    });
  }, [sourceSet, selectedSourceKbsBank, sourceSearch, globalSearch]);

  const filteredTargetKbs = useMemo(() => {
    const q = targetSearch.trim().toLowerCase();
    return targetPerformances.filter(p => {
      const bankOk = selectedTargetKbsBank === 'ALL' || p.bankName === selectedTargetKbsBank;
      const qOk = !q || p.name.toLowerCase().includes(q) || p.fileName.toLowerCase().includes(q);
      return bankOk && qOk;
    });
  }, [targetPerformances, selectedTargetKbsBank, targetSearch]);

  const filteredSourcePcg = useMemo(() => {
    const q = (sourceSearch || globalSearch).trim().toLowerCase();
    return sourcePcgSounds.filter(s =>
      !q || s.fileName.toLowerCase().includes(q) || s.extractedNames.some(n => n.toLowerCase().includes(q))
    );
  }, [sourcePcgSounds, sourceSearch, globalSearch]);

  const filteredTargetPcg = useMemo(() => {
    const q = targetSearch.trim().toLowerCase();
    return targetPcgSounds.filter(s =>
      !q || s.fileName.toLowerCase().includes(q) || s.extractedNames.some(n => n.toLowerCase().includes(q))
    );
  }, [targetPcgSounds, targetSearch]);

  const filteredSourceSamples = useMemo(() => {
    const q = (sourceSearch || globalSearch).trim().toLowerCase();
    return sourceSamples.filter(s => !q || s.fileName.toLowerCase().includes(q) || s.name.toLowerCase().includes(q));
  }, [sourceSamples, sourceSearch, globalSearch]);

  const filteredTargetSamples = useMemo(() => {
    const q = targetSearch.trim().toLowerCase();
    return targetSamples.filter(s => !q || s.fileName.toLowerCase().includes(q) || s.name.toLowerCase().includes(q));
  }, [targetSamples, targetSearch]);

  // Computed Duplicate Styles Count for Right Stats Card
  const duplicatesCount = useMemo(() => {
    if (!sourceSet) return 0;
    const nameCounts = new Map<string, number>();
    sourceSet.styles.forEach(s => {
      nameCounts.set(s.name.toLowerCase(), (nameCounts.get(s.name.toLowerCase()) || 0) + 1);
    });
    return Array.from(nameCounts.values()).filter(c => c > 1).reduce((a, b) => a + (b - 1), 0);
  }, [sourceSet]);

  return (
    <div className="min-h-screen bg-transparent text-slate-100 flex font-sans select-none overflow-x-hidden">
      {/* HIDDEN INPUTS */}
      <input
        type="file"
        ref={sourceFolderInputRef}
        onChange={e => { const picked = Array.from(e.target.files || []); e.target.value = ''; handleLoadSourceFiles(picked); }}
        webkitdirectory=""
        multiple
        className="hidden"
      />
      <input
        type="file"
        ref={sourceZipInputRef}
        accept=".zip,.sty,.stg,.SET,.KST"
        onChange={e => { const picked = Array.from(e.target.files || []); e.target.value = ''; handleLoadSourceFiles(picked); }}
        multiple
        className="hidden"
      />
      <input
        type="file"
        ref={targetFolderInputRef}
        onChange={e => { const picked = Array.from(e.target.files || []); e.target.value = ''; handleLoadTargetFiles(picked); }}
        webkitdirectory=""
        multiple
        className="hidden"
      />
      <input
        type="file"
        ref={targetZipInputRef}
        accept=".zip,.sty,.stg,.SET,.KST"
        onChange={e => { const picked = Array.from(e.target.files || []); e.target.value = ''; handleLoadTargetFiles(picked); }}
        multiple
        className="hidden"
      />
      <input
        type="file"
        ref={addFilesInputRef}
        accept=".zip,.sty,.stg"
        onChange={e => { const picked = Array.from(e.target.files || []); e.target.value = ''; handleAppendToTarget(picked); }}
        multiple
        className="hidden"
      />

      {/* LEFT SIDEBAR */}
      <aside className={`${sidebarCollapsed ? 'w-16' : 'w-60'} bg-[#0c0f22]/85 backdrop-blur-md border-r border-[#1e2548] flex flex-col justify-between shrink-0 h-screen sticky top-0 transition-all`}>
        <div className="flex flex-col overflow-y-auto">
          {/* BRAND */}
          <div className="px-4 py-3.5 flex items-center justify-between border-b border-[#1e2548]">
            {!sidebarCollapsed ? (
              <div className="flex items-center gap-2 min-w-0">
                <div className="w-6 h-6 rounded bg-gradient-to-br from-[#6d4aff] to-[#22d3ee] shadow-sm shadow-[#0ea5e9]/30 flex items-center justify-center text-[10px] font-black text-white shrink-0">C</div>
                <span className="text-xs font-black tracking-wider text-white truncate">COCESKI STUDIO</span>
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-gradient-to-r from-[#6d4aff] to-[#22d3ee] text-white font-mono font-bold shrink-0">v3</span>
              </div>
            ) : (
              <div className="w-7 h-7 mx-auto rounded bg-gradient-to-br from-[#6d4aff] to-[#22d3ee] shadow-sm shadow-[#0ea5e9]/30 flex items-center justify-center text-xs font-black text-white">C</div>
            )}
          </div>

          {/* NAVIGATION */}
          <div className="p-2.5 flex flex-col gap-5 text-xs font-medium">
            <div className="flex flex-col gap-1">
              {!sidebarCollapsed && <span className="text-[10px] font-mono text-slate-500 uppercase tracking-wider px-2">SET</span>}
              <button
                onClick={() => setActiveView('home')}
                className={`flex items-center gap-2.5 px-2.5 py-2 rounded-lg transition-colors ${activeView === 'home' ? 'bg-[#6d4aff] text-white font-bold' : 'hover:bg-[#12162e]/85 text-slate-300'}`}
                title="Почетна"
              >
                <Home className="w-4 h-4 shrink-0 text-current" />
                {!sidebarCollapsed && <span className="truncate">Почетна</span>}
              </button>
              <button
                onClick={() => setActiveView('organizer')}
                className={`flex items-center gap-2.5 px-2.5 py-2 rounded-lg transition-colors ${activeView === 'organizer' ? 'bg-[#6d4aff] text-white font-bold' : 'hover:bg-[#12162e]/85 text-slate-300'}`}
                title="Распределување"
              >
                <Layers className="w-4 h-4 shrink-0 text-current" />
                {!sidebarCollapsed && <span className="truncate">Распределување</span>}
              </button>
              <button
                onClick={() => setActiveView('transfer')}
                className={`flex items-center gap-2.5 px-2.5 py-2 rounded-lg transition-colors ${activeView === 'transfer' ? 'bg-[#6d4aff] text-white font-bold' : 'hover:bg-[#12162e]/85 text-slate-300'}`}
                title="Пренесување и конвертирање"
              >
                <ArrowRightLeft className="w-4 h-4 shrink-0 text-current" />
                {!sidebarCollapsed && <span className="truncate">Пренесување и конве...</span>}
              </button>
              <button
                onClick={() => setActiveView('compare')}
                className={`flex items-center gap-2.5 px-2.5 py-2 rounded-lg transition-colors ${activeView === 'compare' ? 'bg-[#6d4aff] text-white font-bold' : 'hover:bg-[#12162e]/85 text-slate-300'}`}
                title="Споредба на сетови"
              >
                <Database className={`w-4 h-4 shrink-0 ${activeView === 'compare' ? 'text-white' : 'text-[#8b7cff]'}`} />
                {!sidebarCollapsed && <span className="truncate">Споредба на сетови</span>}
              </button>
            </div>

            <div className="flex flex-col gap-1">
              {!sidebarCollapsed && <span className="text-[10px] font-mono text-slate-500 uppercase tracking-wider px-2">ГРАДИТЕЛ НА СЕТ</span>}
              <button
                onClick={() => { handleClearTarget(); setActiveView('transfer'); }}
                className="flex items-center gap-2.5 px-2.5 py-2 rounded-lg hover:bg-[#12162e]/85 text-slate-300"
                title="Нов сет од нула"
              >
                <Plus className="w-4 h-4 shrink-0 text-[#8b7cff]" />
                {!sidebarCollapsed && <span className="truncate">Нов сет од нула</span>}
              </button>
              <button
                onClick={() => addFilesInputRef.current?.click()}
                className="flex items-center gap-2.5 px-2.5 py-2 rounded-lg hover:bg-[#12162e]/85 text-slate-300"
                title="Додај во мојот сет"
              >
                <Upload className="w-4 h-4 shrink-0 text-[#8b7cff]" />
                {!sidebarCollapsed && <span className="truncate">Додај во мојот сет</span>}
              </button>
            </div>

            <div className="flex flex-col gap-1">
              {!sidebarCollapsed && <span className="text-[10px] font-mono text-slate-500 uppercase tracking-wider px-2">ПРО АЛАТКИ</span>}
              {[
                { id: 'normalizer', label: 'GA Нивелатор' },
                { id: 'dktuner', label: 'GA DK Tuner' },
                { id: 'samples', label: 'GA Sample Manager' },
                { id: 'magic', label: 'GA Magic' },
                { id: 'event_editor', label: 'GA Event Editor' },
                { id: 'drumlab', label: 'GA DrumLab' },
              ].map(tool => (
                <button
                  key={tool.id}
                  onClick={() => {
                    if (tool.id === 'magic') {
                      setActiveView('transfer');
                      handleGaMagic();
                    } else {
                      setActiveView(tool.id as SidebarView);
                    }
                  }}
                  className={`flex items-center gap-2.5 px-2.5 py-1.5 rounded-lg transition-colors ${activeView === tool.id ? 'bg-[#6d4aff]/20 text-[#8b7cff] font-bold' : 'hover:bg-[#12162e]/85 text-slate-400 hover:text-slate-200'}`}
                  title={tool.label}
                >
                  <Wrench className="w-3.5 h-3.5 shrink-0 text-slate-500" />
                  {!sidebarCollapsed && <span className="truncate">{tool.label}</span>}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="p-3 border-t border-[#1e2548] flex flex-col gap-2 text-[11px] text-slate-500">
          {sourceSet && (
            <button
              onClick={() => {
                setSourceSet(null);
                setSelectedSourceIds(new Set());
                notify('info', 'Изворниот сет е затворен.');
              }}
              className="flex items-center gap-2 px-2 py-1 rounded hover:bg-[#12162e]/85 hover:text-rose-400 text-left"
            >
              <X className="w-3.5 h-3.5 shrink-0" />
              {!sidebarCollapsed && <span>{t.closeSet}</span>}
            </button>
          )}
          <button
            onClick={() => setSidebarCollapsed(v => !v)}
            className="flex items-center gap-2 px-2 py-1 rounded hover:bg-[#12162e]/85 hover:text-white text-left"
          >
            {sidebarCollapsed ? <ChevronRight className="w-3.5 h-3.5 mx-auto" /> : <><ChevronLeft className="w-3.5 h-3.5" /><span>{t.collapseMenu}</span></>}
          </button>
        </div>
      </aside>

      {/* MAIN CONTAINER */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* TOP HEADER */}
        <header className="h-14 bg-[#0c0f22]/85 backdrop-blur-md border-b border-[#1e2548] px-5 flex items-center justify-between shrink-0 gap-4">
          <div className="flex items-center gap-2.5 shrink-0">
            <span className="px-2 py-1 rounded bg-[#12162e]/85 border border-[#262e57] text-[11px] font-bold text-white font-mono">
              {sourceSet ? `${sourceModel.toUpperCase()} SET` : t.appSub}
            </span>
            <span className="text-xs font-bold text-white truncate max-w-[180px]">
              {sourceSet ? sourceSet.setName : 'COCESKI PA SET CONVERTER'}
            </span>
          </div>

          <div className="flex-1 max-w-md relative">
            <Search className="w-4 h-4 text-slate-500 absolute left-3 top-2" />
            <input
              ref={globalSearchRef}
              type="text"
              value={globalSearch}
              onChange={e => setGlobalSearch(e.target.value)}
              placeholder={t.globalSearch}
              className="w-full bg-[#12162e]/85 border border-[#262e57] rounded-lg pl-9 pr-14 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-[#6d4aff]"
            />
            <span className="absolute right-2.5 top-1.5 text-[10px] text-slate-500 font-mono bg-[#1a2042] px-1.5 py-0.5 rounded">Ctrl+K</span>
          </div>

          <div className="flex items-center gap-2.5 text-xs font-medium shrink-0">
            <button onClick={() => setShowGuideModal(true)} className="text-slate-400 hover:text-white flex items-center gap-1 whitespace-nowrap">
              <HelpCircle className="w-3.5 h-3.5" /> {t.guide}
            </button>
            <div className="flex items-center bg-[#12162e]/85 border border-[#262e57] rounded-lg p-0.5 gap-0.5">
              {(['MK', 'SRB', 'EN'] as const).map(l => (
                <button
                  key={l}
                  onClick={() => setLang(l)}
                  className={`px-2 py-0.5 rounded text-[11px] font-bold transition-colors ${lang === l ? 'bg-[#6d4aff] text-white' : 'text-slate-400 hover:text-white'}`}
                >
                  {l}
                </button>
              ))}
            </div>
            <button
              onClick={() => setShowOfflineExeModal(true)}
              className="px-3 py-1.5 bg-[#0ea5e9] hover:bg-[#0284c7] text-white font-bold rounded-lg shadow shadow-cyan-500/20 whitespace-nowrap flex items-center gap-1.5 transition-colors"
              title="Направете ја апликацијата како Windows .EXE апликација за работа офлајн со драјвери"
            >
              <Cpu className="w-3.5 h-3.5" /> PC .EXE / Offline
            </button>
            <button
              onClick={() => openLicensePrompt(isDemoExpired ? 'expired' : 'manual')}
              className={`px-3.5 py-1.5 font-bold rounded-lg shadow whitespace-nowrap flex items-center gap-1.5 transition-colors ${
                activatedLicense
                  ? 'bg-gradient-to-r from-[#6d4aff] to-[#22d3ee] text-white font-black'
                  : isDemoExpired
                  ? 'bg-rose-600 hover:bg-rose-500 text-white animate-pulse'
                  : 'bg-[#6d4aff] hover:bg-[#5b37ee] text-white'
              }`}
              title={activatedLicense ? `Активирана лиценца: ${activatedLicense}` : 'Внесете License Code за активација'}
            >
              {activatedLicense ? (
                <>
                  <CheckCircle className="w-3.5 h-3.5" /> PRO ЛИЦЕНЦА
                </>
              ) : isDemoExpired ? (
                <>
                  <Lock className="w-3.5 h-3.5" /> DEMO ИСТЕЧЕ
                </>
              ) : (
                <>
                  <KeyRound className="w-3.5 h-3.5" /> DEMO · {formatRemainingTime(demoRemainingMs)}
                </>
              )}
            </button>
          </div>
        </header>

        {/* INLINE ANIMATED LOADING PROGRESS STRIP */}
        {loadingProgress && (
          <div className="bg-[#0c0f22] border-b border-[#6d4aff]/40 px-5 py-2 flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-[11px] font-mono">
              <span className="text-[#8b7cff] font-bold flex items-center gap-2">
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                {loadingProgress.phase}
                {loadingProgress.currentFile ? <span className="text-slate-400 font-normal truncate max-w-[260px]">· {loadingProgress.currentFile}</span> : null}
              </span>
              <span className="text-white font-bold tabular-nums">
                {loadingProgress.processed} / {loadingProgress.total} ({loadingProgress.percent}%)
              </span>
            </div>
            <div className="w-full h-2 bg-[#12162e]/85 rounded-full overflow-hidden border border-[#262e57]">
              <div
                className="h-full bg-gradient-to-r from-[#6d4aff] via-[#4f46e5] to-[#22d3ee] transition-all duration-150 ease-out"
                style={{ width: `${Math.max(3, loadingProgress.percent)}%` }}
              />
            </div>
          </div>
        )}

        {/* TOP STATS BAR */}
        <div className="bg-[#12162e]/75 backdrop-blur-sm border-b border-[#262e57] px-5 py-2.5 flex flex-wrap items-center justify-between gap-4 text-xs font-mono">
          <div className="flex items-center gap-6 flex-wrap">
            {sourceSet && (
              <>
                <div className="flex flex-col gap-0.5 pr-2">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="px-2 py-0.5 rounded bg-[#6d4aff]/20 border border-[#6d4aff]/40 text-[9px] font-bold text-[#8b7cff] uppercase tracking-wider">
                      {sourceModel.toUpperCase()} SET {sourceSet.detectedModelHint === 'Pa5X' ? '(.KST)' : '(.SET)'}
                    </span>
                    {sourceSet.detectedFolders.length > 0 && (
                      <span
                        className="px-1.5 py-0.5 rounded bg-cyan-400/15 border border-cyan-400/35 text-[9px] font-bold text-cyan-300"
                        title={`Препознаени папки: ${sourceSet.detectedFolders.join(', ')}${sourceSet.detectionReasons.length ? ' · ' + sourceSet.detectionReasons.join(' | ') : ''}`}
                      >
                        АВТО · {sourceSet.detectedFolders.length} папки
                      </span>
                    )}
                  </div>
                  <span className="text-lg font-black text-white font-sans tracking-tight leading-tight truncate max-w-[220px]">
                    {sourceSet.setName}
                  </span>
                </div>
                <div className="h-8 w-[1px] bg-[#262e57]"></div>
              </>
            )}

            <div>
              <span className="text-lg font-black text-white block tabular-nums leading-tight">{sourceSet ? sourceSet.styles.length : 0}</span>
              <span className="text-[10px] text-slate-400">ритми</span>
            </div>
            <div className="h-7 w-[1px] bg-[#262e57]"></div>
            <div>
              <span className="text-lg font-black text-white block tabular-nums leading-tight">{sourceSet ? sourceSet.performances.length : 0}</span>
              <span className="text-[10px] text-slate-400">Keyboard Set-ови</span>
            </div>
            <div className="h-7 w-[1px] bg-[#262e57]"></div>
            <div>
              <span className="text-lg font-black text-white block tabular-nums leading-tight">{sourceSet ? sourceSet.sounds.length : 0}</span>
              <span className="text-[10px] text-slate-400">звуци</span>
            </div>
            <div className="h-7 w-[1px] bg-[#262e57]"></div>
            <div>
              <div className="flex items-baseline gap-1.5">
                <span className="text-lg font-black text-[#22d3ee] tabular-nums leading-tight">{sourceSizeMb.toFixed(1)} MB</span>
              </div>
              <span className="text-[10px] text-slate-400 block">
                семплови од {(KORG_MODELS.find(m => m.id === sourceModel)?.ramMb || 4096).toLocaleString('de-DE')} MB
              </span>
              {/* Segmented LED Progress Bar */}
              <div className="flex items-center gap-[2px] mt-1">
                {(() => {
                  const totalSegs = 28;
                  const ramLim = Math.max(1, KORG_MODELS.find(m => m.id === sourceModel)?.ramMb || 4096);
                  const ratio = Math.min(1, sourceSizeMb / ramLim);
                  const litCount = Math.round(ratio * totalSegs);
                  return Array.from({ length: totalSegs }).map((_, i) => (
                    <span
                      key={i}
                      className={`w-1.5 h-2 rounded-[1px] ${
                        i < litCount
                          ? ratio > 0.9 ? 'bg-rose-500' : i >= totalSegs * 0.65 ? 'bg-[#0ea5e9]' : 'bg-[#6d4aff]'
                          : 'bg-[#262e57]'
                      }`}
                    />
                  ));
                })()}
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-0.5 text-xs">
            <span className="text-[9px] text-slate-500 uppercase tracking-wider">МОДЕЛ НА КЛАВИЈАТУРАТА</span>
            <select
              value={sourceModel}
              onChange={e => setSourceModel(e.target.value)}
              className="bg-[#0c0f22] border border-[#262e57] rounded-lg px-3 py-1.5 font-bold text-white text-xs"
            >
              {KORG_MODELS.map(m => (
                <option key={m.id} value={m.id}>
                  Korg {m.name}{sourceSet && sourceSet.detectedModelHint === m.id ? ' (препознаено)' : ''}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* STATUS BANNER */}
        {statusBanner && (
          <div className={`px-5 py-2 text-xs flex items-center justify-between border-b ${
            statusBanner.type === 'error'
              ? 'bg-rose-950/60 border-rose-500/40 text-rose-200'
              : statusBanner.type === 'success'
                ? 'bg-[#12162e]/85 border-[#22d3ee]/50 text-cyan-200'
                : 'bg-[#12162e]/85 border-[#6d4aff]/40 text-slate-200'
          }`}>
            <span>{statusBanner.text}</span>
            <button onClick={() => setStatusBanner(null)} className="p-0.5 hover:text-white"><X className="w-3.5 h-3.5" /></button>
          </div>
        )}

        {/* ==================== VIEW: HOME (SCREEN 1 CLONE) ==================== */}
        {activeView === 'home' && (
          <div
            onDragOver={e => e.preventDefault()}
            onDrop={e => handlePanelFileDrop(e, 'left')}
            className="flex-1 p-6 md:p-10 flex flex-col items-center overflow-y-auto"
          >
            <div className="w-full max-w-4xl flex flex-col gap-6">
              {/* 3 STEPS ROW */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div
                  onClick={() => sourceFolderInputRef.current?.click()}
                  className="bg-[#12162e]/85 border-2 border-[#6d4aff] rounded-xl p-3.5 flex items-center gap-3 text-xs cursor-pointer shadow"
                >
                  <span className="w-6 h-6 rounded-full bg-[#6d4aff] text-white font-black flex items-center justify-center shrink-0">1</span>
                  <div>
                    <strong className="text-white block">{t.step1}</strong>
                    <span className="text-slate-400 text-[11px]">Вчитајте сет или пребарајте го компјутерот</span>
                  </div>
                </div>
                <div
                  onClick={() => setActiveView('transfer')}
                  className="bg-[#12162e]/85 border border-[#262e57] hover:border-slate-600 rounded-xl p-3.5 flex items-center gap-3 text-xs cursor-pointer"
                >
                  <span className="w-6 h-6 rounded-full bg-[#262e57] text-slate-300 font-bold flex items-center justify-center shrink-0">2</span>
                  <div>
                    <strong className="text-white block">{t.step2}</strong>
                    <span className="text-slate-400 text-[11px]">{t.step2Sub}</span>
                  </div>
                </div>
                <div
                  onClick={() => setActiveView('transfer')}
                  className="bg-[#12162e]/85 border border-[#262e57] hover:border-slate-600 rounded-xl p-3.5 flex items-center gap-3 text-xs cursor-pointer"
                >
                  <span className="w-6 h-6 rounded-full bg-[#262e57] text-slate-300 font-bold flex items-center justify-center shrink-0">3</span>
                  <div>
                    <strong className="text-white block">{t.step3}</strong>
                    <span className="text-slate-400 text-[11px]">{t.step3Sub}</span>
                  </div>
                </div>
              </div>

              {/* PRIMARY ACTION BUTTONS */}
              <div className="flex flex-wrap items-center gap-2.5 text-xs">
                <button
                  onClick={() => sourceFolderInputRef.current?.click()}
                  className="px-4 py-2.5 bg-gradient-to-r from-[#6d4aff] via-[#4f46e5] to-[#0ea5e9] hover:opacity-95 text-white font-bold rounded-xl flex items-center gap-2 shadow-lg shadow-[#6d4aff]/30"
                >
                  <Folder className="w-4 h-4" /> Вчитај SET 1 (.SET / .KST)
                </button>
                <button
                  onClick={() => targetFolderInputRef.current?.click()}
                  className="px-4 py-2.5 bg-[#0ea5e9] hover:bg-[#0284c7] text-white font-bold rounded-xl flex items-center gap-2 shadow-lg shadow-cyan-500/20"
                >
                  <Folder className="w-4 h-4" /> Вчитај SET 2 (Десно)
                </button>
                <button
                  onClick={() => sourceZipInputRef.current?.click()}
                  className="px-4 py-2.5 bg-[#12162e]/85 hover:bg-[#1a2042] border border-[#262e57] text-slate-200 font-bold rounded-xl flex items-center gap-2"
                >
                  <Upload className="w-4 h-4 text-[#8b7cff]" /> Вчитај .ZIP архива
                </button>
                <button
                  onClick={() => {
                    notify('info', 'Локална режим: Изберете директно преку Google Drive Desktop синхронизираната папка на вашиот компјутер.');
                    sourceFolderInputRef.current?.click();
                  }}
                  className="px-4 py-2.5 bg-[#12162e]/85 hover:bg-[#1a2042] border border-[#262e57] text-slate-200 font-semibold rounded-xl flex items-center gap-2"
                >
                  <Cloud className="w-4 h-4 text-slate-400" /> Google Drive
                </button>
                <button
                  onClick={() => setActiveView('transfer')}
                  className="px-4 py-2.5 bg-[#12162e]/85 hover:bg-[#1a2042] border border-[#262e57] text-slate-200 font-semibold rounded-xl flex items-center gap-2"
                >
                  <ArrowRightLeft className="w-4 h-4 text-[#22d3ee]" /> Отвори SET 1 ↔ SET 2 (Лево / Десно)
                </button>
                <button
                  onClick={() => setShowCompatModal(true)}
                  className="px-4 py-2.5 bg-[#12162e]/85 hover:bg-[#1a2042] border border-[#262e57] text-slate-200 font-semibold rounded-xl"
                >
                  {t.compatibility}
                </button>
              </div>

              {/* 3 INFO CARDS */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                <div className="bg-[#12162e]/85 border border-[#262e57] rounded-xl p-4 flex items-start gap-3">
                  <span className="w-5 h-5 rounded-full bg-[#6d4aff]/20 text-[#8b7cff] font-bold flex items-center justify-center shrink-0 text-[11px]">1</span>
                  <div>
                    <strong className="text-white block mb-1">Отвори сет</strong>
                    <span className="text-slate-400 text-[11px] leading-relaxed">Изберете ја папката на сетот на USB стик или на овој компјутер (автоматски го препознава моделот).</span>
                  </div>
                </div>
                <div className="bg-[#12162e]/85 border border-[#262e57] rounded-xl p-4 flex items-start gap-3">
                  <span className="w-5 h-5 rounded-full bg-cyan-400/20 text-[#22d3ee] font-bold flex items-center justify-center shrink-0 text-[11px]">2</span>
                  <div>
                    <strong className="text-white block mb-1">Изберете ги Вашите ритми</strong>
                    <span className="text-slate-400 text-[11px] leading-relaxed">Подредете ги ритмите и Keyboard Set-овите со влечење (Drag & Drop) меѓу два сета.</span>
                  </div>
                </div>
                <div className="bg-[#12162e]/85 border border-[#262e57] rounded-xl p-4 flex items-start gap-3">
                  <span className="w-5 h-5 rounded-full bg-[#6d4aff]/20 text-[#8b7cff] font-bold flex items-center justify-center shrink-0 text-[11px]">3</span>
                  <div>
                    <strong className="text-white block mb-1">Зачувај за избраниот модел</strong>
                    <span className="text-slate-400 text-[11px] leading-relaxed">При извоз изберете за кој Korg Pa модел да се зачува со точните папки и подесувања.</span>
                  </div>
                </div>
              </div>

              {/* RECENTLY OPENED TABLE (REAL LOCALSTORAGE ONLY) */}
              <div className="flex flex-col gap-2">
                <span className="text-[11px] font-mono text-slate-400 uppercase tracking-wider">
                  {t.recentSets} ({recentSets.length})
                </span>
                <div className="bg-[#12162e]/85 border border-[#262e57] rounded-xl overflow-hidden text-xs">
                  <div className="grid grid-cols-12 px-4 py-2.5 bg-[#0c0f22] border-b border-[#262e57] text-[10px] font-mono text-slate-500 uppercase">
                    <span className="col-span-4">СЕТ</span>
                    <span className="col-span-2">МОДЕЛ</span>
                    <span className="col-span-3">СТАВКИ / ГОЛЕМИНА</span>
                    <span className="col-span-2">ОТВОРЕНО</span>
                    <span className="col-span-1 text-right">ДЕЈСТВО</span>
                  </div>
                  {recentSets.length === 0 ? (
                    <div className="px-4 py-6 text-center text-slate-500 text-xs">
                      Сè уште нема отворени сетови. Вчитајте .SET папка или .ZIP фајл за да започнете.
                    </div>
                  ) : (
                    recentSets.map((r, i) => (
                      <div key={i} className="grid grid-cols-12 items-center px-4 py-2.5 border-b border-[#262e57]/50 last:border-b-0 hover:bg-[#1a2042]/40">
                        <span className="col-span-4 font-bold text-white truncate pr-2">{r.name}</span>
                        <span className="col-span-2">
                          <span className="px-2 py-0.5 rounded bg-[#0c0f22] border border-[#262e57] font-mono text-[10px] text-slate-300">{r.model}</span>
                        </span>
                        <span className="col-span-3 font-mono text-[11px] text-slate-400">
                          {r.stylesCount} ритми · {r.sizeMb} MB
                        </span>
                        <span className="col-span-2 font-mono text-[11px] text-slate-500 truncate">{r.openedAt}</span>
                        <div className="col-span-1 flex items-center justify-end gap-1">
                          <button
                            onClick={() => sourceFolderInputRef.current?.click()}
                            className="px-2 py-1 rounded bg-[#262e57] hover:bg-[#6d4aff] text-white hover:text-white text-[10px] font-bold transition-colors"
                          >
                            Отвори
                          </button>
                          <button
                            onClick={() => {
                              const filtered = recentSets.filter((_, idx) => idx !== i);
                              setRecentSets(filtered);
                              localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(filtered));
                            }}
                            className="p-1 text-slate-500 hover:text-rose-400"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>

              {/* EXPANDABLE ABOUT PROGRAM */}
              <div className="border-t border-[#1e2548] pt-3">
                <button
                  onClick={() => setShowAboutProgram(v => !v)}
                  className="text-[11px] font-mono font-bold text-slate-400 hover:text-white flex items-center gap-1.5"
                >
                  <span>{showAboutProgram ? '▼' : '▶'} ЗА ПРОГРАМАТА</span>
                </button>
                {showAboutProgram && (
                  <div className="mt-2 bg-[#12162e]/85 border border-[#262e57] rounded-xl p-4 text-xs text-slate-300 leading-relaxed">
                    <strong>COCESKI PA SET CONVERTER (Workstation Edition)</strong> е целосно локална апликација за Korg Pa300, Pa600, Pa700, Pa800, Pa900, Pa1000, Pa2X, Pa3X, Pa4X и Pa5X. Поддржува двоен пренос (Drag & Drop), реално бинарно читање на .STY / .PCG / .KMP / .KSF фајлови, GA Нивелатор, GA DK Tuner, GA Sample Manager (WAV извоз), GA Event Editor и GA DrumLab.
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* ==================== VIEW: DUAL TRANSFER STUDIO ==================== */}
        {activeView === 'transfer' && (
          <div className="flex-1 flex flex-col min-h-0 bg-transparent overflow-y-auto">
            {/* STEPS & TARGET MODEL CARDS */}
            <div className="p-5 pb-3 flex flex-col gap-4">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div
                  onClick={() => sourceFolderInputRef.current?.click()}
                  className={`bg-[#12162e]/85 border rounded-xl p-3 flex items-center gap-3 text-xs cursor-pointer transition-colors ${sourceSet ? 'border-[#22d3ee]/60' : 'border-[#6d4aff]'}`}
                >
                  <span className={`w-5 h-5 rounded-full font-bold flex items-center justify-center shrink-0 ${sourceSet ? 'bg-[#0ea5e9] text-white' : 'bg-[#6d4aff] text-white'}`}>
                    {sourceSet ? '✓' : '1'}
                  </span>
                  <div className="min-w-0">
                    <strong className="text-white block">{t.step1}</strong>
                    <span className="text-slate-400 text-[10px] truncate block">{sourceSet ? sourceSet.setName : t.step1Sub}</span>
                  </div>
                </div>
                <div className="bg-[#12162e]/85 border-2 border-[#6d4aff] rounded-xl p-3 flex items-center gap-3 text-xs shadow">
                  <span className="w-5 h-5 rounded-full bg-[#6d4aff] text-white font-bold flex items-center justify-center shrink-0">2</span>
                  <div>
                    <strong className="text-white block">{t.step2}</strong>
                    <span className="text-slate-300 text-[10px]">Korg {targetModel}</span>
                  </div>
                </div>
                <div
                  onClick={() => handleExportZip()}
                  className="bg-[#12162e]/85 border border-[#262e57] hover:border-[#6d4aff]/60 rounded-xl p-3 flex items-center gap-3 text-xs cursor-pointer"
                >
                  <span className="w-5 h-5 rounded-full bg-[#262e57] text-slate-300 font-bold flex items-center justify-center shrink-0">3</span>
                  <div>
                    <strong className="text-white block">{t.step3}</strong>
                    <span className="text-slate-500 text-[10px]">{t.step3Sub}</span>
                  </div>
                </div>
              </div>

              {/* MODEL CARDS ROW */}
              <div>
                <div className="flex items-center justify-between mb-2">
                  <h3 className="text-xs font-mono font-bold text-slate-400 uppercase tracking-wider">{t.whichModel}</h3>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => sourceFolderInputRef.current?.click()}
                      className="px-3 py-1 bg-[#6d4aff] hover:bg-[#5b37ee] text-white font-bold text-[11px] rounded-lg flex items-center gap-1.5"
                    >
                      <Folder className="w-3.5 h-3.5" /> {t.loadFolder}
                    </button>
                    <button
                      onClick={() => sourceZipInputRef.current?.click()}
                      className="px-3 py-1 bg-[#12162e]/85 hover:bg-[#1a2042] border border-[#262e57] text-slate-200 font-bold text-[11px] rounded-lg flex items-center gap-1.5"
                    >
                      <Upload className="w-3.5 h-3.5" /> {t.loadZip}
                    </button>
                  </div>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
                  {KORG_MODELS.slice(0, 6).map(m => {
                    const isSelected = targetModel === m.id;
                    const fits = !sourceSet || m.ramMb === 0 ? true : sourceSizeMb <= m.ramMb;
                    const warnText = !sourceSet
                      ? 'Вчитај сет за проверка'
                      : m.id === sourceModel
                        ? 'Ист модел'
                        : fits
                          ? `Собира (${sourceSizeMb.toFixed(1)} / ${m.ramMb} MB)`
                          : `Сетот е поголем (${sourceSizeMb.toFixed(1)} / ${m.ramMb} MB)`;

                    return (
                      <div
                        key={m.id}
                        onClick={() => { setTargetModel(m.id); setTargetRamVariantIdx(0); }}
                        className={`p-3 rounded-xl border cursor-pointer flex flex-col gap-1 transition-all ${
                          isSelected ? 'bg-[#12162e]/85 border-[#6d4aff] shadow-md ring-1 ring-[#6d4aff]' : 'bg-[#12162e]/85 border-[#262e57] hover:border-slate-700'
                        }`}
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-bold text-xs text-white">{m.name}</span>
                          <span className="text-[9px] font-mono text-slate-400">{m.id}</span>
                        </div>
                        <span className="text-[10px] font-mono text-[#8b7cff] font-semibold">{m.ramLabel}</span>
                        <span className={`text-[9px] truncate ${!sourceSet ? 'text-slate-500' : m.id === sourceModel ? 'text-slate-400' : fits ? 'text-[#22d3ee]' : 'text-[#8b7cff]'}`}>
                          {warnText}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* CONTROLS ROW */}
            <div className="px-5 py-2.5 bg-[#0c0f22] border-y border-[#262e57] flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-3 flex-wrap">
                <div className="flex flex-col gap-0.5">
                  <span className="text-[9px] font-mono text-slate-500 uppercase">ПРЕНЕСИ НА МОДЕЛ</span>
                  <select
                    value={targetModel}
                    onChange={e => { setTargetModel(e.target.value); setTargetRamVariantIdx(0); }}
                    className="bg-[#12162e]/85 border border-[#262e57] rounded px-2.5 py-1 font-bold text-white"
                  >
                    {KORG_MODELS.map(m => <option key={m.id} value={m.id}>Korg {m.name}</option>)}
                  </select>
                </div>
                <div className="flex flex-col gap-0.5">
                  <span className="text-[9px] font-mono text-slate-500 uppercase">РАМ НА ЦЕЛНАТА КЛАВИЈАТУРА</span>
                  <select
                    value={targetRamVariantIdx}
                    onChange={e => setTargetRamVariantIdx(parseInt(e.target.value, 10))}
                    className="bg-[#12162e]/85 border border-[#262e57] rounded px-2.5 py-1 font-bold text-white"
                  >
                    {currentTargetModelSpec.ramVariants.map((rv, idx) => (
                      <option key={idx} value={idx}>{rv.label}</option>
                    ))}
                  </select>
                </div>
                <button
                  onClick={() => setShowCompatModal(true)}
                  className="px-3 py-1.5 bg-[#12162e]/85 hover:bg-[#1a2042] border border-[#262e57] rounded text-slate-300 font-semibold mt-3"
                >
                  {t.compatibility}
                </button>
              </div>

              <div className="flex items-center gap-3 flex-wrap">
                <label className="flex items-center gap-1.5 text-cyan-300 font-semibold cursor-pointer text-[11px]" title="Секој ритам се префрла во истата банка (User 1 ➔ User 1, Favorite 2 ➔ Favorite 2)">
                  <input type="checkbox" checked={optPreserveOriginalBanks} onChange={e => setOptPreserveOriginalBanks(e.target.checked)} className="accent-[#22d3ee]" />
                  <span>1:1 Оригинални банки (User 1 ➔ User 1, Favorite 2 ➔ Favorite 2)</span>
                </label>
                <label className="flex items-center gap-1.5 text-slate-200 font-semibold cursor-pointer text-[11px]" title="При влечење на ритам, автоматски ги префрла и неговите семплови, PCG звуци, Keyboard Set-ови и подесувања">
                  <input type="checkbox" checked={optAutoCopySounds} onChange={e => setOptAutoCopySounds(e.target.checked)} className="accent-[#6d4aff]" />
                  <span>Автоматски префрли сè со стилот (семплови, PCG, KBS и подесувања)</span>
                </label>
                <label className="flex items-center gap-1.5 text-slate-300 cursor-pointer text-[11px]">
                  <input type="checkbox" checked={optKeepTempo} onChange={e => setOptKeepTempo(e.target.checked)} className="accent-[#6d4aff]" />
                  <span>Keep Tempo</span>
                </label>
                <label className="flex items-center gap-1.5 text-slate-300 cursor-pointer text-[11px]">
                  <input type="checkbox" checked={optTranslateSounds} onChange={e => setOptTranslateSounds(e.target.checked)} className="accent-[#6d4aff]" />
                  <span>Translate Sounds</span>
                </label>
                <label className="flex items-center gap-1.5 text-slate-300 cursor-pointer text-[11px]">
                  <input type="checkbox" checked={optTranslateDrumKit} onChange={e => setOptTranslateDrumKit(e.target.checked)} className="accent-[#6d4aff]" />
                  <span>DrumKit</span>
                </label>
                <label className="flex items-center gap-1.5 text-slate-300 cursor-pointer text-[11px]">
                  <input type="checkbox" checked={optOverwrite} onChange={e => setOptOverwrite(e.target.checked)} className="accent-[#6d4aff]" />
                  <span>Overwrite</span>
                </label>

                <div className={`px-2.5 py-1 rounded border font-mono text-[11px] ${isTargetRamExceeded ? 'bg-rose-950/60 border-rose-500 text-rose-300' : 'bg-[#12162e]/85 border-[#262e57] text-slate-300'}`}>
                  RAM: <strong>{targetRamUsedMb.toFixed(1)}</strong> / {currentTargetRamLimitMb} MB
                </div>

                <button
                  onClick={handleReplicateFullSet}
                  className="px-3.5 py-1.5 bg-gradient-to-r from-[#0ea5e9] to-rose-600 hover:from-[#0284c7] hover:to-rose-500 text-white font-bold rounded-lg shadow shadow-cyan-500/20 text-xs flex items-center gap-1.5"
                  title="Пресликајте го целиот сет 100% со сите семплови, PCG и звуци (400MB -> 400MB без загуба)"
                >
                  <RefreshCw className="w-3.5 h-3.5" /> Пресликај цел сет (100%)
                </button>

                <button
                  onClick={handleGaMagic}
                  className="px-3.5 py-1.5 bg-gradient-to-r from-[#6d4aff] to-[#22d3ee] hover:opacity-90 text-white font-black rounded-lg shadow text-xs"
                >
                  GA MAGIC
                </button>
              </div>
            </div>

            {/* DUAL SET 1 (LEFT) vs SET 2 (RIGHT) OVERVIEW & QUICK LOAD BAR */}
            <div className="px-5 py-2.5 bg-[#0c0f22]/75 border-b border-[#262e57] grid grid-cols-1 lg:grid-cols-2 gap-3 text-xs">
              <div className="bg-[#12162e]/85 border border-[#6d4aff]/40 rounded-xl px-3.5 py-2 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="px-1.5 py-0.5 rounded bg-[#6d4aff]/20 text-[#8b7cff] font-mono text-[10px] font-bold">SET 1 (ЛЕВО)</span>
                    <strong className="text-white truncate">{sourceSet ? sourceSet.setName : 'Нема вчитан SET 1'}</strong>
                  </div>
                  <div className="flex flex-wrap gap-2.5 text-[10px] font-mono text-slate-400 mt-1">
                    <span>Style: <strong className="text-white">{sourceSet?.styles.length || 0}</strong></span>
                    <span>KBS: <strong className="text-white">{sourceSet?.performances.length || 0}</strong></span>
                    <span>PCG: <strong className="text-white">{sourcePcgSounds.length}</strong></span>
                    <span>Семплови: <strong className="text-white">{sourceSamples.length}</strong></span>
                    <span className="text-[#8b7cff]">{sourceSizeMb.toFixed(1)} MB</span>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    onClick={() => sourceFolderInputRef.current?.click()}
                    className="px-2.5 py-1.5 bg-[#6d4aff] hover:bg-[#5b37ee] text-white font-bold text-[11px] rounded-lg flex items-center gap-1"
                  >
                    <Folder className="w-3 h-3" /> SET 1
                  </button>
                  <button
                    onClick={() => sourceZipInputRef.current?.click()}
                    className="px-2.5 py-1.5 bg-[#0c0f22] hover:bg-[#1a2042] border border-[#262e57] text-slate-200 font-bold text-[11px] rounded-lg flex items-center gap-1"
                  >
                    <Upload className="w-3 h-3" /> .ZIP
                  </button>
                </div>
              </div>

              <div className="bg-[#12162e]/85 border border-[#22d3ee]/40 rounded-xl px-3.5 py-2 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="px-1.5 py-0.5 rounded bg-cyan-400/20 text-[#22d3ee] font-mono text-[10px] font-bold">SET 2 (ДЕСНО)</span>
                    <strong className="text-white truncate">{targetSet ? targetSet.setName : `Нов сет (Korg ${targetModel})`}</strong>
                    {targetSet && targetSet.detectedFolders.length > 0 && (
                      <span className="px-1.5 py-0.5 rounded bg-[#6d4aff]/15 border border-[#6d4aff]/35 text-[9px] font-mono text-[#8b7cff]">
                        {targetSet.detectedModelHint || targetModel} · {targetSet.detectedFolders.length} папки
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-2.5 text-[10px] font-mono text-slate-400 mt-1">
                    <span>Style: <strong className="text-white">{targetAllTransferredStyles.length}</strong></span>
                    <span>KBS: <strong className="text-white">{targetPerformances.length}</strong></span>
                    <span>PCG: <strong className="text-white">{targetPcgSounds.length}</strong></span>
                    <span>Семплови: <strong className="text-white">{targetSamples.length}</strong></span>
                    <span className={isTargetRamExceeded ? 'text-rose-400 font-bold' : 'text-[#22d3ee]'}>{targetRamUsedMb.toFixed(1)} MB</span>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    onClick={() => targetFolderInputRef.current?.click()}
                    className="px-2.5 py-1.5 bg-[#0ea5e9] hover:bg-[#0284c7] text-white font-bold text-[11px] rounded-lg flex items-center gap-1"
                  >
                    <Folder className="w-3 h-3" /> SET 2
                  </button>
                  <button
                    onClick={() => targetZipInputRef.current?.click()}
                    className="px-2.5 py-1.5 bg-[#0c0f22] hover:bg-[#1a2042] border border-[#262e57] text-slate-200 font-bold text-[11px] rounded-lg flex items-center gap-1"
                  >
                    <Upload className="w-3 h-3" /> .ZIP
                  </button>
                  <button
                    onClick={handleClearTarget}
                    className="px-2 py-1.5 bg-[#0c0f22] hover:bg-rose-950/60 border border-[#262e57] rounded-lg text-slate-300 hover:text-rose-300 text-[11px]"
                    title={t.clearTarget}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>

            {/* TABS BAR */}
            <div className="px-5 py-2 bg-[#0c0f22] border-b border-[#262e57] flex flex-wrap items-center gap-2 text-xs">
              {[
                { id: 'styles', label: `Style / Ритми (${sourceSet?.styles.length || 0} ➔ ${targetAllTransferredStyles.length})` },
                { id: 'kbs', label: `Keyboard Set (${sourceSet?.performances.length || 0} ➔ ${targetPerformances.length})` },
                { id: 'pcg', label: `PCG Звуци (${sourcePcgSounds.length} ➔ ${targetPcgSounds.length})` },
                { id: 'samples', label: `Семплови (${sourceSamples.length} ➔ ${targetSamples.length})` },
                { id: 'mapping', label: t.soundMapping },
              ].map(tab => (
                <button
                  key={tab.id}
                  onClick={() => setCenterTab(tab.id as any)}
                  className={`px-3 py-1.5 rounded-lg font-semibold transition-colors ${centerTab === tab.id ? 'bg-[#6d4aff] text-white font-bold shadow' : 'hover:bg-[#12162e]/85 text-slate-400 hover:text-white'}`}
                >
                  {tab.label}
                </button>
              ))}

              <div className="ml-auto flex items-center gap-2">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-[#8b7cff] absolute left-2.5 top-2" />
                  <input
                    type="text"
                    placeholder="Пребарај во SET 1 (Лево)..."
                    value={sourceSearch}
                    onChange={e => setSourceSearch(e.target.value)}
                    className="bg-[#12162e]/85 border border-[#262e57] rounded-lg pl-8 pr-2.5 py-1 text-xs text-white focus:outline-none focus:border-[#6d4aff] w-44"
                  />
                </div>
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-[#22d3ee] absolute left-2.5 top-2" />
                  <input
                    type="text"
                    placeholder="Пребарај во SET 2 (Десно)..."
                    value={targetSearch}
                    onChange={e => setTargetSearch(e.target.value)}
                    className="bg-[#12162e]/85 border border-[#262e57] rounded-lg pl-8 pr-2.5 py-1 text-xs text-white focus:outline-none focus:border-[#22d3ee] w-44"
                  />
                </div>
              </div>
            </div>

            {/* LIVE STYLE + ORIGINAL SAMPLES AUDITION DECK */}
            {renderAuditionDeck()}

            {/* SUB-TAB: STYLES DUAL PANELS */}
            {centerTab === 'styles' && (
              <div className="flex-1 p-5 grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
                {/* LEFT PANEL: SOURCE SET */}
                <div
                  onDragOver={e => e.preventDefault()}
                  onDrop={e => handlePanelFileDrop(e, 'left')}
                  className="lg:col-span-5 bg-[#12162e]/85 border border-[#262e57] rounded-2xl p-4 flex flex-col gap-3 shadow-xl min-h-[480px]"
                >
                  <div className="flex items-center justify-between border-b border-[#262e57] pb-2.5 gap-2">
                    <div className="min-w-0">
                      <span className="text-[10px] font-mono text-[#8b7cff] uppercase tracking-widest block">{t.sourceSet}</span>
                      <h3 className="text-xs font-bold text-white truncate">
                        {sourceSet ? `${sourceSet.setName} (${sourceSet.styles.length} ритми)` : 'Нема вчитано сет'}
                      </h3>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        onClick={() => sourceFolderInputRef.current?.click()}
                        className="px-2.5 py-1 bg-[#6d4aff]/20 hover:bg-[#6d4aff]/30 text-[#8b7cff] border border-[#6d4aff]/40 text-[11px] font-bold rounded-lg flex items-center gap-1"
                      >
                        <Folder className="w-3 h-3" /> .SET
                      </button>
                      <button
                        onClick={() => sourceZipInputRef.current?.click()}
                        className="px-2.5 py-1 bg-[#0c0f22] hover:bg-[#1a2042] text-slate-200 border border-[#262e57] text-[11px] font-bold rounded-lg flex items-center gap-1"
                      >
                        <Upload className="w-3 h-3" /> .ZIP
                      </button>
                    </div>
                  </div>

                  {sourceSet ? (
                    <div className="flex gap-3 flex-1 min-h-0">
                      {/* SOURCE BANKS SIDEBAR */}
                      <div className="w-36 bg-[#0c0f22] border-r border-[#262e57] overflow-y-auto max-h-[430px] flex flex-col gap-1 pr-1 shrink-0">
                        <button
                          onClick={() => setSelectedSourceBank('ALL')}
                          className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold text-left flex items-center justify-between ${
                            selectedSourceBank === 'ALL' ? 'bg-[#6d4aff] text-white' : 'text-slate-300 hover:bg-[#12162e]/85'
                          }`}
                        >
                          <span className="truncate">{t.allRhythms}</span>
                          <span className="text-[10px] font-mono opacity-80">{sourceSet.styles.length}</span>
                        </button>
                        {sourceBanksList.map(b => (
                          <button
                            key={b.name}
                            onClick={() => setSelectedSourceBank(b.name)}
                            className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold text-left flex items-center justify-between ${
                              selectedSourceBank === b.name ? 'bg-[#6d4aff] text-white' : 'text-slate-400 hover:bg-[#12162e]/85 hover:text-white'
                            }`}
                          >
                            <span className="truncate">{b.name}</span>
                            <span className="text-[10px] font-mono opacity-80">{b.count}</span>
                          </button>
                        ))}
                      </div>

                      {/* SOURCE STYLES LIST */}
                      <div className="flex-1 flex flex-col gap-1.5 max-h-[430px] overflow-y-auto pr-1">
                        <div className="flex items-center justify-between text-[11px] font-mono text-slate-400 pb-1.5 border-b border-[#262e57] sticky top-0 bg-[#12162e] z-10">
                          <label className="flex items-center gap-1.5 cursor-pointer text-white">
                            <input
                              type="checkbox"
                              checked={filteredSourceStyles.length > 0 && filteredSourceStyles.every(s => selectedSourceIds.has(s.id))}
                              onChange={e => {
                                if (e.target.checked) {
                                  setSelectedSourceIds(new Set(filteredSourceStyles.map(s => s.id)));
                                } else {
                                  setSelectedSourceIds(new Set());
                                }
                              }}
                              className="accent-[#6d4aff]"
                            />
                            <span>{selectedSourceBank === 'ALL' ? t.allRhythms : selectedSourceBank} ({filteredSourceStyles.length})</span>
                          </label>
                          <span className="text-[10px]">Влечи ➔</span>
                        </div>

                        {filteredSourceStyles.length === 0 ? (
                          <div className="py-12 text-center text-xs text-slate-500 font-mono">Нема ритми во оваа банка.</div>
                        ) : (
                          filteredSourceStyles.map((item, idx) => {
                            const isChecked = selectedSourceIds.has(item.id);
                            return (
                              <div
                                key={item.id}
                                draggable
                                onDragStart={() => setDraggedStyle(item)}
                                className={`p-2 rounded-lg border flex items-center justify-between gap-2 cursor-grab active:cursor-grabbing transition-all text-xs ${
                                  isChecked ? 'bg-[#6d4aff]/15 border-[#6d4aff]' : 'bg-[#0c0f22] border-[#262e57] hover:border-[#6d4aff]/60'
                                }`}
                              >
                                <div className="flex items-center gap-2 min-w-0">
                                  <input
                                    type="checkbox"
                                    checked={isChecked}
                                    onChange={() => {
                                      setSelectedSourceIds(prev => {
                                        const next = new Set(prev);
                                        if (next.has(item.id)) next.delete(item.id);
                                        else next.add(item.id);
                                        return next;
                                      });
                                    }}
                                    className="accent-[#6d4aff] shrink-0"
                                  />
                                  <span className="font-mono text-[10px] text-slate-500 w-5 shrink-0">{idx + 1}</span>
                                  <div className="min-w-0" onClick={() => setInspectStyle(item)}>
                                    <span className="font-bold text-white block truncate cursor-pointer hover:text-[#8b7cff]">{item.name}</span>
                                    <span className="text-[10px] font-mono text-slate-400">
                                      {item.parseStatus === 'error' ? (
                                        <span className="text-rose-400">Cannot parse · {(item.fileSize / 1024).toFixed(1)} KB</span>
                                      ) : (
                                        `${item.timeSignature || '?'} · ${item.tempo ? `${item.tempo} BPM` : '? BPM'} · ${(item.fileSize / 1024).toFixed(1)} KB`
                                      )}
                                    </span>
                                  </div>
                                </div>
                                <div className="flex items-center gap-1 shrink-0">
                                  <button
                                    onClick={() => handleAuditionStyle(item, 'SET 1')}
                                    className={`p-1.5 rounded font-bold transition-colors ${
                                      auditionPlaying && auditionStyleRef?.id === item.id
                                        ? 'bg-rose-600 text-white'
                                        : 'bg-cyan-400/20 hover:bg-[#0ea5e9] text-[#22d3ee] hover:text-white'
                                    }`}
                                    title={auditionPlaying && auditionStyleRef?.id === item.id ? 'Стопирај' : 'Слушни комплет со оригиналните семплови'}
                                  >
                                    {auditionPlaying && auditionStyleRef?.id === item.id ? <Square className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                                  </button>
                                  <button
                                    onClick={() => setInspectStyle(item)}
                                    className="p-1.5 rounded bg-[#12162e]/85 hover:bg-[#262e57] text-slate-300"
                                    title="Детали и Hex Dump"
                                  >
                                    <Eye className="w-3 h-3" />
                                  </button>
                                  <button
                                    onClick={() => transferStylesIntoTarget([item], selectedTargetBank)}
                                    className="p-1.5 rounded bg-[#6d4aff]/20 hover:bg-[#6d4aff] text-[#8b7cff] hover:text-white"
                                    title="Пренеси во целна банка"
                                  >
                                    <ChevronRight className="w-3 h-3" />
                                  </button>
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="flex-1 flex flex-col items-center justify-center text-center gap-4 border border-dashed border-[#262e57] rounded-xl p-6 bg-[#0c0f22]/60">
                      <Folder className="w-10 h-10 text-[#8b7cff]" />
                      <p className="text-xs text-slate-300 max-w-xs">{t.emptySource}</p>
                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => sourceFolderInputRef.current?.click()}
                          className="px-4 py-2 rounded-lg bg-[#6d4aff] hover:bg-[#5b37ee] text-white font-bold text-xs flex items-center gap-1.5"
                        >
                          <Folder className="w-3.5 h-3.5" /> {t.loadFolder}
                        </button>
                        <button
                          onClick={() => sourceZipInputRef.current?.click()}
                          className="px-4 py-2 rounded-lg bg-[#12162e]/85 hover:bg-[#1a2042] border border-[#262e57] text-slate-200 font-bold text-xs flex items-center gap-1.5"
                        >
                          <Upload className="w-3.5 h-3.5" /> {t.loadZip}
                        </button>
                      </div>

                      {recentSets.length > 0 && (
                        <div className="w-full max-w-sm mt-2 text-left border-t border-[#262e57] pt-3">
                          <span className="text-[10px] font-mono text-slate-500 uppercase block mb-1.5">{t.recentSets} ({recentSets.length})</span>
                          {recentSets.slice(0, 3).map((r, i) => (
                            <div key={i} className="flex items-center justify-between text-[11px] py-1 text-slate-400">
                              <span className="truncate font-semibold text-slate-200">{r.name}</span>
                              <span className="font-mono">{r.model} · {r.stylesCount} sty</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* MIDDLE TRANSFER ACTION BUTTONS (> >> < <<) */}
                <div className="lg:col-span-2 flex lg:flex-col items-center justify-center gap-2.5 py-2">
                  <button
                    onClick={handleTransferSelected}
                    disabled={!sourceSet || selectedSourceIds.size === 0}
                    className="w-full lg:w-28 py-2.5 px-3 rounded-xl bg-[#6d4aff] hover:bg-[#5b37ee] disabled:opacity-40 text-white font-bold text-xs flex items-center justify-center gap-1.5 shadow"
                    title={t.transferSelected}
                  >
                    <span>&gt;</span>
                    <span className="hidden xl:inline text-[10px]">Пренеси</span>
                  </button>
                  <button
                    onClick={handleTransferAllVisible}
                    disabled={!sourceSet || filteredSourceStyles.length === 0}
                    className="w-full lg:w-28 py-2.5 px-3 rounded-xl bg-[#12162e]/85 hover:bg-[#1a2042] border border-[#262e57] disabled:opacity-40 text-slate-200 font-bold text-xs flex items-center justify-center gap-1.5"
                    title={selectedSourceBank === 'ALL' ? 'Пренеси го целиот сет 100% (сите банки, семплови, PCG, KBS и PAD)' : t.transferAll}
                  >
                    <ChevronsRight className="w-4 h-4 text-[#8b7cff]" />
                    <span className="hidden xl:inline text-[10px]">Сите</span>
                  </button>
                  <button
                    onClick={handleReplicateFullSet}
                    disabled={!sourceSet}
                    className="w-full lg:w-28 py-2 px-2.5 rounded-xl bg-cyan-400/20 hover:bg-cyan-400/30 border border-cyan-400/40 disabled:opacity-40 text-cyan-300 font-bold text-[10px] flex items-center justify-center gap-1"
                    title="Пресликај 100% цел сет (сите фајлови, семплови, PCG, KBS, PAD, SONGBOOK, GLOBAL)"
                  >
                    <RefreshCw className="w-3.5 h-3.5 shrink-0" />
                    <span className="hidden xl:inline">Цел сет 100%</span>
                  </button>
                  <div className="h-[1px] w-12 bg-[#262e57] my-1 hidden lg:block"></div>
                  <button
                    onClick={handleRemoveSelectedTarget}
                    disabled={selectedTargetSlotRefs.size === 0}
                    className="w-full lg:w-28 py-2.5 px-3 rounded-xl bg-[#12162e]/85 hover:bg-rose-950/60 border border-[#262e57] disabled:opacity-40 text-slate-300 font-bold text-xs flex items-center justify-center gap-1.5"
                    title="Отстрани избрани од десно"
                  >
                    <ChevronLeft className="w-4 h-4 text-rose-400" />
                    <span className="hidden xl:inline text-[10px]">Тргни</span>
                  </button>
                  <button
                    onClick={handleClearTarget}
                    className="w-full lg:w-28 py-2.5 px-3 rounded-xl bg-[#12162e]/85 hover:bg-rose-950/60 border border-[#262e57] text-slate-300 font-bold text-xs flex items-center justify-center gap-1.5"
                    title={t.clearTarget}
                  >
                    <ChevronsLeft className="w-4 h-4 text-rose-400" />
                    <span className="hidden xl:inline text-[10px]">Испразни</span>
                  </button>
                </div>

                {/* RIGHT PANEL: TARGET SET */}
                <div
                  onDragOver={e => e.preventDefault()}
                  onDrop={e => {
                    if (draggedStyle) {
                      e.preventDefault();
                      transferStylesIntoTarget([draggedStyle], selectedTargetBank);
                      setDraggedStyle(null);
                    } else {
                      handlePanelFileDrop(e, 'right');
                    }
                  }}
                  className="lg:col-span-5 bg-[#12162e]/85 border border-[#262e57] rounded-2xl p-4 flex flex-col gap-3 shadow-xl min-h-[480px]"
                >
                  <div className="flex items-center justify-between border-b border-[#262e57] pb-2.5 gap-2">
                    <div className="min-w-0">
                      <span className="text-[10px] font-mono text-[#22d3ee] uppercase tracking-widest block">{t.targetSet}</span>
                      <h3 className="text-xs font-bold text-white truncate">
                        Korg {targetModel} · {targetSet ? targetSet.setName : 'Нов сет'} ({targetAllTransferredStyles.length} ритми)
                      </h3>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        onClick={() => targetFolderInputRef.current?.click()}
                        className="px-2.5 py-1 bg-cyan-400/20 hover:bg-cyan-400/30 text-[#22d3ee] border border-cyan-400/40 text-[11px] font-bold rounded-lg flex items-center gap-1"
                      >
                        <Folder className="w-3 h-3" /> .SET
                      </button>
                      <button
                        onClick={() => targetZipInputRef.current?.click()}
                        className="px-2.5 py-1 bg-[#0c0f22] hover:bg-[#1a2042] text-slate-200 border border-[#262e57] text-[11px] font-bold rounded-lg flex items-center gap-1"
                      >
                        <Upload className="w-3 h-3" /> .ZIP
                      </button>
                    </div>
                  </div>

                  <div className="flex gap-3 flex-1 min-h-0">
                    {/* TARGET USER / FAVORITE BANKS SIDEBAR */}
                    <div className="w-36 bg-[#0c0f22] border-r border-[#262e57] overflow-y-auto max-h-[430px] flex flex-col gap-1 pr-1 shrink-0">
                      <button
                        onClick={() => setSelectedTargetBank('ALL_TARGET')}
                        className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold text-left flex items-center justify-between ${
                          selectedTargetBank === 'ALL_TARGET' ? 'bg-[#0ea5e9] text-white' : 'text-slate-300 hover:bg-[#12162e]/85'
                        }`}
                      >
                        <span className="truncate">{t.allRhythms}</span>
                        <span className="text-[10px] font-mono opacity-80">{targetAllTransferredStyles.length}</span>
                      </button>
                      {targetBanksList.map(tb => (
                        <button
                          key={tb.name}
                          onClick={() => setSelectedTargetBank(tb.name)}
                          className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold text-left flex items-center justify-between ${
                            selectedTargetBank === tb.name ? 'bg-[#0ea5e9] text-white' : 'text-slate-400 hover:bg-[#12162e]/85 hover:text-white'
                          }`}
                        >
                          <span className="truncate">{tb.name}</span>
                          <span className="text-[10px] font-mono opacity-80">{tb.count}/{tb.total}</span>
                        </button>
                      ))}
                    </div>

                    {/* TARGET SLOTS GRID (1..48 with P1-P6) */}
                    <div className="flex-1 flex flex-col gap-2 max-h-[430px] overflow-y-auto pr-1">
                      <div className="flex items-center justify-between text-[11px] font-mono text-white pb-1.5 border-b border-[#262e57] sticky top-0 bg-[#12162e] z-10 gap-2">
                        <span>{selectedTargetBank === 'ALL_TARGET' ? t.allRhythms : selectedTargetBank}</span>
                        <input
                          type="text"
                          placeholder={t.searchPlaceholder}
                          value={targetSearch}
                          onChange={e => setTargetSearch(e.target.value)}
                          className="bg-[#0c0f22] border border-[#262e57] rounded px-2 py-0.5 text-[10px] text-white w-28"
                        />
                      </div>

                      {selectedTargetBank === 'ALL_TARGET' ? (
                        targetAllTransferredStyles.length === 0 ? (
                          <div className="py-12 text-center text-xs text-slate-500 font-mono">{t.emptyTarget}</div>
                        ) : (
                          <div className="flex flex-col gap-1.5">
                            {targetAllTransferredStyles
                              .filter(item => !targetSearch || item.style.name.toLowerCase().includes(targetSearch.toLowerCase()))
                              .map(({ bank, slotIdx, style }) => (
                                <div key={`${bank}_${slotIdx}`} className="p-2 rounded-lg bg-[#0c0f22] border border-cyan-400/35 flex items-center justify-between text-xs">
                                  <div className="min-w-0">
                                    <span className="font-bold text-white block truncate">{style.name}</span>
                                    <span className="text-[10px] font-mono text-slate-400">{bank} #{slotIdx + 1} · {(style.fileSize / 1024).toFixed(1)} KB</span>
                                  </div>
                                  <div className="flex items-center gap-1 shrink-0">
                                    <button
                                      onClick={() => handleAuditionStyle(style, 'SET 2')}
                                      className={`p-1 rounded ${
                                        auditionPlaying && auditionStyleRef?.id === style.id
                                          ? 'bg-rose-600 text-white'
                                          : 'text-[#22d3ee] hover:bg-cyan-400/20'
                                      }`}
                                      title="Слушни со семпловите од SET 2"
                                    >
                                      {auditionPlaying && auditionStyleRef?.id === style.id ? <Square className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                                    </button>
                                    <button onClick={() => setInspectStyle(style)} className="p-1 text-slate-400 hover:text-white"><Eye className="w-3.5 h-3.5" /></button>
                                  </div>
                                </div>
                              ))}
                          </div>
                        )
                      ) : (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          {currentTargetBankSlots.map((slotData, slotIdx) => {
                            if (targetSearch && slotData && !slotData.name.toLowerCase().includes(targetSearch.toLowerCase())) {
                              return null;
                            }
                            const refKey = `${selectedTargetBank}::${slotIdx}`;
                            const isSelected = selectedTargetSlotRefs.has(refKey);
                            return (
                              <div
                                key={slotIdx}
                                onDragOver={e => e.preventDefault()}
                                onDrop={e => handleDropStyleOnSlot(e, slotIdx)}
                                onClick={() => {
                                  if (!slotData) return;
                                  setSelectedTargetSlotRefs(prev => {
                                    const next = new Set(prev);
                                    if (next.has(refKey)) next.delete(refKey);
                                    else next.add(refKey);
                                    return next;
                                  });
                                }}
                                className={`p-2.5 rounded-xl border text-xs flex flex-col gap-1.5 transition-all ${
                                  slotData
                                    ? isSelected
                                      ? 'bg-[#6d4aff]/15 border-[#6d4aff] text-white'
                                      : 'bg-[#0c0f22] border-[#6d4aff]/60 text-white cursor-pointer'
                                    : 'bg-[#0c0f22]/40 border-dashed border-[#262e57] text-slate-500 hover:border-slate-500'
                                }`}
                              >
                                <div className="flex items-center justify-between gap-1">
                                  <span className="font-bold truncate text-[11px]">
                                    {slotData ? `${slotIdx + 1} ${slotData.name}` : `${slotIdx + 1} — празно —`}
                                  </span>
                                  {slotData && (
                                    <div className="flex items-center gap-1 shrink-0">
                                      <span className="text-[9px] font-mono text-[#22d3ee]">{(slotData.fileSize / 1024).toFixed(0)}K</span>
                                      <button
                                        onClick={e => { e.stopPropagation(); handleAuditionStyle(slotData, 'SET 2'); }}
                                        className={`p-0.5 rounded ${
                                          auditionPlaying && auditionStyleRef?.id === slotData.id
                                            ? 'bg-rose-600 text-white'
                                            : 'text-[#22d3ee] hover:text-white'
                                        }`}
                                        title="Слушни стил од SET 2"
                                      >
                                        {auditionPlaying && auditionStyleRef?.id === slotData.id ? <Square className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                                      </button>
                                      <button
                                        onClick={e => { e.stopPropagation(); setInspectStyle(slotData); }}
                                        className="text-slate-400 hover:text-white"
                                      >
                                        <Eye className="w-3 h-3" />
                                      </button>
                                      <button
                                        onClick={e => {
                                          e.stopPropagation();
                                          setTargetSlotsByBank(prev => {
                                            const updated = [...(prev[selectedTargetBank] || [])];
                                            updated[slotIdx] = null;
                                            return { ...prev, [selectedTargetBank]: updated };
                                          });
                                        }}
                                        className="text-slate-500 hover:text-rose-400"
                                      >
                                        <X className="w-3 h-3" />
                                      </button>
                                    </div>
                                  )}
                                </div>

                                <div className="flex items-center gap-1 pt-1 border-t border-[#262e57]/50 flex-wrap">
                                  {['P1', 'P2', 'P3', 'P4', 'P5', 'P6'].map(p => (
                                    <span
                                      key={p}
                                      className={`text-[8px] font-mono px-1 rounded ${slotData ? 'bg-[#6d4aff]/20 text-[#8b7cff]' : 'bg-[#262e57] text-slate-500'}`}
                                    >
                                      {p}
                                    </span>
                                  ))}
                                  {slotData?.bundledSummary && (
                                    <span className="ml-auto text-[8px] font-mono text-cyan-300 bg-cyan-400/15 px-1.5 py-0.2 rounded truncate max-w-[140px]">
                                      {slotData.bundledSummary.pcgNames.length > 0 ? `PCG:${slotData.bundledSummary.pcgNames.length} ` : ''}
                                      {slotData.bundledSummary.sampleNames.length > 0 ? `SMP:${slotData.bundledSummary.sampleNames.length} ` : ''}
                                      {slotData.bundledSummary.kbsNames.length > 0 ? `KBS:${slotData.bundledSummary.kbsNames.length}` : 'STS✓'}
                                    </span>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* SUB-TAB: KEYBOARD SETS DUAL PANELS (SET 1 LEFT <-> SET 2 RIGHT) */}
            {centerTab === 'kbs' && (
              <div className="flex-1 p-5 grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
                {/* LEFT PANEL: SET 1 KEYBOARD SETS */}
                <div
                  onDragOver={e => e.preventDefault()}
                  onDrop={e => handlePanelFileDrop(e, 'left')}
                  className="lg:col-span-5 bg-[#12162e]/85 border border-[#262e57] rounded-2xl p-4 flex flex-col gap-3 shadow-xl min-h-[480px]"
                >
                  <div className="flex items-center justify-between border-b border-[#262e57] pb-2.5 gap-2">
                    <div className="min-w-0">
                      <span className="text-[10px] font-mono text-[#8b7cff] uppercase tracking-widest block">SET 1 · KEYBOARD SET-ОВИ</span>
                      <h3 className="text-xs font-bold text-white truncate">
                        {sourceSet ? `${sourceSet.setName} (${sourceSet.performances.length} Keyboard Set-ови)` : 'Нема вчитано SET 1'}
                      </h3>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button onClick={() => sourceFolderInputRef.current?.click()} className="px-2.5 py-1 bg-[#6d4aff]/20 text-[#8b7cff] border border-[#6d4aff]/40 text-[11px] font-bold rounded-lg">.SET</button>
                      <button onClick={() => sourceZipInputRef.current?.click()} className="px-2.5 py-1 bg-[#0c0f22] text-slate-200 border border-[#262e57] text-[11px] font-bold rounded-lg">.ZIP</button>
                    </div>
                  </div>

                  {!sourceSet ? (
                    <div className="flex-1 flex flex-col items-center justify-center text-center gap-3 border border-dashed border-[#262e57] rounded-xl p-6 bg-[#0c0f22]/60">
                      <Folder className="w-10 h-10 text-[#8b7cff]" />
                      <p className="text-xs text-slate-300">Вчитајте SET 1 (папка или .ZIP) за преглед и пренос на Keyboard Set-ови.</p>
                    </div>
                  ) : (
                    <div className="flex gap-3 flex-1 min-h-0">
                      <div className="w-36 bg-[#0c0f22] border-r border-[#262e57] overflow-y-auto max-h-[430px] flex flex-col gap-1 pr-1 shrink-0">
                        <button
                          onClick={() => setSelectedSourceKbsBank('ALL')}
                          className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold text-left flex items-center justify-between ${selectedSourceKbsBank === 'ALL' ? 'bg-[#6d4aff] text-white' : 'text-slate-300 hover:bg-[#12162e]/85'}`}
                        >
                          <span className="truncate">Сите</span>
                          <span className="text-[10px] font-mono opacity-80">{sourceSet.performances.length}</span>
                        </button>
                        {sourceKbsBanks.map(b => (
                          <button
                            key={b.name}
                            onClick={() => setSelectedSourceKbsBank(b.name)}
                            className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold text-left flex items-center justify-between ${selectedSourceKbsBank === b.name ? 'bg-[#6d4aff] text-white' : 'text-slate-400 hover:bg-[#12162e]/85 hover:text-white'}`}
                          >
                            <span className="truncate">{b.name}</span>
                            <span className="text-[10px] font-mono opacity-80">{b.count}</span>
                          </button>
                        ))}
                      </div>

                      <div className="flex-1 flex flex-col gap-1.5 max-h-[430px] overflow-y-auto pr-1">
                        <div className="flex items-center justify-between text-[11px] font-mono text-slate-400 pb-1.5 border-b border-[#262e57] sticky top-0 bg-[#12162e] z-10">
                          <label className="flex items-center gap-1.5 cursor-pointer text-white">
                            <input
                              type="checkbox"
                              checked={filteredSourceKbs.length > 0 && filteredSourceKbs.every(p => selectedSourceKbsIds.has(p.id))}
                              onChange={e => setSelectedSourceKbsIds(e.target.checked ? new Set(filteredSourceKbs.map(p => p.id)) : new Set())}
                              className="accent-[#6d4aff]"
                            />
                            <span>{selectedSourceKbsBank === 'ALL' ? 'Сите Keyboard Set-ови' : selectedSourceKbsBank} ({filteredSourceKbs.length})</span>
                          </label>
                          <span className="text-[10px]">Влечи ➔</span>
                        </div>
                        {filteredSourceKbs.length === 0 ? (
                          <div className="py-12 text-center text-xs text-slate-500 font-mono">Нема Keyboard Set-ови во овој сет/филтер.</div>
                        ) : (
                          filteredSourceKbs.map((perf, idx) => {
                            const checked = selectedSourceKbsIds.has(perf.id);
                            return (
                              <div
                                key={perf.id}
                                draggable
                                onDragStart={() => setDraggedKbs(perf)}
                                className={`p-2 rounded-lg border flex items-center justify-between gap-2 cursor-grab active:cursor-grabbing text-xs ${checked ? 'bg-[#6d4aff]/15 border-[#6d4aff]' : 'bg-[#0c0f22] border-[#262e57] hover:border-[#6d4aff]/60'}`}
                              >
                                <div className="flex items-center gap-2 min-w-0">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() => setSelectedSourceKbsIds(prev => {
                                      const next = new Set(prev);
                                      if (next.has(perf.id)) next.delete(perf.id);
                                      else next.add(perf.id);
                                      return next;
                                    })}
                                    className="accent-[#6d4aff] shrink-0"
                                  />
                                  <span className="font-mono text-[10px] text-slate-500 w-5 shrink-0">{idx + 1}</span>
                                  <div className="min-w-0">
                                    <span className="font-bold text-white block truncate">{perf.name}</span>
                                    <span className="text-[10px] font-mono text-slate-400">{perf.bankName} · {(perf.fileSize / 1024).toFixed(1)} KB</span>
                                  </div>
                                </div>
                                <button
                                  onClick={() => transferKbsIntoTarget([perf])}
                                  className="p-1.5 rounded bg-[#6d4aff]/20 hover:bg-[#6d4aff] text-[#8b7cff] hover:text-white shrink-0"
                                  title="Пренеси во SET 2"
                                >
                                  <ChevronRight className="w-3 h-3" />
                                </button>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {/* MIDDLE TRANSFER BUTTONS */}
                <div className="lg:col-span-2 flex lg:flex-col items-center justify-center gap-2.5 py-2">
                  <button
                    onClick={() => {
                      if (!sourceSet || selectedSourceKbsIds.size === 0) return;
                      transferKbsIntoTarget(sourceSet.performances.filter(p => selectedSourceKbsIds.has(p.id)));
                      setSelectedSourceKbsIds(new Set());
                    }}
                    disabled={!sourceSet || selectedSourceKbsIds.size === 0}
                    className="w-full lg:w-28 py-2.5 px-3 rounded-xl bg-[#6d4aff] hover:bg-[#5b37ee] disabled:opacity-40 text-white font-bold text-xs flex items-center justify-center gap-1.5 shadow"
                  >
                    <span>&gt;</span><span className="hidden xl:inline text-[10px]">Пренеси</span>
                  </button>
                  <button
                    onClick={() => transferKbsIntoTarget(filteredSourceKbs)}
                    disabled={filteredSourceKbs.length === 0}
                    className="w-full lg:w-28 py-2.5 px-3 rounded-xl bg-[#12162e]/85 hover:bg-[#1a2042] border border-[#262e57] disabled:opacity-40 text-slate-200 font-bold text-xs flex items-center justify-center gap-1.5"
                  >
                    <ChevronsRight className="w-4 h-4 text-[#8b7cff]" /><span className="hidden xl:inline text-[10px]">Сите</span>
                  </button>
                  <div className="h-[1px] w-12 bg-[#262e57] my-1 hidden lg:block"></div>
                  <button
                    onClick={() => {
                      setTargetPerformances(prev => prev.filter(p => !selectedTargetKbsIds.has(p.id)));
                      setSelectedTargetKbsIds(new Set());
                    }}
                    disabled={selectedTargetKbsIds.size === 0}
                    className="w-full lg:w-28 py-2.5 px-3 rounded-xl bg-[#12162e]/85 hover:bg-rose-950/60 border border-[#262e57] disabled:opacity-40 text-slate-300 font-bold text-xs flex items-center justify-center gap-1.5"
                  >
                    <ChevronLeft className="w-4 h-4 text-rose-400" /><span className="hidden xl:inline text-[10px]">Тргни</span>
                  </button>
                  <button
                    onClick={() => { setTargetPerformances([]); setSelectedTargetKbsIds(new Set()); }}
                    className="w-full lg:w-28 py-2.5 px-3 rounded-xl bg-[#12162e]/85 hover:bg-rose-950/60 border border-[#262e57] text-slate-300 font-bold text-xs flex items-center justify-center gap-1.5"
                  >
                    <ChevronsLeft className="w-4 h-4 text-rose-400" /><span className="hidden xl:inline text-[10px]">Испразни</span>
                  </button>
                </div>

                {/* RIGHT PANEL: SET 2 KEYBOARD SETS */}
                <div
                  onDragOver={e => e.preventDefault()}
                  onDrop={e => {
                    e.preventDefault();
                    if (draggedKbs) {
                      transferKbsIntoTarget([draggedKbs]);
                      setDraggedKbs(null);
                    } else {
                      handlePanelFileDrop(e, 'right');
                    }
                  }}
                  className="lg:col-span-5 bg-[#12162e]/85 border border-[#262e57] rounded-2xl p-4 flex flex-col gap-3 shadow-xl min-h-[480px]"
                >
                  <div className="flex items-center justify-between border-b border-[#262e57] pb-2.5 gap-2">
                    <div className="min-w-0">
                      <span className="text-[10px] font-mono text-[#22d3ee] uppercase tracking-widest block">SET 2 · KEYBOARD SET-ОВИ</span>
                      <h3 className="text-xs font-bold text-white truncate">
                        {targetSet ? `${targetSet.setName} (${targetPerformances.length})` : `Нов SET 2 (${targetPerformances.length} Keyboard Set-ови)`}
                      </h3>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button onClick={() => targetFolderInputRef.current?.click()} className="px-2.5 py-1 bg-cyan-400/20 text-[#22d3ee] border border-cyan-400/40 text-[11px] font-bold rounded-lg">.SET</button>
                      <button onClick={() => targetZipInputRef.current?.click()} className="px-2.5 py-1 bg-[#0c0f22] text-slate-200 border border-[#262e57] text-[11px] font-bold rounded-lg">.ZIP</button>
                    </div>
                  </div>

                  <div className="flex gap-3 flex-1 min-h-0">
                    <div className="w-36 bg-[#0c0f22] border-r border-[#262e57] overflow-y-auto max-h-[430px] flex flex-col gap-1 pr-1 shrink-0">
                      <button
                        onClick={() => setSelectedTargetKbsBank('ALL')}
                        className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold text-left flex items-center justify-between ${selectedTargetKbsBank === 'ALL' ? 'bg-[#0ea5e9] text-white' : 'text-slate-300 hover:bg-[#12162e]/85'}`}
                      >
                        <span className="truncate">Сите</span>
                        <span className="text-[10px] font-mono opacity-80">{targetPerformances.length}</span>
                      </button>
                      {targetKbsBanks.map(b => (
                        <button
                          key={b.name}
                          onClick={() => setSelectedTargetKbsBank(b.name)}
                          className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold text-left flex items-center justify-between ${selectedTargetKbsBank === b.name ? 'bg-[#0ea5e9] text-white' : 'text-slate-400 hover:bg-[#12162e]/85 hover:text-white'}`}
                        >
                          <span className="truncate">{b.name}</span>
                          <span className="text-[10px] font-mono opacity-80">{b.count}</span>
                        </button>
                      ))}
                    </div>

                    <div className="flex-1 flex flex-col gap-1.5 max-h-[430px] overflow-y-auto pr-1">
                      <div className="flex items-center justify-between text-[11px] font-mono text-slate-400 pb-1.5 border-b border-[#262e57] sticky top-0 bg-[#12162e] z-10">
                        <span className="text-white">{selectedTargetKbsBank === 'ALL' ? 'Сите во SET 2' : selectedTargetKbsBank} ({filteredTargetKbs.length})</span>
                        <span className="text-[10px] text-[#22d3ee]">Пушти тука (Drop)</span>
                      </div>
                      {filteredTargetKbs.length === 0 ? (
                        <div className="py-12 text-center text-xs text-slate-500 font-mono border border-dashed border-[#262e57] rounded-xl">
                          Вчитајте SET 2 или повлечете Keyboard Set-ови од SET 1.
                        </div>
                      ) : (
                        filteredTargetKbs.map((perf, idx) => {
                          const checked = selectedTargetKbsIds.has(perf.id);
                          return (
                            <div
                              key={perf.id}
                              onClick={() => setSelectedTargetKbsIds(prev => {
                                const next = new Set(prev);
                                if (next.has(perf.id)) next.delete(perf.id);
                                else next.add(perf.id);
                                return next;
                              })}
                              className={`p-2 rounded-lg border flex items-center justify-between gap-2 cursor-pointer text-xs ${
                                checked
                                  ? 'bg-[#6d4aff]/15 border-[#6d4aff]'
                                  : perf.isTransferred
                                    ? 'bg-cyan-950/30 border-cyan-400/40'
                                    : 'bg-[#0c0f22] border-[#262e57]'
                              }`}
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <span className="font-mono text-[10px] text-slate-500 w-5 shrink-0">{idx + 1}</span>
                                <div className="min-w-0">
                                  <div className="flex items-center gap-1.5">
                                    <span className="font-bold text-white truncate">{perf.name}</span>
                                    {perf.isTransferred && <span className="px-1 py-0.2 rounded bg-cyan-400/20 text-cyan-300 text-[9px] font-mono">НОВО</span>}
                                  </div>
                                  <span className="text-[10px] font-mono text-slate-400">{perf.bankName} · {(perf.fileSize / 1024).toFixed(1)} KB</span>
                                </div>
                              </div>
                              <button
                                onClick={e => {
                                  e.stopPropagation();
                                  setTargetPerformances(prev => prev.filter(x => x.id !== perf.id));
                                }}
                                className="text-slate-500 hover:text-rose-400 shrink-0"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          );
                        })
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* SUB-TAB: PCG SOUNDS DUAL PANELS (SET 1 LEFT <-> SET 2 RIGHT) */}
            {centerTab === 'pcg' && (
              <div className="flex-1 p-5 grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
                {/* LEFT PANEL: SET 1 PCG SOUNDS */}
                <div
                  onDragOver={e => e.preventDefault()}
                  onDrop={e => handlePanelFileDrop(e, 'left')}
                  className="lg:col-span-5 bg-[#12162e]/85 border border-[#262e57] rounded-2xl p-4 flex flex-col gap-3 shadow-xl min-h-[480px]"
                >
                  <div className="flex items-center justify-between border-b border-[#262e57] pb-2.5 gap-2">
                    <div className="min-w-0">
                      <span className="text-[10px] font-mono text-[#8b7cff] uppercase tracking-widest block">SET 1 · PCG ЗВУЦИ & БАНКИ</span>
                      <h3 className="text-xs font-bold text-white truncate">
                        {sourceSet ? `${sourceSet.setName} (${filteredSourcePcg.length} PCG банки)` : 'Нема вчитано SET 1'}
                      </h3>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button onClick={() => sourceFolderInputRef.current?.click()} className="px-2.5 py-1 bg-[#6d4aff]/20 text-[#8b7cff] border border-[#6d4aff]/40 text-[11px] font-bold rounded-lg">.SET</button>
                      <button onClick={() => sourceZipInputRef.current?.click()} className="px-2.5 py-1 bg-[#0c0f22] text-slate-200 border border-[#262e57] text-[11px] font-bold rounded-lg">.ZIP</button>
                    </div>
                  </div>

                  {!sourceSet ? (
                    <div className="flex-1 flex flex-col items-center justify-center text-center gap-3 border border-dashed border-[#262e57] rounded-xl p-6 bg-[#0c0f22]/60">
                      <Music className="w-10 h-10 text-[#8b7cff]" />
                      <p className="text-xs text-slate-300">Вчитајте SET 1 за да ги видите сите .PCG звучни банки и имиња на звуци.</p>
                    </div>
                  ) : (
                    <div className="flex-1 flex flex-col gap-2 max-h-[430px] overflow-y-auto pr-1">
                      <div className="flex items-center justify-between text-[11px] font-mono text-slate-400 pb-1.5 border-b border-[#262e57] sticky top-0 bg-[#12162e] z-10">
                        <label className="flex items-center gap-1.5 cursor-pointer text-white">
                          <input
                            type="checkbox"
                            checked={filteredSourcePcg.length > 0 && filteredSourcePcg.every(s => selectedSourcePcgIds.has(s.id))}
                            onChange={e => setSelectedSourcePcgIds(e.target.checked ? new Set(filteredSourcePcg.map(s => s.id)) : new Set())}
                            className="accent-[#6d4aff]"
                          />
                          <span>Сите .PCG банки ({filteredSourcePcg.length})</span>
                        </label>
                        <span className="text-[10px]">Влечи ➔</span>
                      </div>

                      {filteredSourcePcg.length === 0 ? (
                        <div className="py-12 text-center text-xs text-slate-500 font-mono">Нема .PCG / Sound банки во SET 1.</div>
                      ) : (
                        filteredSourcePcg.map(snd => {
                          const checked = selectedSourcePcgIds.has(snd.id);
                          return (
                            <div
                              key={snd.id}
                              draggable
                              onDragStart={() => setDraggedPcg(snd)}
                              className={`p-3 rounded-xl border flex flex-col gap-1.5 cursor-grab active:cursor-grabbing text-xs ${checked ? 'bg-[#6d4aff]/15 border-[#6d4aff]' : 'bg-[#0c0f22] border-[#262e57] hover:border-[#6d4aff]/60'}`}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-2 min-w-0">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() => setSelectedSourcePcgIds(prev => {
                                      const next = new Set(prev);
                                      if (next.has(snd.id)) next.delete(snd.id);
                                      else next.add(snd.id);
                                      return next;
                                    })}
                                    className="accent-[#6d4aff] shrink-0"
                                  />
                                  <span className="font-bold text-white truncate">{snd.fileName}</span>
                                </div>
                                <div className="flex items-center gap-2 shrink-0">
                                  <span className="text-[10px] font-mono text-[#22d3ee]">{(snd.fileSize / 1024).toFixed(1)} KB</span>
                                  <button
                                    onClick={() => transferPcgIntoTarget([snd])}
                                    className="p-1.5 rounded bg-[#6d4aff]/20 hover:bg-[#6d4aff] text-[#8b7cff] hover:text-white"
                                    title="Пренеси PCG во SET 2"
                                  >
                                    <ChevronRight className="w-3 h-3" />
                                  </button>
                                </div>
                              </div>
                              {snd.extractedNames.length > 0 && (
                                <div className="text-[10px] text-slate-300 bg-[#12162e]/85 p-2 rounded border border-[#262e57] max-h-20 overflow-y-auto font-mono">
                                  {snd.extractedNames.slice(0, 20).join(', ')}
                                </div>
                              )}
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>

                {/* MIDDLE TRANSFER BUTTONS */}
                <div className="lg:col-span-2 flex lg:flex-col items-center justify-center gap-2.5 py-2">
                  <button
                    onClick={() => {
                      transferPcgIntoTarget(sourcePcgSounds.filter(s => selectedSourcePcgIds.has(s.id)));
                      setSelectedSourcePcgIds(new Set());
                    }}
                    disabled={selectedSourcePcgIds.size === 0}
                    className="w-full lg:w-28 py-2.5 px-3 rounded-xl bg-[#6d4aff] hover:bg-[#5b37ee] disabled:opacity-40 text-white font-bold text-xs flex items-center justify-center gap-1.5 shadow"
                  >
                    <span>&gt;</span><span className="hidden xl:inline text-[10px]">Пренеси</span>
                  </button>
                  <button
                    onClick={() => transferPcgIntoTarget(filteredSourcePcg)}
                    disabled={filteredSourcePcg.length === 0}
                    className="w-full lg:w-28 py-2.5 px-3 rounded-xl bg-[#12162e]/85 hover:bg-[#1a2042] border border-[#262e57] disabled:opacity-40 text-slate-200 font-bold text-xs flex items-center justify-center gap-1.5"
                  >
                    <ChevronsRight className="w-4 h-4 text-[#8b7cff]" /><span className="hidden xl:inline text-[10px]">Сите</span>
                  </button>
                  <div className="h-[1px] w-12 bg-[#262e57] my-1 hidden lg:block"></div>
                  <button
                    onClick={() => {
                      setTargetPcgSounds(prev => prev.filter(s => !selectedTargetPcgIds.has(s.id)));
                      setSelectedTargetPcgIds(new Set());
                    }}
                    disabled={selectedTargetPcgIds.size === 0}
                    className="w-full lg:w-28 py-2.5 px-3 rounded-xl bg-[#12162e]/85 hover:bg-rose-950/60 border border-[#262e57] disabled:opacity-40 text-slate-300 font-bold text-xs flex items-center justify-center gap-1.5"
                  >
                    <ChevronLeft className="w-4 h-4 text-rose-400" /><span className="hidden xl:inline text-[10px]">Тргни</span>
                  </button>
                  <button
                    onClick={() => { setTargetPcgSounds([]); setSelectedTargetPcgIds(new Set()); }}
                    className="w-full lg:w-28 py-2.5 px-3 rounded-xl bg-[#12162e]/85 hover:bg-rose-950/60 border border-[#262e57] text-slate-300 font-bold text-xs flex items-center justify-center gap-1.5"
                  >
                    <ChevronsLeft className="w-4 h-4 text-rose-400" /><span className="hidden xl:inline text-[10px]">Испразни</span>
                  </button>
                </div>

                {/* RIGHT PANEL: SET 2 PCG SOUNDS */}
                <div
                  onDragOver={e => e.preventDefault()}
                  onDrop={e => {
                    e.preventDefault();
                    if (draggedPcg) {
                      transferPcgIntoTarget([draggedPcg]);
                      setDraggedPcg(null);
                    } else {
                      handlePanelFileDrop(e, 'right');
                    }
                  }}
                  className="lg:col-span-5 bg-[#12162e]/85 border border-[#262e57] rounded-2xl p-4 flex flex-col gap-3 shadow-xl min-h-[480px]"
                >
                  <div className="flex items-center justify-between border-b border-[#262e57] pb-2.5 gap-2">
                    <div className="min-w-0">
                      <span className="text-[10px] font-mono text-[#22d3ee] uppercase tracking-widest block">SET 2 · PCG ЗВУЦИ & БАНКИ</span>
                      <h3 className="text-xs font-bold text-white truncate">
                        {targetSet ? `${targetSet.setName} (${filteredTargetPcg.length} PCG)` : `Нов SET 2 (${filteredTargetPcg.length} PCG банки)`}
                      </h3>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button onClick={() => targetFolderInputRef.current?.click()} className="px-2.5 py-1 bg-cyan-400/20 text-[#22d3ee] border border-cyan-400/40 text-[11px] font-bold rounded-lg">.SET</button>
                      <button onClick={() => targetZipInputRef.current?.click()} className="px-2.5 py-1 bg-[#0c0f22] text-slate-200 border border-[#262e57] text-[11px] font-bold rounded-lg">.ZIP</button>
                    </div>
                  </div>

                  <div className="flex-1 flex flex-col gap-2 max-h-[430px] overflow-y-auto pr-1">
                    {filteredTargetPcg.length === 0 ? (
                      <div className="py-12 text-center text-xs text-slate-500 font-mono border border-dashed border-[#262e57] rounded-xl">
                        Вчитајте SET 2 или повлечете .PCG банки од SET 1 овде.
                      </div>
                    ) : (
                      filteredTargetPcg.map(snd => {
                        const checked = selectedTargetPcgIds.has(snd.id);
                        return (
                          <div
                            key={snd.id}
                            onClick={() => setSelectedTargetPcgIds(prev => {
                              const next = new Set(prev);
                              if (next.has(snd.id)) next.delete(snd.id);
                              else next.add(snd.id);
                              return next;
                            })}
                            className={`p-3 rounded-xl border flex flex-col gap-1.5 cursor-pointer text-xs ${
                              checked
                                ? 'bg-[#6d4aff]/15 border-[#6d4aff]'
                                : snd.isTransferred
                                  ? 'bg-cyan-950/30 border-cyan-400/40'
                                  : 'bg-[#0c0f22] border-[#262e57]'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2 min-w-0">
                                <span className="font-bold text-white truncate">{snd.fileName}</span>
                                {snd.isTransferred && <span className="px-1 py-0.2 rounded bg-cyan-400/20 text-cyan-300 text-[9px] font-mono">НОВО</span>}
                              </div>
                              <div className="flex items-center gap-2 shrink-0">
                                <span className="text-[10px] font-mono text-[#22d3ee]">{(snd.fileSize / 1024).toFixed(1)} KB</span>
                                <button
                                  onClick={e => {
                                    e.stopPropagation();
                                    setTargetPcgSounds(prev => prev.filter(x => x.id !== snd.id));
                                  }}
                                  className="text-slate-500 hover:text-rose-400"
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </div>
                            {snd.extractedNames.length > 0 && (
                              <div className="text-[10px] text-slate-300 bg-[#12162e]/85 p-2 rounded border border-[#262e57] max-h-20 overflow-y-auto font-mono">
                                {snd.extractedNames.slice(0, 20).join(', ')}
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* SUB-TAB: SAMPLES DUAL PANELS (SET 1 LEFT <-> SET 2 RIGHT) */}
            {centerTab === 'samples' && (
              <div className="flex-1 p-5 grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
                {/* LEFT PANEL: SET 1 SAMPLES */}
                <div
                  onDragOver={e => e.preventDefault()}
                  onDrop={e => handlePanelFileDrop(e, 'left')}
                  className="lg:col-span-5 bg-[#12162e]/85 border border-[#262e57] rounded-2xl p-4 flex flex-col gap-3 shadow-xl min-h-[480px]"
                >
                  <div className="flex items-center justify-between border-b border-[#262e57] pb-2.5 gap-2">
                    <div className="min-w-0">
                      <span className="text-[10px] font-mono text-[#8b7cff] uppercase tracking-widest block">SET 1 · СЕМПЛОВИ (.KMP / .KSF / .PCM)</span>
                      <h3 className="text-xs font-bold text-white truncate">
                        {sourceSet ? `${sourceSet.setName} (${filteredSourceSamples.length} семплови)` : 'Нема вчитано SET 1'}
                      </h3>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button onClick={() => sourceFolderInputRef.current?.click()} className="px-2.5 py-1 bg-[#6d4aff]/20 text-[#8b7cff] border border-[#6d4aff]/40 text-[11px] font-bold rounded-lg">.SET</button>
                      <button onClick={() => sourceZipInputRef.current?.click()} className="px-2.5 py-1 bg-[#0c0f22] text-slate-200 border border-[#262e57] text-[11px] font-bold rounded-lg">.ZIP</button>
                    </div>
                  </div>

                  {!sourceSet ? (
                    <div className="flex-1 flex flex-col items-center justify-center text-center gap-3 border border-dashed border-[#262e57] rounded-xl p-6 bg-[#0c0f22]/60">
                      <HardDrive className="w-10 h-10 text-[#8b7cff]" />
                      <p className="text-xs text-slate-300">Вчитајте SET 1 за преглед на сите мултисемплови и PCM звуци.</p>
                    </div>
                  ) : (
                    <div className="flex-1 flex flex-col gap-1.5 max-h-[430px] overflow-y-auto pr-1">
                      <div className="flex items-center justify-between text-[11px] font-mono text-slate-400 pb-1.5 border-b border-[#262e57] sticky top-0 bg-[#12162e] z-10">
                        <label className="flex items-center gap-1.5 cursor-pointer text-white">
                          <input
                            type="checkbox"
                            checked={filteredSourceSamples.length > 0 && filteredSourceSamples.every(s => selectedSourceSampleIds.has(s.id))}
                            onChange={e => setSelectedSourceSampleIds(e.target.checked ? new Set(filteredSourceSamples.map(s => s.id)) : new Set())}
                            className="accent-[#6d4aff]"
                          />
                          <span>Сите семплови ({filteredSourceSamples.length})</span>
                        </label>
                        <span className="text-[10px]">
                          {(filteredSourceSamples.reduce((a, b) => a + b.fileSize, 0) / (1024 * 1024)).toFixed(1)} MB
                        </span>
                      </div>

                      {filteredSourceSamples.length === 0 ? (
                        <div className="py-12 text-center text-xs text-slate-500 font-mono">Нема .KMP / .KSF / .PCM семплови во SET 1.</div>
                      ) : (
                        filteredSourceSamples.map((smp, idx) => {
                          const checked = selectedSourceSampleIds.has(smp.id);
                          const sizeLabel = smp.fileSize >= 1024 * 1024
                            ? `${(smp.fileSize / (1024 * 1024)).toFixed(2)} MB`
                            : `${(smp.fileSize / 1024).toFixed(1)} KB`;
                          return (
                            <div
                              key={smp.id}
                              draggable
                              onDragStart={() => setDraggedSample(smp)}
                              className={`p-2 rounded-lg border flex items-center justify-between gap-2 cursor-grab active:cursor-grabbing text-xs ${checked ? 'bg-[#6d4aff]/15 border-[#6d4aff]' : 'bg-[#0c0f22] border-[#262e57] hover:border-[#6d4aff]/60'}`}
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => setSelectedSourceSampleIds(prev => {
                                    const next = new Set(prev);
                                    if (next.has(smp.id)) next.delete(smp.id);
                                    else next.add(smp.id);
                                    return next;
                                  })}
                                  className="accent-[#6d4aff] shrink-0"
                                />
                                <span className="font-mono text-[10px] text-slate-500 w-5 shrink-0">{idx + 1}</span>
                                <div className="min-w-0">
                                  <span className="font-bold text-white block truncate">{smp.fileName}</span>
                                  <span className="text-[10px] font-mono text-slate-400">{sizeLabel}</span>
                                </div>
                              </div>
                              <div className="flex items-center gap-1 shrink-0">
                                <button
                                  onClick={() => handlePreviewSample(smp)}
                                  className={`p-1.5 rounded ${playingSampleId === smp.id ? 'bg-[#0ea5e9] text-white' : 'bg-cyan-400/20 hover:bg-[#0ea5e9] text-[#22d3ee] hover:text-white'}`}
                                  title="Слушни оригинален семпл"
                                >
                                  <Play className="w-3 h-3" />
                                </button>
                                <button
                                  onClick={() => transferSamplesIntoTarget([smp])}
                                  className="p-1.5 rounded bg-[#6d4aff]/20 hover:bg-[#6d4aff] text-[#8b7cff] hover:text-white"
                                  title="Пренеси семпл во SET 2"
                                >
                                  <ChevronRight className="w-3 h-3" />
                                </button>
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>

                {/* MIDDLE TRANSFER BUTTONS */}
                <div className="lg:col-span-2 flex lg:flex-col items-center justify-center gap-2.5 py-2">
                  <button
                    onClick={() => {
                      transferSamplesIntoTarget(sourceSamples.filter(s => selectedSourceSampleIds.has(s.id)));
                      setSelectedSourceSampleIds(new Set());
                    }}
                    disabled={selectedSourceSampleIds.size === 0}
                    className="w-full lg:w-28 py-2.5 px-3 rounded-xl bg-[#6d4aff] hover:bg-[#5b37ee] disabled:opacity-40 text-white font-bold text-xs flex items-center justify-center gap-1.5 shadow"
                  >
                    <span>&gt;</span><span className="hidden xl:inline text-[10px]">Пренеси</span>
                  </button>
                  <button
                    onClick={() => transferSamplesIntoTarget(filteredSourceSamples)}
                    disabled={filteredSourceSamples.length === 0}
                    className="w-full lg:w-28 py-2.5 px-3 rounded-xl bg-[#12162e]/85 hover:bg-[#1a2042] border border-[#262e57] disabled:opacity-40 text-slate-200 font-bold text-xs flex items-center justify-center gap-1.5"
                  >
                    <ChevronsRight className="w-4 h-4 text-[#8b7cff]" /><span className="hidden xl:inline text-[10px]">Сите</span>
                  </button>
                  <div className="h-[1px] w-12 bg-[#262e57] my-1 hidden lg:block"></div>
                  <button
                    onClick={() => {
                      setTargetSamples(prev => prev.filter(s => !selectedTargetSampleIds.has(s.id)));
                      setSelectedTargetSampleIds(new Set());
                    }}
                    disabled={selectedTargetSampleIds.size === 0}
                    className="w-full lg:w-28 py-2.5 px-3 rounded-xl bg-[#12162e]/85 hover:bg-rose-950/60 border border-[#262e57] disabled:opacity-40 text-slate-300 font-bold text-xs flex items-center justify-center gap-1.5"
                  >
                    <ChevronLeft className="w-4 h-4 text-rose-400" /><span className="hidden xl:inline text-[10px]">Тргни</span>
                  </button>
                  <button
                    onClick={() => { setTargetSamples([]); setSelectedTargetSampleIds(new Set()); }}
                    className="w-full lg:w-28 py-2.5 px-3 rounded-xl bg-[#12162e]/85 hover:bg-rose-950/60 border border-[#262e57] text-slate-300 font-bold text-xs flex items-center justify-center gap-1.5"
                  >
                    <ChevronsLeft className="w-4 h-4 text-rose-400" /><span className="hidden xl:inline text-[10px]">Испразни</span>
                  </button>
                </div>

                {/* RIGHT PANEL: SET 2 SAMPLES */}
                <div
                  onDragOver={e => e.preventDefault()}
                  onDrop={e => {
                    e.preventDefault();
                    if (draggedSample) {
                      transferSamplesIntoTarget([draggedSample]);
                      setDraggedSample(null);
                    } else {
                      handlePanelFileDrop(e, 'right');
                    }
                  }}
                  className="lg:col-span-5 bg-[#12162e]/85 border border-[#262e57] rounded-2xl p-4 flex flex-col gap-3 shadow-xl min-h-[480px]"
                >
                  <div className="flex items-center justify-between border-b border-[#262e57] pb-2.5 gap-2">
                    <div className="min-w-0">
                      <span className="text-[10px] font-mono text-[#22d3ee] uppercase tracking-widest block">SET 2 · СЕМПЛОВИ (.KMP / .KSF / .PCM)</span>
                      <h3 className="text-xs font-bold text-white truncate">
                        {targetSet ? `${targetSet.setName} (${filteredTargetSamples.length})` : `Нов SET 2 (${filteredTargetSamples.length} семплови)`}
                      </h3>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button onClick={() => targetFolderInputRef.current?.click()} className="px-2.5 py-1 bg-cyan-400/20 text-[#22d3ee] border border-cyan-400/40 text-[11px] font-bold rounded-lg">.SET</button>
                      <button onClick={() => targetZipInputRef.current?.click()} className="px-2.5 py-1 bg-[#0c0f22] text-slate-200 border border-[#262e57] text-[11px] font-bold rounded-lg">.ZIP</button>
                    </div>
                  </div>

                  <div className="flex-1 flex flex-col gap-1.5 max-h-[430px] overflow-y-auto pr-1">
                    <div className="flex items-center justify-between text-[11px] font-mono text-slate-400 pb-1.5 border-b border-[#262e57] sticky top-0 bg-[#12162e] z-10">
                      <span className="text-white">Вкупно во SET 2: {filteredTargetSamples.length}</span>
                      <span className="text-[#22d3ee]">
                        {(filteredTargetSamples.reduce((a, b) => a + b.fileSize, 0) / (1024 * 1024)).toFixed(1)} MB
                      </span>
                    </div>

                    {filteredTargetSamples.length === 0 ? (
                      <div className="py-12 text-center text-xs text-slate-500 font-mono border border-dashed border-[#262e57] rounded-xl">
                        Вчитајте SET 2 или повлечете семплови од SET 1 овде.
                      </div>
                    ) : (
                      filteredTargetSamples.map((smp, idx) => {
                        const checked = selectedTargetSampleIds.has(smp.id);
                        const sizeLabel = smp.fileSize >= 1024 * 1024
                          ? `${(smp.fileSize / (1024 * 1024)).toFixed(2)} MB`
                          : `${(smp.fileSize / 1024).toFixed(1)} KB`;
                        return (
                          <div
                            key={smp.id}
                            onClick={() => setSelectedTargetSampleIds(prev => {
                              const next = new Set(prev);
                              if (next.has(smp.id)) next.delete(smp.id);
                              else next.add(smp.id);
                              return next;
                            })}
                            className={`p-2 rounded-lg border flex items-center justify-between gap-2 cursor-pointer text-xs ${
                              checked
                                ? 'bg-[#6d4aff]/15 border-[#6d4aff]'
                                : smp.isTransferred
                                  ? 'bg-cyan-950/30 border-cyan-400/40'
                                  : 'bg-[#0c0f22] border-[#262e57]'
                            }`}
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="font-mono text-[10px] text-slate-500 w-5 shrink-0">{idx + 1}</span>
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <span className="font-bold text-white truncate">{smp.fileName}</span>
                                  {smp.isTransferred && <span className="px-1 py-0.2 rounded bg-cyan-400/20 text-cyan-300 text-[9px] font-mono">НОВО</span>}
                                </div>
                                <span className="text-[10px] font-mono text-slate-400">{sizeLabel}</span>
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              <button
                                onClick={e => { e.stopPropagation(); handlePreviewSample(smp); }}
                                className={`p-1 rounded ${playingSampleId === smp.id ? 'bg-[#0ea5e9] text-white' : 'text-[#22d3ee] hover:bg-cyan-400/20'}`}
                                title="Слушни семпл"
                              >
                                <Play className="w-3 h-3" />
                              </button>
                              <button
                                onClick={e => {
                                  e.stopPropagation();
                                  setTargetSamples(prev => prev.filter(x => x.id !== smp.id));
                                }}
                                className="text-slate-500 hover:text-rose-400"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* SUB-TAB: SOUND MAPPING COMPATIBILITY TABLE */}
            {centerTab === 'mapping' && (
              <div className="flex-1 p-5">
                <div className="bg-[#12162e]/85 border border-[#262e57] rounded-2xl p-5 flex flex-col gap-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-mono font-bold text-[#8b7cff] uppercase">
                      Табела за компатибилност на звуци ({sourceModel} ➔ {targetModel})
                    </h3>
                    <div className="flex items-center gap-3 text-[10px] font-mono">
                      <span className="text-emerald-400">● GREEN = Постои</span>
                      <span className="text-amber-400">● YELLOW = Најблизок</span>
                      <span className="text-rose-400">● RED = Нема еквивалент</span>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                    {SOUND_MAPPING_DICTIONARY.map(item => {
                      const info = item.targetByModel[targetModel] || { name: 'Default GM Sound', status: 'yellow' as const };
                      const selectedVal = soundMappingOverrides[item.id] || info.name;
                      return (
                        <div key={item.id} className="p-3 bg-[#0c0f22] border border-[#262e57] rounded-xl flex items-center justify-between gap-3 text-xs">
                          <div className="min-w-0">
                            <span className="font-bold text-white block truncate">{item.sourceSound}</span>
                            <span className="text-[10px] font-mono text-slate-500">Program #{item.programNum}</span>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className={`w-2.5 h-2.5 rounded-full ${
                              info.status === 'green' ? 'bg-emerald-400' : info.status === 'yellow' ? 'bg-amber-400' : 'bg-rose-500'
                            }`}></span>
                            <select
                              value={selectedVal}
                              onChange={e => setSoundMappingOverrides(prev => ({ ...prev, [item.id]: e.target.value }))}
                              className="bg-[#12162e]/85 border border-[#262e57] rounded px-2 py-1 text-xs text-slate-200 max-w-[200px]"
                            >
                              <option value={info.name}>{info.name}</option>
                              {TARGET_SOUND_OPTIONS.filter(o => o !== info.name).map(opt => (
                                <option key={opt} value={opt}>{opt}</option>
                              ))}
                            </select>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

            {/* BOTTOM EXPORT BAR */}
            <div className="bg-[#0c0f22] border-t border-[#262e57] px-5 py-3.5 flex flex-wrap items-center justify-between gap-4 shrink-0 mt-auto">
              <div className="flex items-center gap-3 flex-wrap">
                <div className="flex flex-col gap-1">
                  <span className="text-[10px] font-mono text-slate-500 uppercase">{t.newSetName}</span>
                  <input
                    type="text"
                    value={exportName}
                    onChange={e => setExportName(e.target.value)}
                    className="bg-[#12162e]/85 border border-[#262e57] rounded-lg px-3 py-1.5 text-xs text-white font-bold w-56"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <span className="text-[10px] font-mono text-slate-500 uppercase">ИЗВОР ЗА ИЗВОЗ</span>
                  <select
                    value={exportTargetScope}
                    onChange={e => setExportTargetScope(e.target.value as any)}
                    className="bg-[#12162e]/85 border border-[#262e57] rounded-lg px-3 py-1.5 text-xs text-white font-semibold"
                  >
                    <option value="auto">
                      Автоматски ({(Boolean(targetSet) || targetAllTransferredStyles.length > 0 || targetSamples.length > 0) ? `SET 2 · ${targetRamUsedMb.toFixed(1)} MB` : `SET 1 · ${sourceSizeMb.toFixed(1)} MB`})
                    </option>
                    <option value="target">SET 2 (Десно · {targetRamUsedMb.toFixed(1)} MB)</option>
                    <option value="source">SET 1 (Лево · {sourceSizeMb.toFixed(1)} MB)</option>
                  </select>
                </div>
                {sourceSet && targetRamUsedMb > 0 && exportTargetScope !== 'source' && targetRamUsedMb < sourceSizeMb * 0.8 && (
                  <button
                    onClick={handleReplicateFullSet}
                    className="mt-4 px-2.5 py-1.5 rounded-lg bg-[#6d4aff]/15 border border-[#6d4aff]/40 text-[#8b7cff] hover:bg-[#6d4aff]/25 text-[11px] font-bold flex items-center gap-1.5"
                    title="SET 2 има помалку MB од SET 1 — кликнете за да го пресликате целиот SET 1 100%"
                  >
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                    SET 2 е {targetRamUsedMb.toFixed(0)} MB (SET 1: {sourceSizeMb.toFixed(0)} MB) · Пресликај 100%
                  </button>
                )}
              </div>

              <div className="flex items-center gap-2.5 flex-wrap">
                <button
                  onClick={() => handleRealExportSet()}
                  className="px-5 py-3 bg-[#0ea5e9] hover:bg-[#0284c7] text-white font-black text-xs rounded-xl shadow-lg shadow-cyan-500/25 flex items-center gap-2 transition-colors"
                  title="Директен запис на отпакувана .SET папка на PC или USB стик (без ZIP)"
                >
                  <Folder className="w-4 h-4" /> Real Export .SET (Папка)
                </button>
                <button
                  onClick={() => handleExportZip()}
                  className="px-6 py-3 bg-gradient-to-r from-[#6d4aff] via-[#4f46e5] to-[#0ea5e9] hover:opacity-95 text-white font-black text-xs rounded-xl shadow-lg shadow-[#6d4aff]/30 flex items-center gap-2 transition-all"
                >
                  <Download className="w-4 h-4" /> {t.exportBtn}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ==================== VIEW: SET ORGANIZER (FULL GA STUDIO v3 COMPLETE WORKSPACE) ==================== */}
        {activeView === 'organizer' && (
          <div className="flex-1 flex flex-col min-h-0 bg-transparent">
            {!sourceSet ? (
              <div className="flex-1 flex flex-col items-center justify-center gap-4 p-8">
                <Folder className="w-12 h-12 text-[#8b7cff]" />
                <p className="text-sm text-slate-300">{t.noSetLoaded}</p>
                <div className="flex gap-3">
                  <button onClick={() => sourceFolderInputRef.current?.click()} className="px-5 py-2.5 bg-[#6d4aff] text-white font-bold text-xs rounded-xl">{t.loadFolder}</button>
                  <button onClick={() => sourceZipInputRef.current?.click()} className="px-5 py-2.5 bg-[#12162e]/85 border border-[#262e57] text-white font-bold text-xs rounded-xl">{t.loadZip}</button>
                </div>
              </div>
            ) : (
              <>
                {/* ORGANIZER TOP TOOLBAR */}
                <div className="bg-[#0c0f22] border-b border-[#262e57] px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-xs relative">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <div className="flex items-center bg-[#12162e]/85 border border-[#262e57] rounded-lg p-0.5">
                      <button
                        onClick={() => setOrganizerTab('styles')}
                        className={`px-3 py-1 rounded-md font-bold transition-colors ${organizerTab === 'styles' ? 'bg-[#6d4aff] text-white' : 'text-slate-400 hover:text-white'}`}
                      >
                        Ритми
                      </button>
                      <button
                        onClick={() => setOrganizerTab('kbs')}
                        className={`px-3 py-1 rounded-md font-bold transition-colors ${organizerTab === 'kbs' ? 'bg-[#6d4aff] text-white' : 'text-slate-400 hover:text-white'}`}
                      >
                        Keyboard Set-ови
                      </button>
                    </div>

                    <div className="relative">
                      <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-2" />
                      <input
                        type="text"
                        value={organizerSearch}
                        onChange={e => setOrganizerSearch(e.target.value)}
                        placeholder="Пребарај по име..."
                        className="bg-[#12162e]/85 border border-[#262e57] rounded-lg pl-8 pr-3 py-1.5 text-xs text-white w-44 focus:outline-none focus:border-[#6d4aff]"
                      />
                    </div>

                    <div className="flex items-center gap-1">
                      <button
                        onClick={handleUndo}
                        disabled={undoStack.length === 0}
                        title="Врати назад (Undo)"
                        className="p-1.5 rounded-lg bg-[#12162e]/85 border border-[#262e57] text-slate-300 hover:text-white disabled:opacity-35"
                      >
                        <Undo2 className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={handleRedo}
                        disabled={redoStack.length === 0}
                        title="Повтори (Redo)"
                        className="p-1.5 rounded-lg bg-[#12162e]/85 border border-[#262e57] text-slate-300 hover:text-white disabled:opacity-35"
                      >
                        <Redo2 className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    <button
                      onClick={() => setOrganizerTab(prev => (prev === 'logs' ? 'styles' : 'logs'))}
                      className={`px-2.5 py-1.5 rounded-lg border flex items-center gap-1.5 font-semibold ${
                        organizerTab === 'logs'
                          ? 'bg-[#6d4aff] border-[#6d4aff] text-white'
                          : 'bg-[#12162e]/85 border-[#262e57] text-slate-300 hover:text-white'
                      }`}
                    >
                      <History className="w-3.5 h-3.5" /> Логови
                    </button>

                    <div className="relative">
                      <button
                        onClick={() => setShowToolsDropdown(v => !v)}
                        className="px-2.5 py-1.5 bg-[#12162e]/85 hover:bg-[#1a2042] border border-[#262e57] rounded-lg text-slate-200 font-semibold flex items-center gap-1"
                      >
                        <Sliders className="w-3.5 h-3.5 text-[#8b7cff]" /> Алатки <ChevronDown className="w-3 h-3" />
                      </button>
                      {showToolsDropdown && (
                        <div className="absolute left-0 mt-1 w-56 bg-[#12162e]/85 border border-[#262e57] rounded-xl shadow-2xl z-40 py-1.5 flex flex-col">
                          {[
                            { label: 'Пренеси во друг сет (Лево / Десно)', action: () => setActiveView('transfer') },
                            { label: 'GA Нивелатор', action: () => setActiveView('normalizer') },
                            { label: 'GA DK Tuner', action: () => setActiveView('dktuner') },
                            { label: 'GA Sample Manager (.WAV)', action: () => setActiveView('samples') },
                            { label: 'GA Event Editor', action: () => setActiveView('event_editor') },
                            { label: 'GA DrumLab (Во живо)', action: () => setActiveView('drumlab') },
                          ].map(item => (
                            <button
                              key={item.label}
                              onClick={() => { setShowToolsDropdown(false); item.action(); }}
                              className="px-3.5 py-2 text-left text-xs text-slate-200 hover:bg-[#1a2042] hover:text-white"
                            >
                              {item.label}
                            </button>
                          ))}
                          <div className="border-t border-[#262e57] my-1"></div>
                          <button
                            onClick={() => {
                              setShowToolsDropdown(false);
                              if (!sourceSet || duplicatesCount === 0) {
                                notify('info', 'Нема пронајдено дупликати во сетот.');
                                return;
                              }
                              pushUndoSnapshot();
                              const seen = new Set<string>();
                              let removed = 0;
                              const deduped = sourceSet.styles.filter(s => {
                                const k = s.name.toLowerCase();
                                if (seen.has(k)) { removed++; return false; }
                                seen.add(k);
                                return true;
                              });
                              setSourceSet({ ...sourceSet, styles: deduped });
                              setRemovedCount(c => c + removed);
                              setEditsCount(c => c + removed);
                              notify('success', `Исчистени ${removed} дупликат ритми.`);
                            }}
                            className="px-3.5 py-2 text-left text-xs text-cyan-300 hover:bg-[#1a2042]"
                          >
                            Исчисти дупликати ({duplicatesCount})
                          </button>
                        </div>
                      )}
                    </div>

                    <button
                      onClick={() => setShowBatchRenameModal(true)}
                      className="px-3 py-1.5 bg-[#12162e]/85 hover:bg-[#1a2042] border border-[#262e57] rounded-lg text-slate-200 font-semibold"
                    >
                      Преименувај повеќе
                    </button>
                    <button
                      onClick={() => {
                        if (organizerSelectedIds.size === 0) return;
                        pushUndoSnapshot();
                        const count = organizerSelectedIds.size;
                        setSourceSet(prev => prev ? { ...prev, styles: prev.styles.filter(s => !organizerSelectedIds.has(s.id)) } : null);
                        setRemovedCount(c => c + count);
                        setEditsCount(c => c + count);
                        setOrganizerSelectedIds(new Set());
                        notify('info', `Отстранети ${count} ритми од сетот.`);
                      }}
                      disabled={organizerSelectedIds.size === 0}
                      className="px-3 py-1.5 bg-[#12162e]/85 border border-[#262e57] rounded-lg text-slate-300 hover:text-rose-300 disabled:opacity-40"
                    >
                      Острани ги избраните{organizerSelectedIds.size > 0 ? ` (${organizerSelectedIds.size})` : ''}
                    </button>
                    <button
                      onClick={() => {
                        setNewBankDraft(`USER${String(sourceBanksList.length + 1).padStart(2, '0')}`);
                        setShowNewBankModal(true);
                      }}
                      className="px-3 py-1.5 bg-[#12162e]/85 hover:bg-[#1a2042] border border-[#262e57] rounded-lg text-white font-semibold"
                    >
                      Нова банка
                    </button>
                  </div>

                  <div className="flex items-center gap-3 text-xs font-mono relative">
                    <span className="text-slate-300 font-bold">
                      {organizerTab === 'kbs' ? sourceSet.performances.length : sourceSet.styles.length} <span className="text-slate-500 font-normal">ставки</span>
                    </span>
                    <button
                      onClick={() => setShowOrganizerInfo(v => !v)}
                      className="text-slate-400 hover:text-white"
                      title="Информации за распоредување"
                    >
                      <Info className="w-4 h-4" />
                    </button>
                    {showOrganizerInfo && (
                      <div className="absolute right-0 top-8 w-72 bg-[#12162e]/85 border border-[#6d4aff]/40 rounded-xl p-3 text-[11px] font-sans text-slate-300 shadow-2xl z-40">
                        Кликнете ритам за бинарен преглед/Hex, кликнете на иконата за молив за преименување, или влечете (Drag & Drop) ритам во друг празен слот или банка.
                      </div>
                    )}
                  </div>
                </div>

                {/* LIVE AUDITION BAR IN ORGANIZER WHEN PLAYING */}
                {auditionMeta && renderAuditionDeck()}

                {/* BODY: LEFT BANKS SIDEBAR + CENTER STACKED PAGE CARDS + RIGHT RITAM STATS */}
                <div className="flex-1 flex min-h-0 overflow-hidden">
                  {/* LEFT BANKS SIDEBAR WITH FILL BARS */}
                  <div className="w-52 bg-[#0c0f22] border-r border-[#1e2548] overflow-y-auto p-2.5 flex flex-col gap-1 shrink-0">
                    {(organizerTab === 'kbs'
                      ? (() => {
                          const map = new Map<string, number>();
                          sourceSet.performances.forEach(p => map.set(p.bankName, (map.get(p.bankName) || 0) + 1));
                          return Array.from(map.entries()).map(([name, count]) => ({ name, count }));
                        })()
                      : sourceBanksList
                    ).map(b => {
                      const isActive = selectedSourceBank === b.name;
                      const fillPct = Math.min(100, Math.round((b.count / 48) * 100));
                      return (
                        <button
                          key={b.name}
                          onClick={() => {
                            setSelectedSourceBank(b.name);
                            const el = document.getElementById(`org-bank-${encodeURIComponent(b.name)}`);
                            el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                          }}
                          className={`px-2.5 py-2 rounded-lg text-left transition-colors flex flex-col gap-1 ${
                            isActive ? 'bg-[#1a2042] text-white' : 'hover:bg-[#12162e]/85 text-slate-300'
                          }`}
                        >
                          <div className="flex items-center justify-between text-xs font-bold w-full">
                            <span className="truncate">{b.name}</span>
                            <span className="text-[10px] font-mono text-slate-400">{b.count}</span>
                          </div>
                          <div className="w-full h-[2px] bg-[#1a2042] rounded-full overflow-hidden">
                            <div
                              className={`h-full ${isActive ? 'bg-[#6d4aff]' : 'bg-slate-400/70'}`}
                              style={{ width: `${Math.max(4, fillPct)}%` }}
                            />
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {/* CENTER WORKSPACE: ALL BANKS WITH 10-SLOT PAGE CARDS (2 COLS x 5 ROWS) */}
                  <div className="flex-1 p-5 overflow-y-auto flex flex-col gap-7">
                    {organizerTab === 'logs' ? (
                      <div className="bg-[#12162e]/85 border border-[#262e57] rounded-2xl p-4 font-mono text-[11px] text-slate-300 flex flex-col gap-2">
                        <div className="flex items-center justify-between border-b border-[#262e57] pb-2">
                          <span className="font-bold text-white uppercase">Логови на активности ({conversionLogs.length})</span>
                          <button onClick={() => setOrganizerTab('styles')} className="px-2.5 py-1 bg-[#6d4aff] text-white rounded text-[11px] font-sans font-bold">Назад кон ритми</button>
                        </div>
                        {conversionLogs.length === 0 ? 'Нема активности сè уште.' : conversionLogs.map((l, i) => <div key={i}>{l}</div>)}
                      </div>
                    ) : organizerTab === 'kbs' ? (
                      (() => {
                        const q = organizerSearch.trim().toLowerCase();
                        const kbsByBank = new Map<string, typeof sourceSet.performances>();
                        sourceSet.performances.forEach(p => {
                          if (q && !p.name.toLowerCase().includes(q)) return;
                          const arr = kbsByBank.get(p.bankName) || [];
                          arr.push(p);
                          kbsByBank.set(p.bankName, arr);
                        });
                        if (kbsByBank.size === 0) {
                          return <div className="py-16 text-center text-xs text-slate-500 font-mono">Нема пронајдено Keyboard Set-ови во овој сет.</div>;
                        }
                        return Array.from(kbsByBank.entries()).map(([bankName, items]) => {
                          const totalPages = Math.max(1, Math.ceil(items.length / 10));
                          return (
                            <section key={bankName} id={`org-bank-${encodeURIComponent(bankName)}`} className="flex flex-col gap-3">
                              <div className="flex items-center justify-between border-b border-[#262e57]/60 pb-1.5">
                                <div className="flex items-baseline gap-2.5">
                                  <h3 className="text-sm font-black text-white">{bankName}</h3>
                                  <span className="text-xs font-mono text-slate-500">{items.length}</span>
                                </div>
                              </div>
                              <div className="grid grid-cols-1 md:grid-cols-2 2xl:grid-cols-3 gap-3">
                                {Array.from({ length: totalPages }).map((_, pageIdx) => {
                                  const pageBase = pageIdx * 10;
                                  return (
                                    <div key={pageIdx} className="bg-[#12162e]/85 border border-[#262e57] rounded-xl overflow-hidden flex flex-col">
                                      <div className="grid grid-cols-2 divide-x divide-[#262e57]/70 p-2 gap-x-2">
                                        {[0, 1].map(col => (
                                          <div key={col} className="flex flex-col gap-1 px-1">
                                            {Array.from({ length: 5 }).map((__, row) => {
                                              const slotOffset = col * 5 + row;
                                              const absIdx = pageBase + slotOffset;
                                              const kb = items[absIdx];
                                              return (
                                                <div key={slotOffset} className="h-7 px-1.5 rounded flex items-center gap-1.5 text-xs">
                                                  <span className="font-mono text-[10px] text-slate-500 w-4 text-right shrink-0">{absIdx + 1}</span>
                                                  {kb ? (
                                                    <span className="font-bold text-white truncate">{kb.name}</span>
                                                  ) : (
                                                    <span className="text-slate-600 text-[11px]">— празно —</span>
                                                  )}
                                                </div>
                                              );
                                            })}
                                          </div>
                                        ))}
                                      </div>
                                      <div className="grid grid-flow-col auto-cols-fr border-t border-[#262e57] bg-[#0c0f22]/80 text-[10px] font-mono">
                                        {Array.from({ length: totalPages }).map((__, pNum) => (
                                          <div
                                            key={pNum}
                                            className={`py-1 text-center ${
                                              pNum === pageIdx ? 'border-t-2 border-[#6d4aff] text-white font-bold bg-[#12162e]/85' : 'text-slate-500'
                                            }`}
                                          >
                                            {pNum + 1}
                                          </div>
                                        ))}
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </section>
                          );
                        });
                      })()
                    ) : (
                      (() => {
                        const q = organizerSearch.trim().toLowerCase();
                        const banksToShow = sourceBanksList.filter(b => {
                          if (!q) return true;
                          return sourceSet.styles.some(s => s.bankName === b.name && s.name.toLowerCase().includes(q));
                        });
                        if (sourceBanksList.length === 0) {
                          return (
                            <div className="py-12 px-6 max-w-xl mx-auto my-auto bg-[#12162e]/85 border border-[#262e57] rounded-2xl flex flex-col items-center text-center gap-3">
                              <AlertCircle className="w-10 h-10 text-[#8b7cff]" />
                              <h3 className="text-sm font-bold text-white">Во папката "{sourceSet.setName}" не се пронајдени ритми (.STY / .STG)</h3>
                              <p className="text-xs text-slate-400 leading-relaxed">
                                Вчитани се {sourceSet.rawFilesCount} фајлови ({sourceSet.performances.length} Keyboard Set-ови, {sourceSet.sounds.length} звуци/семплови).
                                Осигурете се дека ја избирате главната <strong>.SET</strong> или <strong>.KST</strong> папка (која содржи <code>STYLE/</code>).
                              </p>
                              <div className="flex flex-wrap justify-center gap-2 mt-1">
                                {sourceSet.performances.length > 0 && (
                                  <button onClick={() => setOrganizerTab('kbs')} className="px-3.5 py-2 bg-[#6d4aff] text-white font-bold text-xs rounded-xl">
                                    Отвори Keyboard Set-ови ({sourceSet.performances.length})
                                  </button>
                                )}
                                {sourceSet.sounds.length > 0 && (
                                  <button onClick={() => setActiveView('samples')} className="px-3.5 py-2 bg-[#0c0f22] border border-[#262e57] text-slate-200 font-bold text-xs rounded-xl">
                                    Отвори Семплови ({sourceSet.sounds.length})
                                  </button>
                                )}
                                <button onClick={() => sourceFolderInputRef.current?.click()} className="px-3.5 py-2 bg-[#0c0f22] border border-[#262e57] text-white font-bold text-xs rounded-xl">
                                  Избери друга .SET / .KST папка
                                </button>
                              </div>
                            </div>
                          );
                        }
                        if (banksToShow.length === 0) {
                          return <div className="py-16 text-center text-xs text-slate-500 font-mono">Нема ритми што одговараат на пребарувањето.</div>;
                        }
                        return banksToShow.map(b => {
                          const bankStyles = sourceSet.styles.filter(s => {
                            if (s.bankName !== b.name) return false;
                            if (!q) return true;
                            return s.name.toLowerCase().includes(q);
                          });
                          const minPages = Math.max(1, Math.ceil(bankStyles.length / 10));
                          const totalPages = Math.max(minPages, organizerExtraPages[b.name] || minPages);
                          const isRenamingThisBank = renamingBankName === b.name;

                          return (
                            <section key={b.name} id={`org-bank-${encodeURIComponent(b.name)}`} className="flex flex-col gap-2.5">
                              {/* BANK SECTION HEADER */}
                              <div className="flex items-center justify-between border-b border-[#262e57]/60 pb-1.5">
                                <div className="flex items-center gap-2.5">
                                  {isRenamingThisBank ? (
                                    <input
                                      autoFocus
                                      value={bankRenameDraft}
                                      onChange={e => setBankRenameDraft(e.target.value)}
                                      onKeyDown={e => {
                                        if (e.key === 'Enter' && bankRenameDraft.trim()) {
                                          const nextBank = bankRenameDraft.trim();
                                          pushUndoSnapshot();
                                          setSourceSet(prev => prev ? {
                                            ...prev,
                                            styles: prev.styles.map(s => s.bankName === b.name ? { ...s, bankName: nextBank } : s),
                                          } : null);
                                          setCustomBanks(prev => prev.map(cb => cb === b.name ? nextBank : cb));
                                          setEditsCount(c => c + 1);
                                          setRenamingBankName(null);
                                          notify('success', `Банката "${b.name}" преименувана во "${nextBank}".`);
                                        } else if (e.key === 'Escape') {
                                          setRenamingBankName(null);
                                        }
                                      }}
                                      onBlur={() => setRenamingBankName(null)}
                                      className="bg-[#12162e]/85 border border-[#6d4aff] rounded px-2 py-0.5 text-sm font-bold text-white"
                                    />
                                  ) : (
                                    <h3 className="text-sm font-black text-white">{b.name}</h3>
                                  )}
                                  <span className="text-xs font-mono text-slate-500">{bankStyles.length}</span>
                                </div>

                                <div className="flex items-center gap-1.5">
                                  <button
                                    onClick={() => {
                                      setRenamingBankName(b.name);
                                      setBankRenameDraft(b.name);
                                    }}
                                    className="px-2.5 py-1 bg-[#12162e]/85 hover:bg-[#1a2042] border border-[#262e57] rounded text-[11px] text-slate-300 font-semibold"
                                  >
                                    Име
                                  </button>
                                  <button
                                    onClick={() => {
                                      setOrganizerExtraPages(prev => ({
                                        ...prev,
                                        [b.name]: (prev[b.name] || minPages) + 1,
                                      }));
                                    }}
                                    className="px-2.5 py-1 bg-[#12162e]/85 hover:bg-[#1a2042] border border-[#262e57] rounded text-[11px] text-slate-300 font-semibold"
                                  >
                                    + Страница
                                  </button>
                                </div>
                              </div>

                              {/* SIDE-BY-SIDE PAGE CARDS (2 COLS x 5 ROWS = 10 SLOTS PER PAGE) */}
                              <div className="grid grid-cols-1 md:grid-cols-2 2xl:grid-cols-3 gap-3">
                                {Array.from({ length: totalPages }).map((_, pageIdx) => {
                                  const pageBase = pageIdx * 10;
                                  return (
                                    <div key={pageIdx} className="bg-[#12162e]/85 border border-[#262e57] rounded-xl overflow-hidden flex flex-col shadow-sm">
                                      <div className="grid grid-cols-2 divide-x divide-[#262e57]/60 p-2 gap-x-2">
                                        {[0, 1].map(col => (
                                          <div key={col} className="flex flex-col gap-0.5 px-1">
                                            {Array.from({ length: 5 }).map((__, row) => {
                                              const slotOffset = col * 5 + row;
                                              const absIdx = pageBase + slotOffset;
                                              const st = bankStyles[absIdx];

                                              if (!st) {
                                                return (
                                                  <div
                                                    key={slotOffset}
                                                    onDragOver={e => e.preventDefault()}
                                                    onDrop={e => {
                                                      e.preventDefault();
                                                      if (!draggedOrgStyle) return;
                                                      if (draggedOrgStyle.bankName === b.name) return;
                                                      pushUndoSnapshot();
                                                      setSourceSet(prev => prev ? {
                                                        ...prev,
                                                        styles: prev.styles.map(s =>
                                                          s.id === draggedOrgStyle.id ? { ...s, bankName: b.name } : s
                                                        ),
                                                      } : null);
                                                      setMovedCount(c => c + 1);
                                                      setEditsCount(c => c + 1);
                                                      setDraggedOrgStyle(null);
                                                      notify('info', `Преместен "${draggedOrgStyle.name}" во банка "${b.name}".`);
                                                    }}
                                                    className="h-7 px-1.5 rounded flex items-center gap-1.5 text-[11px] text-slate-600 hover:bg-[#0c0f22]/50"
                                                  >
                                                    <span className="font-mono text-[10px] w-4 text-right shrink-0">{absIdx + 1}</span>
                                                    <span className="truncate">— празно —</span>
                                                  </div>
                                                );
                                              }

                                              const sel = organizerSelectedIds.has(st.id);
                                              const isRenamingThis = renamingStyleId === st.id;

                                              return (
                                                <div
                                                  key={st.id}
                                                  draggable={!isRenamingThis}
                                                  onDragStart={() => setDraggedOrgStyle(st)}
                                                  onDragOver={e => e.preventDefault()}
                                                  onDrop={e => {
                                                    e.preventDefault();
                                                    if (!draggedOrgStyle || draggedOrgStyle.id === st.id) return;
                                                    pushUndoSnapshot();
                                                    setSourceSet(prev => {
                                                      if (!prev) return null;
                                                      const moved = { ...draggedOrgStyle, bankName: b.name };
                                                      const without = prev.styles.filter(s => s.id !== draggedOrgStyle.id);
                                                      const targetIndex = without.findIndex(s => s.id === st.id);
                                                      if (targetIndex >= 0) {
                                                        without.splice(targetIndex, 0, moved);
                                                      } else {
                                                        without.push(moved);
                                                      }
                                                      return { ...prev, styles: without };
                                                    });
                                                    setMovedCount(c => c + 1);
                                                    setEditsCount(c => c + 1);
                                                    setDraggedOrgStyle(null);
                                                  }}
                                                  onClick={() => !isRenamingThis && setInspectStyle(st)}
                                                  className={`group h-7 px-1.5 rounded flex items-center justify-between gap-1 text-xs cursor-pointer transition-colors ${
                                                    sel ? 'bg-[#6d4aff]/20 text-white' : 'hover:bg-[#1a2042]/70 text-slate-100'
                                                  }`}
                                                >
                                                  <div className="flex items-center gap-1.5 min-w-0 flex-1">
                                                    <button
                                                      type="button"
                                                      onClick={e => {
                                                        e.stopPropagation();
                                                        setOrganizerSelectedIds(prev => {
                                                          const next = new Set(prev);
                                                          if (next.has(st.id)) next.delete(st.id);
                                                          else next.add(st.id);
                                                          return next;
                                                        });
                                                      }}
                                                      title="Избери ритам"
                                                      className={`w-1.5 h-1.5 rounded-full shrink-0 transition-transform ${
                                                        sel ? 'bg-[#6d4aff] scale-125' : 'bg-slate-400/60 group-hover:bg-[#6d4aff]'
                                                      }`}
                                                    />
                                                    <span className="font-mono text-[10px] text-slate-500 w-4 text-right shrink-0">{absIdx + 1}</span>
                                                    {isRenamingThis ? (
                                                      <input
                                                        autoFocus
                                                        value={renameDraft}
                                                        onClick={e => e.stopPropagation()}
                                                        onChange={e => setRenameDraft(e.target.value)}
                                                        onKeyDown={e => {
                                                          if (e.key === 'Enter' && renameDraft.trim()) {
                                                            handleUpdateStyleMeta(st.id, { name: renameDraft.trim() });
                                                            setRenamedCount(c => c + 1);
                                                            setRenamingStyleId(null);
                                                          } else if (e.key === 'Escape') {
                                                            setRenamingStyleId(null);
                                                          }
                                                        }}
                                                        onBlur={() => setRenamingStyleId(null)}
                                                        className="bg-[#0c0f22] border border-[#6d4aff] rounded px-1 py-0 text-white text-[11px] w-full"
                                                      />
                                                    ) : (
                                                      <span
                                                        onDoubleClick={e => {
                                                          e.stopPropagation();
                                                          setRenamingStyleId(st.id);
                                                          setRenameDraft(st.name);
                                                        }}
                                                        className="font-semibold text-[11px] truncate"
                                                      >
                                                        {st.name}
                                                      </span>
                                                    )}
                                                  </div>

                                                  <div className="flex items-center gap-0.5 shrink-0">
                                                    <button
                                                      type="button"
                                                      onClick={e => {
                                                        e.stopPropagation();
                                                        handleAuditionStyle(st, 'SET 1');
                                                      }}
                                                      className={`p-0.5 rounded shrink-0 ${
                                                        auditionPlaying && auditionStyleRef?.id === st.id
                                                          ? 'bg-rose-600 text-white opacity-100'
                                                          : 'opacity-0 group-hover:opacity-100 text-[#22d3ee] hover:text-white'
                                                      }`}
                                                      title="Слушни ритам со оригинални семплови"
                                                    >
                                                      {auditionPlaying && auditionStyleRef?.id === st.id ? <Square className="w-2.5 h-2.5" /> : <Play className="w-2.5 h-2.5" />}
                                                    </button>
                                                    {!isRenamingThis && (
                                                      <button
                                                        type="button"
                                                        onClick={e => {
                                                          e.stopPropagation();
                                                          setRenamingStyleId(st.id);
                                                          setRenameDraft(st.name);
                                                        }}
                                                        className="opacity-0 group-hover:opacity-100 p-0.5 text-slate-400 hover:text-[#8b7cff] shrink-0"
                                                        title="Преименувај"
                                                      >
                                                        <Edit3 className="w-2.5 h-2.5" />
                                                      </button>
                                                    )}
                                                  </div>
                                                </div>
                                              );
                                            })}
                                          </div>
                                        ))}
                                      </div>

                                      {/* PAGE CARD FOOTER STRIP */}
                                      <div className="grid grid-flow-col auto-cols-fr border-t border-[#262e57] bg-[#0c0f22]/80 text-[10px] font-mono">
                                        {Array.from({ length: totalPages }).map((__, pNum) => (
                                          <div
                                            key={pNum}
                                            className={`py-1 text-center ${
                                              pNum === pageIdx
                                                ? 'border-t-2 border-[#6d4aff] text-white font-bold bg-[#12162e]/85'
                                                : 'text-slate-500'
                                            }`}
                                          >
                                            {pNum + 1}
                                          </div>
                                        ))}
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </section>
                          );
                        });
                      })()
                    )}
                  </div>

                  {/* RIGHT SIDEBAR: RITAM STATS CARD */}
                  <aside className="w-56 bg-[#0c0f22] border-l border-[#1e2548] p-4 hidden xl:flex flex-col gap-3 shrink-0">
                    <div>
                      <span className="text-[10px] font-mono font-bold text-[#8b7cff] uppercase tracking-wider block">
                        {organizerTab === 'kbs' ? 'KEYBOARD SET' : 'РИТАМ'}
                      </span>
                      <strong className="text-sm font-black text-white block truncate mt-0.5">{sourceSet.setName}</strong>
                    </div>
                    <div className="bg-[#12162e]/85 border border-[#262e57] rounded-xl p-3.5 flex flex-col gap-2.5 text-xs font-mono">
                      <div className="flex justify-between"><span className="text-slate-400">СТАВКИ</span><strong className="text-white">{sourceSet.styles.length}</strong></div>
                      <div className="flex justify-between"><span className="text-slate-400">БАНКИ</span><strong className="text-white">{sourceBanksList.length}</strong></div>
                      <div className="flex justify-between"><span className="text-slate-400">ПРЕИМЕНУВАНО</span><strong className="text-[#22d3ee]">{renamedCount}</strong></div>
                      <div className="flex justify-between"><span className="text-slate-400">ПРЕМЕСТЕНО</span><strong className="text-[#22d3ee]">{movedCount}</strong></div>
                      <div className="flex justify-between"><span className="text-slate-400">ОСТРАНЕТИ</span><strong className="text-rose-400">{removedCount}</strong></div>
                      <div className="flex justify-between"><span className="text-slate-400">ДУПЛИКАТИ</span><strong className="text-[#8b7cff]">{duplicatesCount}</strong></div>
                      <div className="flex justify-between"><span className="text-slate-400">ИЗМЕНИ</span><strong className="text-white">{editsCount}</strong></div>
                    </div>
                  </aside>
                </div>

                {/* BOTTOM SAVE BAR */}
                <div className="bg-[#0c0f22] border-t border-[#262e57] px-5 py-3 flex flex-wrap items-center gap-4 shrink-0">
                  <div className="flex flex-col gap-1">
                    <span className="text-[10px] font-mono text-slate-500 uppercase">{t.newSetName}</span>
                    <input
                      type="text"
                      value={exportName}
                      onChange={e => setExportName(e.target.value)}
                      className="bg-[#12162e]/85 border border-[#262e57] rounded-lg px-3 py-1.5 text-xs text-white font-bold w-60"
                    />
                  </div>

                  <button
                    onClick={() => handleRealExportSet('source')}
                    className="px-5 py-2.5 bg-[#0ea5e9] hover:bg-[#0284c7] text-white font-black text-xs rounded-xl shadow-lg shadow-cyan-500/20 flex items-center justify-center gap-2 transition-colors"
                    title="Директен запис на реална .SET папка на диск/USB"
                  >
                    <Folder className="w-4 h-4" /> Real Export .SET ({sourceSizeMb.toFixed(1)} MB)
                  </button>
                  <button
                    onClick={() => handleExportZip('source')}
                    className="flex-1 min-w-[220px] py-2.5 bg-[#6d4aff] hover:bg-[#5b37ee] text-white font-black text-xs rounded-xl shadow-lg flex items-center justify-center gap-2 transition-colors"
                  >
                    <Download className="w-4 h-4" /> {t.saveNewSet} ({sourceSizeMb.toFixed(1)} MB)
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {/* ==================== VIEW: COMPARE (СПОРЕДБА НА СЕТОВИ) ==================== */}
        {activeView === 'compare' && (
          <div className="flex-1 p-6 flex flex-col gap-4 overflow-y-auto">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-base font-bold text-white flex items-center gap-2"><Database className="w-5 h-5 text-[#8b7cff]" /> Споредба на сетови (Лево vs Десно)</h2>
              {sourceSet && (
                <button
                  onClick={() => {
                    const targetNames = new Set(targetAllTransferredStyles.map(tItem => tItem.style.name.toLowerCase()));
                    const missing = sourceSet.styles.filter(s => !targetNames.has(s.name.toLowerCase()));
                    transferStylesIntoTarget(missing, selectedTargetBank);
                    setActiveView('transfer');
                  }}
                  className="px-4 py-2 bg-[#6d4aff] hover:bg-[#5b37ee] text-white font-bold text-xs rounded-xl"
                >
                  Пренеси ги само новите во десниот сет
                </button>
              )}
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="bg-[#12162e]/85 border border-[#262e57] rounded-2xl p-5 flex flex-col gap-3">
                <h3 className="text-xs font-mono font-bold text-[#8b7cff]">ИЗВОРЕН СЕТ (ЛЕВО): {sourceSet?.setName || 'Нема'}</h3>
                <p className="text-xs text-slate-400">Ритми: {sourceSet?.styles.length || 0} · Звуци: {sourceSet?.sounds.length || 0} · {sourceSizeMb.toFixed(1)} MB</p>
                <div className="max-h-72 overflow-y-auto flex flex-col gap-1 text-xs">
                  {(sourceSet?.styles || []).slice(0, 60).map(st => {
                    const existsInTarget = targetAllTransferredStyles.some(x => x.style.name.toLowerCase() === st.name.toLowerCase());
                    return (
                      <div key={st.id} className="px-2.5 py-1.5 bg-[#0c0f22] rounded flex justify-between items-center">
                        <span className="truncate text-white">{st.name}</span>
                        <span className={`text-[10px] font-mono ${existsInTarget ? 'text-[#22d3ee]' : 'text-[#8b7cff]'}`}>
                          {existsInTarget ? 'Има и десно' : 'Само лево'}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
              <div className="bg-[#12162e]/85 border border-[#262e57] rounded-2xl p-5 flex flex-col gap-3">
                <h3 className="text-xs font-mono font-bold text-[#22d3ee]">ЦЕЛЕН СЕТ (ДЕСНО): {targetSet?.setName || 'Нов сет'}</h3>
                <p className="text-xs text-slate-400">Ритми: {targetAllTransferredStyles.length} · Модел: {targetModel} · {targetRamUsedMb.toFixed(1)} MB</p>
                <div className="max-h-72 overflow-y-auto flex flex-col gap-1 text-xs">
                  {targetAllTransferredStyles.slice(0, 60).map(({ bank, slotIdx, style }) => (
                    <div key={`${bank}_${slotIdx}`} className="px-2.5 py-1.5 bg-[#0c0f22] rounded flex justify-between items-center">
                      <span className="truncate text-white">{style.name}</span>
                      <span className="text-[10px] font-mono text-slate-400">{bank} #{slotIdx + 1}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}



        {/* ==================== PRO TOOLS SUITE (GA STUDIO v3 MODULES) ==================== */}
        {activeView === 'normalizer' && (
          <GaNivelatorView
            sourceSet={sourceSet}
            onUpdateStyleMeta={handleUpdateStyleMeta}
            onExportZip={() => handleExportZip('source')}
            notify={notify}
          />
        )}
        {activeView === 'dktuner' && (
          <GaDkTunerView
            sourceSet={sourceSet}
            targetModel={targetModel}
            notify={notify}
          />
        )}
        {activeView === 'samples' && (
          <GaSampleManagerView
            sourceSet={sourceSet}
            targetSet={targetSet}
            targetModel={targetModel}
            notify={notify}
          />
        )}
        {activeView === 'event_editor' && (
          <GaEventEditorView
            sourceSet={sourceSet}
            onUpdateStyleMeta={handleUpdateStyleMeta}
            notify={notify}
          />
        )}
        {activeView === 'drumlab' && (
          <GaDrumLabView
            sourceSet={sourceSet}
            targetModel={targetModel}
            onApplyKitToTarget={handleApplyKitToTarget}
            notify={notify}
          />
        )}
      </div>

      {/* STYLE DETAIL & RAW HEX DUMP MODAL */}
      {inspectStyle && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-[#12162e]/85 border border-[#6d4aff]/40 rounded-2xl max-w-3xl w-full p-6 shadow-2xl flex flex-col gap-4 relative">
            <button onClick={() => setInspectStyle(null)} className="absolute top-4 right-4 p-2 rounded-lg bg-[#0c0f22] text-slate-300 hover:text-white">
              <X className="w-4 h-4" />
            </button>
            <div className="flex items-center justify-between gap-3 border-b border-[#262e57] pb-3 pr-10">
              <div className="flex items-center gap-3 min-w-0">
                <Disc className="w-6 h-6 text-[#8b7cff] shrink-0" />
                <div className="min-w-0">
                  <h2 className="text-base font-bold text-white truncate">{inspectStyle.name}</h2>
                  <p className="text-xs text-slate-400 font-mono truncate">{inspectStyle.fullPath} · {inspectStyle.fileSize} bytes</p>
                </div>
              </div>
              <button
                onClick={() => handleAuditionStyle(inspectStyle, sourceSet?.styles.some(s => s.id === inspectStyle.id) ? 'SET 1' : 'SET 2')}
                className={`px-3.5 py-1.5 rounded-xl font-bold text-xs flex items-center gap-1.5 shrink-0 ${
                  auditionPlaying && auditionStyleRef?.id === inspectStyle.id
                    ? 'bg-rose-600 hover:bg-rose-500 text-white'
                    : 'bg-[#0ea5e9] hover:bg-[#0284c7] text-white'
                }`}
              >
                {auditionPlaying && auditionStyleRef?.id === inspectStyle.id ? <><Square className="w-3.5 h-3.5" /> Стоп</> : <><Play className="w-3.5 h-3.5" /> Слушни комплет</>}
              </button>
            </div>

            {inspectStyle.parseError && (
              <div className="p-3 bg-rose-950/60 border border-rose-500/40 rounded-xl text-xs text-rose-300 font-mono">
                {inspectStyle.parseError}
              </div>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 font-mono text-xs">
              <div className="bg-[#0c0f22] p-3 rounded-xl border border-[#262e57]">
                <span className="text-slate-500 block text-[10px]">TEMPO</span>
                <span className="text-[#8b7cff] font-bold">{inspectStyle.tempo ? `${inspectStyle.tempo} BPM` : 'N/A'}</span>
              </div>
              <div className="bg-[#0c0f22] p-3 rounded-xl border border-[#262e57]">
                <span className="text-slate-500 block text-[10px]">TIME SIGNATURE</span>
                <span className="text-[#22d3ee] font-bold">{inspectStyle.timeSignature || 'N/A'}</span>
              </div>
              <div className="bg-[#0c0f22] p-3 rounded-xl border border-[#262e57]">
                <span className="text-slate-500 block text-[10px]">BANK / VARIATIONS</span>
                <span className="text-white font-bold">{inspectStyle.bankName} ({inspectStyle.variationsCount} Var)</span>
              </div>
              <div className="bg-[#0c0f22] p-3 rounded-xl border border-[#262e57]">
                <span className="text-slate-500 block text-[10px]">ELEMENTS</span>
                <span className="text-slate-300 font-bold text-[10px]">{inspectStyle.elements.join(', ') || 'N/A'}</span>
              </div>
            </div>

            {inspectStyle.tracks.length > 0 && (
              <div>
                <h3 className="text-xs font-mono font-bold text-slate-400 uppercase mb-2">Style Tracks (Drums, Perc, Bass, Acc1-5)</h3>
                <div className="grid grid-cols-4 gap-2">
                  {inspectStyle.tracks.map((tr, i) => (
                    <div key={i} className="bg-[#0c0f22] p-2 rounded-lg border border-[#262e57] text-xs font-mono">
                      <span className="text-[#8b7cff] font-bold block">{tr.name}</span>
                      <span className="text-[10px] text-slate-400">
                        {tr.soundNum !== null ? `Prog #${tr.soundNum}` : 'No Prog Change'}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {inspectStyle.bundledSummary && (
              <div className="bg-[#0c0f22] p-3 rounded-xl border border-cyan-400/40 flex flex-col gap-1.5 text-xs">
                <span className="text-[10px] font-mono font-bold text-[#22d3ee] uppercase">Поврзани фајлови и подесувања префрлени со стилот</span>
                <div className="text-[11px] text-slate-200 font-mono">{inspectStyle.bundledSummary.settingsText}</div>
                {inspectStyle.bundledSummary.kbsNames.length > 0 && (
                  <div className="text-[11px] text-slate-300"><strong>Keyboard Sets:</strong> {inspectStyle.bundledSummary.kbsNames.join(', ')}</div>
                )}
                {inspectStyle.bundledSummary.pcgNames.length > 0 && (
                  <div className="text-[11px] text-slate-300"><strong>PCG Звуци:</strong> {inspectStyle.bundledSummary.pcgNames.join(', ')}</div>
                )}
                {inspectStyle.bundledSummary.sampleNames.length > 0 && (
                  <div className="text-[11px] text-slate-300"><strong>Семплови:</strong> {inspectStyle.bundledSummary.sampleNames.slice(0, 8).join(', ')}{inspectStyle.bundledSummary.sampleNames.length > 8 ? ` (+${inspectStyle.bundledSummary.sampleNames.length - 8})` : ''}</div>
                )}
              </div>
            )}

            <div>
              <h3 className="text-xs font-mono font-bold text-slate-400 uppercase mb-1.5">Raw Hex Dump (First 256 Bytes)</h3>
              <pre className="bg-[#0c0f22] text-cyan-300 p-3 rounded-xl border border-[#262e57] font-mono text-[10px] overflow-x-auto max-h-44 leading-relaxed">
                {inspectStyle.hexDump}
              </pre>
            </div>
          </div>
        </div>
      )}

      {/* COMPATIBILITY MODAL */}
      {showCompatModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-[#12162e]/85 border border-[#262e57] rounded-2xl max-w-2xl w-full p-6 shadow-2xl flex flex-col gap-4 relative">
            <button onClick={() => setShowCompatModal(false)} className="absolute top-4 right-4 text-slate-400 hover:text-white"><X className="w-4 h-4" /></button>
            <h2 className="text-base font-bold text-white">{t.compatibility} (Korg Pa300 – Pa5X)</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-80 overflow-y-auto text-xs font-mono">
              {KORG_MODELS.map(m => (
                <div key={m.id} className="p-3 bg-[#0c0f22] border border-[#262e57] rounded-xl flex justify-between items-center">
                  <div>
                    <span className="font-bold text-white block">Korg {m.name}</span>
                    <span className="text-[10px] text-slate-400">{m.fileFormat} · {m.maxSamples} samples</span>
                  </div>
                  <span className="text-[#8b7cff] font-bold">{m.ramLabel}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* GUIDE MODAL */}
      {showGuideModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-[#12162e]/85 border border-[#262e57] rounded-2xl max-w-lg w-full p-6 shadow-2xl flex flex-col gap-3 relative text-xs text-slate-300">
            <button onClick={() => setShowGuideModal(false)} className="absolute top-4 right-4 text-slate-400 hover:text-white"><X className="w-4 h-4" /></button>
            <h2 className="text-base font-bold text-white">Упатство за COCESKI PA SET CONVERTER</h2>
            <p>1. Кликнете <strong>{t.loadFolder}</strong> или <strong>{t.loadZip}</strong> (или повлечете папка/ZIP директно) за да го вчитате првиот сет на левата страна.</p>
            <p>2. Отворете ја банката <strong>User 1</strong>, <strong>Сите ритми</strong> или било која банка лево за да ги видите сите ритми од тој сет.</p>
            <p>3. На десната страна изберете целен модел (Pa300–Pa5X), или вчитајте втор сет горе десно.</p>
            <p>4. Влечете ритми (Drag & Drop) од лево во десно или користете ги копчињата <strong>&gt;</strong> / <strong>&gt;&gt;</strong>.</p>
            <p>5. Кликнете <strong>{t.exportBtn}</strong> за да го преземете новиот конвертиран сет во .ZIP формат.</p>
          </div>
        </div>
      )}

      {/* LICENSE CODE & 10-MINUTE DEMO MODAL */}
      {(showLicenseModal || isDemoExpired) && (
        <div className="fixed inset-0 bg-black/85 backdrop-blur-md z-50 flex items-center justify-center p-4">
          <div className="bg-[#12162e]/85 border border-[#6d4aff]/50 rounded-2xl max-w-md w-full p-6 shadow-2xl flex flex-col gap-4 relative text-xs text-slate-300">
            {!isDemoExpired && (
              <button
                onClick={() => {
                  pendingExportRef.current = null;
                  setShowLicenseModal(false);
                }}
                className="absolute top-4 right-4 p-1.5 rounded-lg bg-[#0c0f22] text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            )}

            <div className="flex items-center gap-3 pr-8">
              <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border ${
                activatedLicense
                  ? 'bg-cyan-400/15 border-cyan-400/40 text-[#22d3ee]'
                  : isDemoExpired
                  ? 'bg-rose-500/15 border-rose-500/40 text-rose-400'
                  : 'bg-[#6d4aff]/15 border-[#6d4aff]/40 text-[#8b7cff]'
              }`}>
                {activatedLicense ? (
                  <CheckCircle className="w-5 h-5" />
                ) : isDemoExpired ? (
                  <Lock className="w-5 h-5" />
                ) : (
                  <KeyRound className="w-5 h-5" />
                )}
              </div>
              <div>
                <h2 className="text-base font-black text-white">
                  {activatedLicense
                    ? 'COCESKI GA STUDIO — PRO Лиценца'
                    : isDemoExpired
                    ? 'DEMO времето истече'
                    : 'Активација со License Code'}
                </h2>
                <p className="text-[11px] text-slate-400">
                  {activatedLicense
                    ? 'Целосната верзија е активирана и подготвена за офлајн работа.'
                    : '100% офлајн активација за зачувување на сетови и неограничена работа'}
                </p>
              </div>
            </div>

            {activatedLicense ? (
              <div className="bg-[#0c0f22] border border-cyan-400/40 rounded-xl p-4 flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] text-slate-400 uppercase font-bold tracking-wider">Активен License Code</span>
                  <span className="px-2 py-0.5 rounded bg-cyan-400/20 text-cyan-300 font-bold text-[10px]">АКТИВНА</span>
                </div>
                <div className="font-mono text-sm font-black text-[#8b7cff] tracking-wider select-all">
                  {activatedLicense}
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed pt-1">
                  Сите функции, аудио преслушување, едитирање и извоз (.ZIP и Real Export .SET) се трајно отклучени на овој уред.
                </p>
              </div>
            ) : (
              <>
                <div className={`rounded-xl p-3.5 border leading-relaxed ${
                  isDemoExpired
                    ? 'bg-rose-950/35 border-rose-500/40 text-rose-200'
                    : 'bg-[#0c0f22] border-[#262e57] text-slate-300'
                }`}>
                  {isDemoExpired ? (
                    <p>
                      10-минутното целосно функционално <strong>DEMO</strong> време истече. Внесете валиден <strong>License Code</strong> за да продолжите со работа и да ги зачувате вашите сетови.
                    </p>
                  ) : licensePromptReason === 'save' ? (
                    <p>
                      Во <strong>DEMO</strong> верзијата сите алатки работат целосно 10 минути, но за <strong>зачувување / извоз на сет (.ZIP или Real Export .SET)</strong> потребно е да внесете <strong>License Code</strong>.
                    </p>
                  ) : (
                    <p>
                      Користите <strong>DEMO верзија</strong> со целосно отклучени алатки (10 минути). За зачувување на сет и трајно отклучување, внесете го вашиот <strong>License Code</strong>.
                    </p>
                  )}
                </div>

                {!isDemoExpired && (
                  <div className="flex items-center justify-between bg-[#0c0f22] border border-[#6d4aff]/30 rounded-lg px-3.5 py-2">
                    <span className="text-[11px] text-slate-400">Преостанато DEMO време:</span>
                    <span className="font-mono text-sm font-black text-[#8b7cff] tabular-nums">
                      {formatRemainingTime(demoRemainingMs)}
                    </span>
                  </div>
                )}

                <div className="flex flex-col gap-2">
                  <label className="text-[11px] font-bold text-slate-300 uppercase tracking-wider">
                    Внесете License Code
                  </label>
                  <input
                    type="text"
                    value={licenseInput}
                    onChange={(e) => {
                      setLicenseInput(e.target.value.toUpperCase());
                      if (licenseError) setLicenseError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleActivateLicense();
                      }
                    }}
                    placeholder="COCESKI-PA-XXXX-XXXX"
                    autoFocus
                    spellCheck={false}
                    className="w-full px-3.5 py-2.5 rounded-lg bg-[#090b17] border border-[#262e57] focus:border-[#6d4aff] focus:outline-none text-white font-mono text-sm tracking-wider placeholder:text-slate-600"
                  />
                  {licenseError && (
                    <div className="flex items-center gap-1.5 text-[11px] text-rose-400 font-medium">
                      <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                      <span>{licenseError}</span>
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-end gap-2 pt-1">
                  {!isDemoExpired && (
                    <button
                      onClick={() => {
                        pendingExportRef.current = null;
                        setShowLicenseModal(false);
                      }}
                      className="px-3.5 py-2 rounded-lg bg-[#0c0f22] hover:bg-[#1a2042] border border-[#262e57] text-slate-300 font-semibold"
                    >
                      Продолжи со DEMO
                    </button>
                  )}
                  <button
                    onClick={handleActivateLicense}
                    className="px-4 py-2 rounded-lg bg-[#6d4aff] hover:bg-[#5b37ee] text-white font-black shadow flex items-center gap-1.5"
                  >
                    <KeyRound className="w-3.5 h-3.5" /> Активирај лиценца
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* OFFLINE PC .EXE & DESKTOP PACKAGING MODAL */}
      {showOfflineExeModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-[#12162e]/85 border border-[#22d3ee]/50 rounded-2xl max-w-lg w-full p-6 shadow-2xl flex flex-col gap-4 relative text-xs text-slate-300 max-h-[90vh] overflow-y-auto">
            <button onClick={() => setShowOfflineExeModal(false)} className="absolute top-4 right-4 p-2 rounded-lg bg-[#0c0f22] text-slate-300 hover:text-white">
              <X className="w-4 h-4" />
            </button>
            <div className="flex items-center gap-3 border-b border-[#262e57] pb-3 pr-10">
              <div className="w-10 h-10 rounded-xl bg-cyan-400/20 border border-cyan-400/40 flex items-center justify-center text-[#22d3ee] shrink-0">
                <Cpu className="w-5 h-5" />
              </div>
              <div>
                <h2 className="text-base font-black text-white">Офлајн Windows .EXE & Desktop Апликација</h2>
                <p className="text-[11px] text-slate-400">Како да ја користите апликацијата офлајн на вашиот PC со директен избор на хардверски аудио драјвери.</p>
              </div>
            </div>

            <div className="space-y-3 leading-relaxed text-slate-200">
              <div className="bg-[#0c0f22] border border-[#262e57] rounded-xl p-3.5 space-y-2">
                <strong className="text-[#22d3ee] block text-sm">1. Аудио плеер за стилови и семплови</strong>
                <p className="text-slate-300 text-[11px]">
                  Кликнете ▶ на било кој ритам или семпл за директно слушање преку системскиот аудио излез без потреба од дополнителни драјвери.
                </p>
              </div>

              <div className="bg-[#0c0f22] border border-[#262e57] rounded-xl p-3.5 space-y-2">
                <strong className="text-[#8b7cff] block text-sm">2. Инсталација како PWA (Офлајн во Chrome / Edge)</strong>
                <p className="text-slate-300 text-[11px]">
                  Кликнете на копчето за инсталација во адресната лента на прелистувачот (или во менито на Chrome ➔ <em>Install GA Studio v3</em>) за да ја инсталирате апликацијата како самостојна десктоп апликација која работи целосно офлајн без потреба од интернет.
                </p>
              </div>

              <div className="bg-[#0c0f22] border border-[#262e57] rounded-xl p-3.5 space-y-2">
                <strong className="text-[#8b7cff] block text-sm">3. Креирање на самостоен Windows .EXE фајл</strong>
                <p className="text-slate-300 text-[11px]">
                  Ако ја преземете апликацијата во вашата локална развојна средина, во терминалот извршете ја следнава команда за автоматско генерирање на Windows инсталер и .EXE портбл апликација во папките <code className="text-[#8b7cff]">release/</code>:
                </p>
                <div className="bg-[#080a16] border border-[#262e57] rounded-lg p-2 font-mono text-[11px] text-cyan-300 select-all">
                  npm run electron:build
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#262e57]">
              <div className="flex items-center gap-2">
                <button
                  onClick={handleDownloadSingleHtml}
                  className="px-3.5 py-2 bg-[#6d4aff] hover:bg-[#5b37ee] text-white font-bold rounded-xl flex items-center gap-1.5 shadow text-xs"
                  title="Преземете еден цел самостоен HTML фајл што работи директно со двоен клик без сервер"
                >
                  <Download className="w-3.5 h-3.5" /> Преземи 1 HTML (Double-Click)
                </button>
                <button
                  onClick={handleDownloadPcAppZip}
                  className="px-3.5 py-2 bg-[#0ea5e9] hover:bg-[#0284c7] text-white font-bold rounded-xl flex items-center gap-1.5 shadow text-xs"
                >
                  <Download className="w-3.5 h-3.5" /> PC пакет (.ZIP)
                </button>
              </div>
              <button
                onClick={() => setShowOfflineExeModal(false)}
                className="px-4 py-2 bg-[#0c0f22] border border-[#262e57] rounded-xl text-slate-300 hover:text-white text-xs"
              >
                Затвори
              </button>
            </div>
          </div>
        </div>
      )}

      {/* BATCH RENAME MODAL */}
      {showBatchRenameModal && sourceSet && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-[#12162e]/85 border border-[#6d4aff]/40 rounded-2xl max-w-md w-full p-6 shadow-2xl flex flex-col gap-4 relative text-xs">
            <button onClick={() => setShowBatchRenameModal(false)} className="absolute top-4 right-4 text-slate-400 hover:text-white"><X className="w-4 h-4" /></button>
            <h2 className="text-base font-bold text-white">Преименувај повеќе ритми</h2>
            <div className="flex flex-col gap-3">
              <div>
                <label className="text-[10px] font-mono text-slate-400 uppercase block mb-1">Најди текст (Find)</label>
                <input type="text" value={batchFind} onChange={e => setBatchFind(e.target.value)} placeholder="пр. KORG" className="w-full bg-[#0c0f22] border border-[#262e57] rounded-lg px-3 py-2 text-white" />
              </div>
              <div>
                <label className="text-[10px] font-mono text-slate-400 uppercase block mb-1">Замени со (Replace)</label>
                <input type="text" value={batchReplace} onChange={e => setBatchReplace(e.target.value)} placeholder="пр. PA4X" className="w-full bg-[#0c0f22] border border-[#262e57] rounded-lg px-3 py-2 text-white" />
              </div>
              <div>
                <label className="text-[10px] font-mono text-slate-400 uppercase block mb-1">Додај префикс на почеток</label>
                <input type="text" value={batchPrefix} onChange={e => setBatchPrefix(e.target.value)} placeholder="пр. MK_" className="w-full bg-[#0c0f22] border border-[#262e57] rounded-lg px-3 py-2 text-white" />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={() => setShowBatchRenameModal(false)} className="px-4 py-2 bg-[#0c0f22] border border-[#262e57] rounded-xl text-slate-300">Откажи</button>
              <button
                onClick={() => {
                  pushUndoSnapshot();
                  const targetSetIds = organizerSelectedIds.size > 0
                    ? organizerSelectedIds
                    : new Set(filteredSourceStyles.map(s => s.id));
                  let changed = 0;
                  setSourceSet(prev => {
                    if (!prev) return null;
                    return {
                      ...prev,
                      styles: prev.styles.map(s => {
                        if (!targetSetIds.has(s.id)) return s;
                        let nextName = s.name;
                        if (batchFind) nextName = nextName.split(batchFind).join(batchReplace);
                        if (batchPrefix) nextName = `${batchPrefix}${nextName}`;
                        if (nextName !== s.name) changed++;
                        return { ...s, name: nextName };
                      }),
                    };
                  });
                  setRenamedCount(c => c + changed);
                  setEditsCount(c => c + changed);
                  setShowBatchRenameModal(false);
                  notify('success', `Преименувани ${changed} ритми.`);
                }}
                className="px-4 py-2 bg-[#6d4aff] text-white font-bold rounded-xl"
              >
                Примени преименување
              </button>
            </div>
          </div>
        </div>
      )}

      {/* NEW BANK MODAL */}
      {showNewBankModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-[#12162e]/85 border border-[#6d4aff]/40 rounded-2xl max-w-sm w-full p-6 shadow-2xl flex flex-col gap-4 relative text-xs">
            <button onClick={() => setShowNewBankModal(false)} className="absolute top-4 right-4 text-slate-400 hover:text-white"><X className="w-4 h-4" /></button>
            <h2 className="text-base font-bold text-white">Креирај нова банка</h2>
            <div>
              <label className="text-[10px] font-mono text-slate-400 uppercase block mb-1">Име на новата банка</label>
              <input
                type="text"
                autoFocus
                value={newBankDraft}
                onChange={e => setNewBankDraft(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && newBankDraft.trim()) {
                    const name = newBankDraft.trim();
                    pushUndoSnapshot();
                    setCustomBanks(prev => (prev.includes(name) ? prev : [...prev, name]));
                    setShowNewBankModal(false);
                    notify('success', `Креирана нова банка "${name}".`);
                  }
                }}
                placeholder="пр. USER04, SVADBA, Favorite 11"
                className="w-full bg-[#0c0f22] border border-[#262e57] rounded-lg px-3 py-2 text-white font-bold"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={() => setShowNewBankModal(false)} className="px-4 py-2 bg-[#0c0f22] border border-[#262e57] rounded-xl text-slate-300">Откажи</button>
              <button
                onClick={() => {
                  const name = newBankDraft.trim();
                  if (!name) return;
                  pushUndoSnapshot();
                  setCustomBanks(prev => (prev.includes(name) ? prev : [...prev, name]));
                  setShowNewBankModal(false);
                  notify('success', `Креирана нова банка "${name}".`);
                }}
                className="px-4 py-2 bg-[#6d4aff] text-white font-bold rounded-xl"
              >
                Креирај банка
              </button>
            </div>
          </div>
        </div>
      )}
      {/* EXPORT / DOWNLOAD TARGET KORG PA MODEL SELECTOR MODAL */}
      {showExportModelModal && (() => {
        const chosenSpec = getKorgModelSpec(exportModelChoice);
        const chosenProfile = chosenSpec.exportProfile;
        const previewPkg = collectExportPackage(pendingExportScope, exportModelChoice, {
          adaptBanks: exportAdaptBanks,
          includePcm: exportIncludePcm,
          includeModelFolders: exportIncludeModelFolders,
        });
        const previewMb = (previewPkg.verifiedPayloadBytes / (1024 * 1024)).toFixed(1);
        const ramExceeds = chosenSpec.ramMb > 0 && previewPkg.verifiedPayloadBytes / (1024 * 1024) > chosenSpec.ramMb;

        return (
          <div className="fixed inset-0 bg-black/85 backdrop-blur-md z-50 flex items-center justify-center p-4">
            <div className="bg-[#12162e]/85 border border-[#6d4aff]/50 rounded-2xl max-w-3xl w-full p-6 shadow-2xl flex flex-col gap-4 relative text-xs text-slate-300 max-h-[92vh] overflow-y-auto">
              <button
                onClick={() => setShowExportModelModal(false)}
                className="absolute top-4 right-4 p-1.5 rounded-lg bg-[#0c0f22] text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>

              <div className="flex items-center gap-3 border-b border-[#262e57] pb-3 pr-10">
                <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-[#6d4aff]/25 to-[#22d3ee]/25 border border-[#6d4aff]/40 flex items-center justify-center text-[#8b7cff] shrink-0">
                  {pendingExportMode === 'real' ? <Folder className="w-5 h-5" /> : <Download className="w-5 h-5" />}
                </div>
                <div className="min-w-0">
                  <h2 className="text-base font-black text-white">
                    Изберете модел на Korg Pa за {pendingExportMode === 'real' ? 'Real Export (.SET)' : 'Download (.ZIP)'}
                  </h2>
                  <p className="text-[11px] text-slate-400">
                    Секој Korg Pa модел има различен број на папки, User/Favorite банки, KEYBOARDSET / PERFORM и RAM лимит.
                  </p>
                </div>
              </div>

              {/* NAME & SOURCE SCOPE ROW */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-[#0c0f22] border border-[#262e57] rounded-xl p-3">
                <div className="flex flex-col gap-1">
                  <span className="text-[10px] font-mono text-slate-400 uppercase">Име на извезениот сет</span>
                  <input
                    type="text"
                    value={exportName}
                    onChange={e => setExportName(e.target.value)}
                    className="bg-[#12162e]/85 border border-[#262e57] focus:border-[#6d4aff] focus:outline-none rounded-lg px-3 py-1.5 text-xs text-white font-bold"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <span className="text-[10px] font-mono text-slate-400 uppercase">Извор на податоци</span>
                  <div className="bg-[#12162e]/85 border border-[#262e57] rounded-lg px-3 py-1.5 text-xs font-mono text-white flex items-center justify-between">
                    <span>{previewPkg.useTarget ? 'SET 2 (Десен целен сет)' : 'SET 1 (Лев изворен сет)'}</span>
                    <span className="text-[#22d3ee] font-bold tabular-nums">{previewMb} MB</span>
                  </div>
                </div>
              </div>

              {/* ALL 11 KORG PA MODELS GRID */}
              <div className="flex flex-col gap-2">
                <span className="text-[10px] font-mono text-slate-400 uppercase tracking-wider">
                  Изберете целен модел на Korg Pa (кликнете модел):
                </span>
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2">
                  {KORG_MODELS.map(m => {
                    const isSelected = exportModelChoice === m.id;
                    const prof = m.exportProfile;
                    return (
                      <button
                        type="button"
                        key={m.id}
                        onClick={() => {
                          setExportModelChoice(m.id);
                          setExportIncludePcm(prof.supportsUserPcm);
                        }}
                        className={`p-2.5 rounded-xl border text-left flex flex-col gap-1 transition-all ${
                          isSelected
                            ? 'bg-gradient-to-br from-[#6d4aff]/20 to-[#22d3ee]/20 border-[#6d4aff] ring-1 ring-[#6d4aff] shadow-md'
                            : 'bg-[#0c0f22] border-[#262e57] hover:border-slate-500'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="font-black text-white text-xs">Korg {m.name}</span>
                          <span className={`text-[9px] font-mono px-1.5 py-0.5 rounded font-bold ${
                            isSelected ? 'bg-[#0ea5e9] text-white' : 'bg-[#12162e]/85 text-slate-300'
                          }`}>
                            {prof.folders.length} папки
                          </span>
                        </div>
                        <span className="text-[10px] font-mono text-[#8b7cff] font-semibold">{m.ramLabel}</span>
                        <span className="text-[9px] font-mono text-slate-400 truncate">
                          {prof.styleUserBanks}U+{prof.styleFavoriteBanks}F · {prof.perfFolder}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* CHOSEN MODEL FOLDER & SETTINGS SUMMARY */}
              <div className="bg-[#0c0f22] border border-[#22d3ee]/40 rounded-xl p-4 flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-black text-white">
                    Структура и подесувања за <span className="text-[#8b7cff]">Korg {chosenSpec.name}</span>
                  </span>
                  <span className="text-[10px] font-mono text-cyan-300">{chosenProfile.settingsNotes}</span>
                </div>

                {/* FOLDER LIST CHIPS */}
                <div className="flex flex-wrap gap-1.5">
                  {chosenProfile.folders.map(f => {
                    const skippedPcm = !exportIncludePcm && (f === 'PCM' || f === 'MULTISMP');
                    return (
                      <span
                        key={f}
                        className={`px-2 py-0.5 rounded font-mono text-[10px] border ${
                          skippedPcm
                            ? 'bg-[#12162e]/50 border-[#262e57] text-slate-600 line-through'
                            : 'bg-[#12162e]/85 border-[#6d4aff]/40 text-slate-200'
                        }`}
                      >
                        {f}/
                      </span>
                    );
                  })}
                </div>

                {/* PER-MODEL EXPORT OPTIONS */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1">
                  <label className="flex items-center gap-2 bg-[#12162e]/85 border border-[#262e57] rounded-lg px-2.5 py-2 cursor-pointer text-[11px] text-slate-200">
                    <input
                      type="checkbox"
                      checked={exportAdaptBanks}
                      onChange={e => setExportAdaptBanks(e.target.checked)}
                      className="accent-[#6d4aff]"
                    />
                    <span>Адаптирај банки и патеки ({chosenProfile.perfFolder})</span>
                  </label>
                  <label className="flex items-center gap-2 bg-[#12162e]/85 border border-[#262e57] rounded-lg px-2.5 py-2 cursor-pointer text-[11px] text-slate-200">
                    <input
                      type="checkbox"
                      checked={exportIncludeModelFolders}
                      onChange={e => setExportIncludeModelFolders(e.target.checked)}
                      className="accent-[#22d3ee]"
                    />
                    <span>Креирај сите {chosenProfile.folders.length} папки + банки</span>
                  </label>
                  <label className="flex items-center gap-2 bg-[#12162e]/85 border border-[#262e57] rounded-lg px-2.5 py-2 cursor-pointer text-[11px] text-slate-200">
                    <input
                      type="checkbox"
                      checked={exportIncludePcm}
                      onChange={e => setExportIncludePcm(e.target.checked)}
                      className="accent-[#22d3ee]"
                    />
                    <span>Вклучи PCM / Семплови {!chosenProfile.supportsUserPcm ? '(Pa300 нема RAM)' : ''}</span>
                  </label>
                </div>

                {/* LIVE PREVIEW STATS + RAM WARNING */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#262e57] text-[11px] font-mono">
                  <span className="text-slate-300">
                    Ритми: <strong className="text-white">{previewPkg.counts.styles}</strong> · KBS/Perf: <strong className="text-white">{previewPkg.counts.kbs}</strong> · PCG: <strong className="text-white">{previewPkg.counts.pcg}</strong> · Семплови: <strong className="text-white">{previewPkg.counts.samples}</strong> · PAD: <strong className="text-white">{previewPkg.counts.pads}</strong>
                  </span>
                  <span className={ramExceeds ? 'text-rose-400 font-bold' : 'text-[#22d3ee] font-bold'}>
                    {ramExceeds
                      ? `Внимание: ${previewMb} MB > ${chosenSpec.ramMb} MB RAM на ${chosenSpec.name}`
                      : `${previewMb} MB · ${chosenSpec.ramMb > 0 ? `Лимит ${chosenSpec.ramMb} MB OK` : 'Без User PCM'}`}
                  </span>
                </div>
              </div>

              {/* CONFIRMATION ACTION BUTTONS */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <button
                  onClick={() => setShowExportModelModal(false)}
                  className="px-4 py-2.5 bg-[#0c0f22] hover:bg-[#1a2042] border border-[#262e57] rounded-xl text-slate-300 hover:text-white font-semibold"
                >
                  Откажи
                </button>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    onClick={() => void executeRealExportSet(exportModelChoice, pendingExportScope)}
                    className={`px-5 py-2.5 rounded-xl font-black text-xs flex items-center gap-2 transition-colors ${
                      pendingExportMode === 'real'
                        ? 'bg-[#0ea5e9] hover:bg-[#0284c7] text-white shadow-lg shadow-cyan-500/25'
                        : 'bg-[#0c0f22] hover:bg-[#22d3ee]/20 border border-[#22d3ee]/50 text-cyan-300'
                    }`}
                  >
                    <Folder className="w-4 h-4" /> Real Export .SET ({exportModelChoice})
                  </button>
                  <button
                    onClick={() => void executeExportZip(exportModelChoice, pendingExportScope)}
                    className={`px-6 py-2.5 rounded-xl font-black text-xs flex items-center gap-2 transition-colors ${
                      pendingExportMode === 'zip'
                        ? 'bg-gradient-to-r from-[#6d4aff] via-[#4f46e5] to-[#0ea5e9] hover:opacity-95 text-white shadow-lg shadow-[#6d4aff]/30'
                        : 'bg-[#0c0f22] hover:bg-[#6d4aff]/20 border border-[#6d4aff]/50 text-[#8b7cff]'
                    }`}
                  >
                    <Download className="w-4 h-4" /> Преземи .ZIP ({exportModelChoice} · {previewMb} MB)
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* LOADING PROGRESS BAR MODAL */}
      {loadingProgress && (
        <div className="fixed inset-0 bg-black/75 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-[#12162e]/85 border border-[#6d4aff]/60 rounded-2xl max-w-md w-full p-6 shadow-2xl flex flex-col gap-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-[#6d4aff]/20 border border-[#6d4aff]/40 flex items-center justify-center">
                  <RefreshCw className="w-4 h-4 text-[#8b7cff] animate-spin" />
                </div>
                <div>
                  <h3 className="text-sm font-black text-white">Вчитување на Korg Pa сет</h3>
                  <p className="text-[11px] font-mono text-[#8b7cff]">{loadingProgress.phase}</p>
                </div>
              </div>
              <span className="text-lg font-black font-mono text-white tabular-nums">{loadingProgress.percent}%</span>
            </div>

            <div className="w-full h-3.5 bg-[#0c0f22] rounded-full overflow-hidden border border-[#262e57] p-0.5">
              <div
                className="h-full rounded-full bg-gradient-to-r from-[#6d4aff] via-[#4f46e5] to-[#22d3ee] transition-all duration-150 ease-out"
                style={{ width: `${Math.max(4, loadingProgress.percent)}%` }}
              />
            </div>

            <div className="flex items-center justify-between text-[11px] font-mono text-slate-400">
              <span className="truncate max-w-[230px]">{loadingProgress.currentFile || 'Иницијализација...'}</span>
              <span className="tabular-nums text-slate-200 font-bold">
                {loadingProgress.processed} / {loadingProgress.total} фајлови
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
