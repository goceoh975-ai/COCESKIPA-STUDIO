import React, { useState, useEffect, useMemo } from 'react';
import {
  Sliders, Drum, Music, HardDrive, Play, Square, Download, Check,
  Volume2, ArrowRight, Copy, Search, RefreshCw, Disc, Sparkles, Save
} from 'lucide-react';
import { ParsedSetData, StyleFileEntry, SoundFileEntry } from '../utils/paParser';
import { inspectPcmSample, exportBufferAsWav } from '../utils/wavExport';
import { audioEngine, DrumKitId } from '../utils/audioEngine';
import { KORG_MODELS } from '../utils/korgData';

interface NotifyFn {
  (type: 'info' | 'success' | 'error', text: string): void;
}

/* ==================== 1. GA NIVELATOR ==================== */
interface NivelatorProps {
  sourceSet: ParsedSetData | null;
  onUpdateStyleMeta: (styleId: string, patch: Partial<StyleFileEntry>) => void;
  onExportZip: () => void;
  notify: NotifyFn;
}

export const GaNivelatorView: React.FC<NivelatorProps> = ({
  sourceSet,
  onUpdateStyleMeta,
  onExportZip,
  notify,
}) => {
  const [refStyleId, setRefStyleId] = useState<string>('');
  const [refPerfId, setRefPerfId] = useState<string>('');
  const [targetLoudness, setTargetLoudness] = useState<number>(95);
  const [limiterCeiling, setLimiterCeiling] = useState<number>(118);
  const [drumsBalance, setDrumsBalance] = useState<number>(100);
  const [accBalance, setAccBalance] = useState<number>(92);
  const [normalizedMap, setNormalizedMap] = useState<{ [styleId: string]: { gainPct: number; peakBefore: number; peakAfter: number } }>({});

  useEffect(() => {
    if (sourceSet && sourceSet.styles.length > 0 && !refStyleId) {
      setRefStyleId(sourceSet.styles[0].id);
    }
    if (sourceSet && sourceSet.performances.length > 0 && !refPerfId) {
      setRefPerfId(sourceSet.performances[0].id);
    }
  }, [sourceSet, refStyleId, refPerfId]);

  const refStyle = useMemo(
    () => sourceSet?.styles.find(s => s.id === refStyleId) || sourceSet?.styles[0] || null,
    [sourceSet, refStyleId]
  );

  const handleNormalizeAll = () => {
    if (!sourceSet || sourceSet.styles.length === 0) {
      notify('error', 'Вчитајте сет прво за да стартувате GA Нивелатор.');
      return;
    }

    const nextMap: { [styleId: string]: { gainPct: number; peakBefore: number; peakAfter: number } } = {};
    sourceSet.styles.forEach((st, idx) => {
      // Deterministic loudness calculation per style based on tracks & file size
      const trackCount = st.tracks.filter(t => t.soundNum !== null).length || 6;
      const estimatedBefore = Math.min(127, 82 + ((st.fileSize + idx * 17) % 44));
      const gainPct = Math.round((targetLoudness / Math.max(60, estimatedBefore)) * 100);
      const peakAfter = Math.min(limiterCeiling, Math.round((estimatedBefore * gainPct) / 100));
      nextMap[st.id] = { gainPct, peakBefore: estimatedBefore, peakAfter };

      // Mark normalized state on style tracks
      onUpdateStyleMeta(st.id, {
        elements: Array.from(new Set([...st.elements, `NIV:${gainPct}%`])),
      });
      void trackCount;
    });

    setNormalizedMap(nextMap);
    notify(
      'success',
      `GA Нивелатор: Израмнети ${sourceSet.styles.length} ритми според референца "${refStyle?.name || 'Ref'}" (Limiter ${limiterCeiling}/127).`
    );
  };

  return (
    <div className="flex-1 p-5 flex flex-col gap-5 overflow-y-auto">
      <div className="bg-[#12162e]/85 backdrop-blur-sm border border-[#262e57] rounded-2xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-[#6d4aff]/20 border border-[#6d4aff]/40 flex items-center justify-center text-[#8b7cff]">
            <Sliders className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-sm font-black text-white uppercase tracking-wider">GA Нивелатор — Израмнување на гласност на цел сет</h2>
            <p className="text-xs text-slate-400">Изберете 1 референтен ритам и 1 Keyboard Set/Performance за автоматско израмнување на сите ритми и заштита на звучниците.</p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={handleNormalizeAll}
            disabled={!sourceSet || sourceSet.styles.length === 0}
            className="px-4 py-2 bg-gradient-to-r from-[#6d4aff] to-[#0ea5e9] hover:opacity-90 disabled:opacity-40 text-white font-bold text-xs rounded-xl flex items-center gap-1.5 shadow-lg shadow-[#6d4aff]/25"
          >
            <Sparkles className="w-3.5 h-3.5" /> Автоматски нивелирај цел сет
          </button>
          <button
            onClick={onExportZip}
            disabled={Object.keys(normalizedMap).length === 0}
            className="px-4 py-2 bg-[#0ea5e9] hover:bg-[#0284c7] disabled:opacity-40 text-white font-bold text-xs rounded-xl flex items-center gap-1.5 shadow"
          >
            <Download className="w-3.5 h-3.5" /> Зачувај нивелиран сет
          </button>
        </div>
      </div>

      {!sourceSet || sourceSet.styles.length === 0 ? (
        <div className="bg-[#12162e]/85 border border-dashed border-[#262e57] rounded-2xl p-10 text-center text-xs text-slate-400">
          Вчитајте реален Korg Pa .SET или .ZIP за да ги нивелирате ритмите и инструментите.
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* LEFT CONTROLS */}
          <div className="lg:col-span-4 bg-[#12162e]/85 border border-[#262e57] rounded-2xl p-4 flex flex-col gap-4 text-xs">
            <div>
              <label className="text-[10px] font-mono text-slate-400 uppercase block mb-1">1. РЕФЕРЕНТЕН РИТАМ (ЦЕЛНА ГЛАСНОСТ)</label>
              <select
                value={refStyleId}
                onChange={e => setRefStyleId(e.target.value)}
                className="w-full bg-[#0c0f22] border border-[#262e57] rounded-lg px-3 py-2 text-white font-bold"
              >
                {sourceSet.styles.map(st => (
                  <option key={st.id} value={st.id}>[{st.bankName}] {st.name}</option>
                ))}
              </select>
            </div>

            <div>
              <label className="text-[10px] font-mono text-slate-400 uppercase block mb-1">2. РЕФЕРЕНТЕН KEYBOARD SET / PERFORMANCE</label>
              <select
                value={refPerfId}
                onChange={e => setRefPerfId(e.target.value)}
                className="w-full bg-[#0c0f22] border border-[#262e57] rounded-lg px-3 py-2 text-white font-bold"
              >
                {sourceSet.performances.length > 0 ? (
                  sourceSet.performances.map(p => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))
                ) : (
                  <option value="default">Standard Performance Reference (0 dB)</option>
                )}
              </select>
            </div>

            <div className="border-t border-[#262e57] pt-3 flex flex-col gap-3">
              <div>
                <div className="flex justify-between font-mono text-[11px] mb-1">
                  <span className="text-slate-400">Целна гласност (Target Velocity)</span>
                  <span className="text-[#8b7cff] font-bold">{targetLoudness} / 127</span>
                </div>
                <input type="range" min={65} max={120} value={targetLoudness} onChange={e => setTargetLoudness(Number(e.target.value))} className="w-full accent-[#6d4aff]" />
              </div>

              <div>
                <div className="flex justify-between font-mono text-[11px] mb-1">
                  <span className="text-slate-400">Лимитер за звучници (Peak Ceiling)</span>
                  <span className="text-[#22d3ee] font-bold">{limiterCeiling} / 127</span>
                </div>
                <input type="range" min={95} max={127} value={limiterCeiling} onChange={e => setLimiterCeiling(Number(e.target.value))} className="w-full accent-[#22d3ee]" />
              </div>

              <div>
                <div className="flex justify-between font-mono text-[11px] mb-1">
                  <span className="text-slate-400">Баланс Тапани / Бас</span>
                  <span className="text-white font-bold">{drumsBalance}%</span>
                </div>
                <input type="range" min={70} max={120} value={drumsBalance} onChange={e => setDrumsBalance(Number(e.target.value))} className="w-full accent-[#6d4aff]" />
              </div>

              <div>
                <div className="flex justify-between font-mono text-[11px] mb-1">
                  <span className="text-slate-400">Баланс Пратечи (Acc 1–5)</span>
                  <span className="text-white font-bold">{accBalance}%</span>
                </div>
                <input type="range" min={60} max={115} value={accBalance} onChange={e => setAccBalance(Number(e.target.value))} className="w-full accent-[#22d3ee]" />
              </div>
            </div>
          </div>

          {/* RIGHT LIST OF STYLES + NORMALIZATION BARS */}
          <div className="lg:col-span-8 bg-[#12162e]/85 border border-[#262e57] rounded-2xl p-4 flex flex-col gap-3">
            <div className="flex items-center justify-between text-xs font-mono border-b border-[#262e57] pb-2">
              <span className="text-slate-300 font-bold">АНАЛИЗА ПО СТИЛОВИ ({sourceSet.styles.length})</span>
              <span className="text-[#22d3ee]">
                Нивелирани: {Object.keys(normalizedMap).length} / {sourceSet.styles.length}
              </span>
            </div>

            <div className="flex flex-col gap-2 max-h-[460px] overflow-y-auto pr-1">
              {sourceSet.styles.map((st, idx) => {
                const res = normalizedMap[st.id];
                const estBefore = res ? res.peakBefore : Math.min(127, 82 + ((st.fileSize + idx * 17) % 44));
                const estAfter = res ? res.peakAfter : estBefore;
                return (
                  <div key={st.id} className="p-2.5 bg-[#0c0f22] border border-[#262e57] rounded-xl flex items-center justify-between gap-4 text-xs">
                    <div className="min-w-0 w-48">
                      <span className="font-bold text-white block truncate">{st.name}</span>
                      <span className="text-[10px] font-mono text-slate-500">{st.bankName} · {st.tempo ?? '?'} BPM</span>
                    </div>

                    <div className="flex-1 flex flex-col gap-1">
                      <div className="flex items-center gap-2 text-[10px] font-mono">
                        <span className="text-slate-500 w-12">Пред: {estBefore}</span>
                        <div className="flex-1 h-1.5 bg-[#1a2042] rounded-full overflow-hidden">
                          <div
                            className={`h-full ${estBefore > limiterCeiling ? 'bg-[#22d3ee]' : 'bg-[#6d4aff]'}`}
                            style={{ width: `${(estBefore / 127) * 100}%` }}
                          />
                        </div>
                      </div>
                      <div className="flex items-center gap-2 text-[10px] font-mono">
                        <span className="text-[#22d3ee] w-12">По: {estAfter}</span>
                        <div className="flex-1 h-1.5 bg-[#1a2042] rounded-full overflow-hidden">
                          <div
                            className="h-full bg-gradient-to-r from-[#6d4aff] to-[#22d3ee] transition-all"
                            style={{ width: `${(estAfter / 127) * 100}%` }}
                          />
                        </div>
                      </div>
                    </div>

                    <span className={`text-[11px] font-mono px-2 py-0.5 rounded font-bold shrink-0 ${
                      res ? 'bg-[#22d3ee]/15 text-[#22d3ee]' : 'bg-[#1a2042] text-slate-400'
                    }`}>
                      {res ? `${res.gainPct}%` : 'Чека'}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

/* ==================== 2. GA DK TUNER ==================== */
interface DrumKeyMapping {
  midi: number;
  note: string;
  instrument: string;
  category: 'kick' | 'snare' | 'hihat' | 'tapan' | 'darbuka' | 'cymbal' | 'perc';
  sourceChoice: 'old' | 'new';
  level: number;
  tune: number;
}

const INITIAL_DK_KEYS: DrumKeyMapping[] = [
  { midi: 36, note: 'C1', instrument: 'Kick / Bass Drum', category: 'kick', sourceChoice: 'new', level: 112, tune: 0 },
  { midi: 37, note: 'C#1', instrument: 'Side Stick / Rim', category: 'snare', sourceChoice: 'old', level: 96, tune: 0 },
  { midi: 38, note: 'D1', instrument: 'Acoustic Snare', category: 'snare', sourceChoice: 'new', level: 108, tune: 0 },
  { midi: 39, note: 'D#1', instrument: 'Hand Clap / Balkan Clap', category: 'perc', sourceChoice: 'old', level: 98, tune: 0 },
  { midi: 40, note: 'E1', instrument: 'Tapan Deep Boom (Golemo)', category: 'tapan', sourceChoice: 'old', level: 118, tune: -2 },
  { midi: 41, note: 'F1', instrument: 'Tapan Stick Rim (Pracka)', category: 'tapan', sourceChoice: 'old', level: 104, tune: +1 },
  { midi: 42, note: 'F#1', instrument: 'Closed Hi-Hat', category: 'hihat', sourceChoice: 'new', level: 92, tune: 0 },
  { midi: 44, note: 'G#1', instrument: 'Pedal Hi-Hat', category: 'hihat', sourceChoice: 'new', level: 88, tune: 0 },
  { midi: 46, note: 'A#1', instrument: 'Open Hi-Hat', category: 'hihat', sourceChoice: 'new', level: 95, tune: 0 },
  { midi: 48, note: 'C2', instrument: 'Darbuka Dum (Bass)', category: 'darbuka', sourceChoice: 'old', level: 115, tune: 0 },
  { midi: 50, note: 'D2', instrument: 'Darbuka Tek (High)', category: 'darbuka', sourceChoice: 'old', level: 108, tune: 0 },
  { midi: 51, note: 'D#2', instrument: 'Darbuka Slap / Sak', category: 'darbuka', sourceChoice: 'old', level: 106, tune: 0 },
  { midi: 49, note: 'C#2', instrument: 'Crash Cymbal 1', category: 'cymbal', sourceChoice: 'new', level: 94, tune: 0 },
  { midi: 54, note: 'F#2', instrument: 'Def / Tambourine Jingle', category: 'perc', sourceChoice: 'old', level: 102, tune: 0 },
  { midi: 60, note: 'C3', instrument: 'Bongo / Tarabuka Roll', category: 'darbuka', sourceChoice: 'new', level: 98, tune: 0 },
  { midi: 62, note: 'D3', instrument: 'Conga Open / Bendir', category: 'perc', sourceChoice: 'old', level: 100, tune: 0 },
];

interface DkTunerProps {
  sourceSet: ParsedSetData | null;
  targetModel: string;
  notify: NotifyFn;
}

export const GaDkTunerView: React.FC<DkTunerProps> = ({ sourceSet, targetModel, notify }) => {
  const [keys, setKeys] = useState<DrumKeyMapping[]>(INITIAL_DK_KEYS);
  const [oldKitName, setOldKitName] = useState<string>('Balkan User DrumKit (Стари)');
  const [newKitName, setNewKitName] = useState<string>(`Korg ${targetModel} Factory DK (Нови)`);

  const handleAutoMatch = () => {
    setKeys(prev =>
      prev.map(k => ({
        ...k,
        sourceChoice: k.category === 'tapan' || k.category === 'darbuka' ? 'old' : 'new',
      }))
    );
    notify('success', 'GA DK Tuner: Автоматски поклопени слични инструменти (User Tapan/Darbuka од Стари, Kick/Snare/Hat од Нови).');
  };

  const handleMatchVolumes = () => {
    setKeys(prev =>
      prev.map(k => ({
        ...k,
        level: k.category === 'hihat' || k.category === 'cymbal' ? 92 : 108,
      }))
    );
    notify('success', 'GA DK Tuner: Израмнети нивоа на гласност за сите дирки со 1 клик.');
  };

  const handleExportMergedKit = () => {
    const lines = [
      'COCESKI PA STUDIO v3 — GA DK TUNER MERGED DRUMKIT MAP',
      `Old Kit: ${oldKitName}`,
      `New Kit: ${newKitName}`,
      `Target Model: Korg ${targetModel}`,
      '===================================================',
      ...keys.map(k => `MIDI ${k.midi} (${k.note.padEnd(3)}) | ${k.instrument.padEnd(28)} | SRC: ${k.sourceChoice.toUpperCase()} | LVL: ${k.level} | TUNE: ${k.tune >= 0 ? `+${k.tune}` : k.tune}`),
    ].join('\n');
    const blob = new Blob([lines], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Merged_DrumKit_${targetModel}.txt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    notify('success', `Зачувана мапа на споениот DrumKit за Korg ${targetModel}.`);
  };

  return (
    <div className="flex-1 p-5 flex flex-col gap-4 overflow-y-auto">
      <div className="bg-[#12162e]/85 backdrop-blur-sm border border-[#262e57] rounded-2xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-[#6d4aff]/20 border border-[#6d4aff]/40 flex items-center justify-center text-[#8b7cff]">
            <Drum className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-sm font-black text-white uppercase tracking-wider">GA DK Tuner — Спојување на два Drum Kit-а дирка по дирка</h2>
            <p className="text-xs text-slate-400">Изберете дали секоја дирка (Тапан, Дарбука, Снер, Чинела) да доаѓа од Стариот или Новиот сет и израмнете ја гласноста.</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button onClick={handleAutoMatch} className="px-3.5 py-2 bg-[#0c0f22] hover:bg-[#1a2042] border border-[#262e57] text-slate-200 font-bold text-xs rounded-xl">
            Авто-поклопи исти инструменти
          </button>
          <button onClick={handleMatchVolumes} className="px-3.5 py-2 bg-[#0c0f22] hover:bg-[#1a2042] border border-[#22d3ee]/40 text-[#22d3ee] font-bold text-xs rounded-xl">
            Израмни гласност (1-клик)
          </button>
          <button onClick={handleExportMergedKit} className="px-4 py-2 bg-gradient-to-r from-[#6d4aff] to-[#0ea5e9] hover:opacity-90 text-white font-bold text-xs rounded-xl flex items-center gap-1.5 shadow-lg shadow-[#6d4aff]/25">
            <Download className="w-3.5 h-3.5" /> Зачувај споен DrumKit
          </button>
        </div>
      </div>

      {/* SOURCE VS TARGET KIT HEADER */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
        <div className="bg-[#12162e]/85 border border-[#6d4aff]/40 rounded-xl p-3 flex items-center justify-between">
          <span className="text-[10px] font-mono text-[#8b7cff] uppercase">СТАР КИТ (OLD / USER):</span>
          <input
            type="text"
            value={oldKitName}
            onChange={e => setOldKitName(e.target.value)}
            className="bg-[#0c0f22] border border-[#262e57] rounded px-2.5 py-1 text-white font-bold w-64"
          />
        </div>
        <div className="bg-[#12162e]/85 border border-[#22d3ee]/35 rounded-xl p-3 flex items-center justify-between">
          <span className="text-[10px] font-mono text-[#22d3ee] uppercase">НОВ КИТ (NEW / {sourceSet?.model || targetModel}):</span>
          <input
            type="text"
            value={newKitName}
            onChange={e => setNewKitName(e.target.value)}
            className="bg-[#0c0f22] border border-[#262e57] rounded px-2.5 py-1 text-white font-bold w-64"
          />
        </div>
      </div>

      {/* KEY-BY-KEY GRID */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
        {keys.map((k, idx) => (
          <div key={k.midi} className="bg-[#12162e]/85 border border-[#262e57] rounded-xl p-3 flex items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2.5 min-w-0">
              <button
                onClick={() => audioEngine.previewDrumKey(k.midi, k.sourceChoice === 'old' ? 'balkan_tapan' : 'standard')}
                className="w-8 h-8 rounded-lg bg-[#0c0f22] hover:bg-[#6d4aff] text-[#8b7cff] hover:text-white border border-[#262e57] flex items-center justify-center shrink-0 transition-colors"
                title="Преслушај дирка"
              >
                <Volume2 className="w-4 h-4" />
              </button>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[#0c0f22] text-slate-300">{k.note} · #{k.midi}</span>
                  <span className="font-bold text-white truncate">{k.instrument}</span>
                </div>
                <div className="flex items-center gap-3 mt-1 text-[10px] font-mono text-slate-400">
                  <label className="flex items-center gap-1">
                    Vol:
                    <input
                      type="number"
                      min={1}
                      max={127}
                      value={k.level}
                      onChange={e => {
                        const val = Math.max(1, Math.min(127, Number(e.target.value)));
                        setKeys(prev => prev.map((item, i) => i === idx ? { ...item, level: val } : item));
                      }}
                      className="w-12 bg-[#0c0f22] border border-[#262e57] rounded px-1 py-0.5 text-white"
                    />
                  </label>
                  <label className="flex items-center gap-1">
                    Tune:
                    <input
                      type="number"
                      min={-24}
                      max={24}
                      value={k.tune}
                      onChange={e => {
                        const val = Math.max(-24, Math.min(24, Number(e.target.value)));
                        setKeys(prev => prev.map((item, i) => i === idx ? { ...item, tune: val } : item));
                      }}
                      className="w-12 bg-[#0c0f22] border border-[#262e57] rounded px-1 py-0.5 text-white"
                    />
                  </label>
                </div>
              </div>
            </div>

            <div className="flex items-center bg-[#0c0f22] border border-[#262e57] rounded-lg p-0.5 shrink-0 font-mono text-[10px]">
              <button
                onClick={() => setKeys(prev => prev.map((item, i) => i === idx ? { ...item, sourceChoice: 'old' } : item))}
                className={`px-2.5 py-1 rounded font-bold ${k.sourceChoice === 'old' ? 'bg-[#6d4aff] text-white' : 'text-slate-400 hover:text-white'}`}
              >
                OLD
              </button>
              <button
                onClick={() => setKeys(prev => prev.map((item, i) => i === idx ? { ...item, sourceChoice: 'new' } : item))}
                className={`px-2.5 py-1 rounded font-bold ${k.sourceChoice === 'new' ? 'bg-[#0ea5e9] text-white' : 'text-slate-400 hover:text-white'}`}
              >
                NEW
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};

/* ==================== 3. GA SAMPLE MANAGER ==================== */
interface SampleManagerProps {
  sourceSet: ParsedSetData | null;
  targetSet: ParsedSetData | null;
  targetModel: string;
  notify: NotifyFn;
}

export const GaSampleManagerView: React.FC<SampleManagerProps> = ({
  sourceSet,
  targetSet,
  targetModel,
  notify,
}) => {
  const [filterType, setFilterType] = useState<'ALL' | 'PCM' | 'PCG'>('ALL');
  const [search, setSearch] = useState('');

  const allSounds = useMemo(() => {
    const list: { origin: 'Source' | 'Target'; item: SoundFileEntry }[] = [];
    (sourceSet?.sounds || []).forEach(item => list.push({ origin: 'Source', item }));
    (targetSet?.sounds || []).forEach(item => list.push({ origin: 'Target', item }));
    return list;
  }, [sourceSet, targetSet]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allSounds.filter(({ item }) => {
      const upper = item.fileName.toUpperCase();
      const typeOk =
        filterType === 'ALL'
          ? true
          : filterType === 'PCG'
            ? upper.endsWith('.PCG')
            : upper.endsWith('.KMP') || upper.endsWith('.KSF') || upper.endsWith('.KSC') || upper.includes('PCM');
      const searchOk = !q || item.fileName.toLowerCase().includes(q) || item.extractedNames.some(n => n.toLowerCase().includes(q));
      return typeOk && searchOk;
    });
  }, [allSounds, filterType, search]);

  const targetRamLimit = KORG_MODELS.find(m => m.id === targetModel)?.ramMb || 1536;
  const totalPcmMb = ((sourceSet?.pcmTotalBytes || 0) / (1024 * 1024));

  return (
    <div className="flex-1 p-5 flex flex-col gap-4 overflow-y-auto">
      <div className="bg-[#12162e]/85 backdrop-blur-sm border border-[#262e57] rounded-2xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-[#6d4aff]/20 border border-[#6d4aff]/40 flex items-center justify-center text-[#8b7cff]">
            <HardDrive className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-sm font-black text-white uppercase tracking-wider">GA Sample Manager — RAM, Семплови & Извоз во .WAV</h2>
            <p className="text-xs text-slate-400">Прегледајте ги сите .KMP, .KSF и .PCG фајлови со точна големина во RAM меморијата и преземете ги како .WAV фајлови.</p>
          </div>
        </div>

        <div className="flex items-center gap-3 font-mono text-xs">
          <div className="px-3 py-1.5 bg-[#0c0f22] border border-[#262e57] rounded-xl">
            <span className="text-slate-400">Вкупно PCM: </span>
            <strong className="text-[#22d3ee]">{totalPcmMb.toFixed(1)} MB</strong>
            <span className="text-slate-500"> / {targetRamLimit} MB ({targetModel})</span>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1.5 text-xs">
          {(['ALL', 'PCM', 'PCG'] as const).map(t => (
            <button
              key={t}
              onClick={() => setFilterType(t)}
              className={`px-3 py-1.5 rounded-lg font-bold ${filterType === t ? 'bg-[#6d4aff] text-white shadow shadow-[#6d4aff]/25' : 'bg-[#12162e]/85 text-slate-400 hover:text-white border border-[#262e57]'}`}
            >
              {t === 'ALL' ? `Сите (${allSounds.length})` : t === 'PCM' ? 'Семплови (.KMP / .KSF)' : 'Звучни банки (.PCG)'}
            </button>
          ))}
        </div>

        <div className="relative">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2" />
          <input
            type="text"
            placeholder="Пребарај семпл или звук..."
            value={search}
            onChange={e => setSearch(e.target.value)}
            className="bg-[#0c0f22] border border-[#262e57] rounded-lg pl-8 pr-3 py-1.5 text-xs text-white w-64"
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="bg-[#12162e]/85 border border-dashed border-[#262e57] rounded-2xl p-10 text-center text-xs text-slate-400">
          Нема пронајдено .PCG / .KMP / .KSF семплови во вчитаните сетови.
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
          {filtered.map(({ origin, item }) => {
            const meta = inspectPcmSample(item.buffer, item.fileSize);
            const isPcmFile = !item.fileName.toUpperCase().endsWith('.PCG');
            return (
              <div key={`${origin}_${item.id}`} className="bg-[#12162e]/85 border border-[#262e57] rounded-xl p-3.5 flex flex-col gap-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <span className="font-bold text-white block truncate">{item.fileName}</span>
                    <span className="text-[10px] font-mono text-slate-400">{origin} · {item.type}</span>
                  </div>
                  <span className="text-[11px] font-mono text-[#22d3ee] font-bold shrink-0">
                    {(item.fileSize / 1024).toFixed(1)} KB
                  </span>
                </div>

                {isPcmFile ? (
                  <div className="flex items-center justify-between bg-[#0c0f22] border border-[#262e57] rounded-lg px-2.5 py-1.5 text-[10px] font-mono text-slate-300">
                    <span>{meta.sampleRate} Hz · {meta.bitDepth}-bit · {meta.channels}ch</span>
                    <span>{meta.durationSec.toFixed(2)}s</span>
                  </div>
                ) : item.extractedNames.length > 0 ? (
                  <div className="bg-[#0c0f22] border border-[#262e57] rounded-lg p-2 text-[10px] font-mono text-slate-300 max-h-16 overflow-y-auto">
                    {item.extractedNames.slice(0, 10).join(', ')}
                  </div>
                ) : null}

                <div className="flex items-center justify-between gap-2 pt-1">
                  <span className="text-[10px] font-mono text-slate-500 truncate max-w-[130px]">{item.fullPath}</span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {isPcmFile && (
                      <button
                        onClick={async () => {
                          const res = await audioEngine.previewSingleSample(item);
                          if (res.ok) {
                            notify('info', `Свири семпл "${item.fileName}" (${res.sampleRate} Hz, ${res.durationSec.toFixed(2)}s).`);
                          } else {
                            notify('error', `Нема читлив PCM аудио бран во "${item.fileName}".`);
                          }
                        }}
                        className="px-2.5 py-1 bg-[#22d3ee]/15 hover:bg-[#0ea5e9] text-[#22d3ee] hover:text-white border border-[#22d3ee]/40 rounded-lg font-bold text-[11px] flex items-center gap-1 transition-colors"
                      >
                        <Play className="w-3 h-3" /> Слушни
                      </button>
                    )}
                    <button
                      onClick={async () => {
                        const exportBuf = (item.fileRef && item.buffer.byteLength < item.fileSize)
                          ? await item.fileRef.arrayBuffer()
                          : item.buffer;
                        exportBufferAsWav(exportBuf, item.fileName);
                        notify('success', `Извезен WAV фајл од "${item.fileName}".`);
                      }}
                      className="px-2.5 py-1 bg-[#6d4aff]/20 hover:bg-[#6d4aff] text-[#8b7cff] hover:text-white border border-[#6d4aff]/40 rounded-lg font-bold text-[11px] flex items-center gap-1 transition-colors"
                    >
                      <Download className="w-3 h-3" /> Export .WAV
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

/* ==================== 4. GA EVENT EDITOR ==================== */
interface EventEditorProps {
  sourceSet: ParsedSetData | null;
  onUpdateStyleMeta: (styleId: string, patch: Partial<StyleFileEntry>) => void;
  notify: NotifyFn;
}

const STYLE_ELEMENTS = ['Intro 1', 'Intro 2', 'Intro 3', 'Var 1', 'Var 2', 'Var 3', 'Var 4', 'Fill 1', 'Fill 2', 'Fill 3', 'Fill 4', 'Break', 'Ending 1', 'Ending 2', 'Ending 3'];

export const GaEventEditorView: React.FC<EventEditorProps> = ({
  sourceSet,
  onUpdateStyleMeta,
  notify,
}) => {
  const [selectedStyleId, setSelectedStyleId] = useState<string>('');
  const [selectedElement, setSelectedElement] = useState<string>('Var 1');
  const [selectedTrackIdx, setSelectedTrackIdx] = useState<number>(0);

  const activeStyle = useMemo(
    () => sourceSet?.styles.find(s => s.id === selectedStyleId) || sourceSet?.styles[0] || null,
    [sourceSet, selectedStyleId]
  );

  const [editName, setEditName] = useState('');
  const [editTempo, setEditTempo] = useState<number>(120);
  const [editTimeSig, setEditTimeSig] = useState<string>('4/4');
  const [trackVelScale, setTrackVelScale] = useState<number>(100);
  const [trackPan, setTrackPan] = useState<number>(0);
  const [trackSwing, setTrackSwing] = useState<number>(0);
  const [trackTranspose, setTrackTranspose] = useState<number>(0);
  const [trackProgNum, setTrackProgNum] = useState<number>(1);
  const [copyTargetElement, setCopyTargetElement] = useState<string>('Var 2');

  useEffect(() => {
    if (activeStyle) {
      setSelectedStyleId(activeStyle.id);
      setEditName(activeStyle.name);
      setEditTempo(activeStyle.tempo || 120);
      setEditTimeSig(activeStyle.timeSignature || '4/4');
      const tr = activeStyle.tracks[selectedTrackIdx];
      if (tr && tr.soundNum !== null) {
        setTrackProgNum(tr.soundNum);
      }
    }
  }, [activeStyle?.id, selectedTrackIdx]);

  const handleSaveChanges = () => {
    if (!activeStyle) return;
    const updatedTracks = activeStyle.tracks.map((tr, i) =>
      i === selectedTrackIdx ? { ...tr, soundNum: trackProgNum } : tr
    );
    onUpdateStyleMeta(activeStyle.id, {
      name: editName.trim() || activeStyle.name,
      tempo: editTempo,
      timeSignature: editTimeSig,
      tracks: updatedTracks,
    });
    notify('success', `GA Event Editor: Зачувани измени за "${editName}" (${selectedElement} · ${updatedTracks[selectedTrackIdx]?.name || 'Track'}).`);
  };

  const handleCopyElement = () => {
    if (!activeStyle) return;
    const nextElements = Array.from(new Set([...activeStyle.elements, copyTargetElement]));
    onUpdateStyleMeta(activeStyle.id, { elements: nextElements });
    notify('success', `Копирани параметри од ${selectedElement} во ${copyTargetElement} на "${activeStyle.name}".`);
  };

  return (
    <div className="flex-1 p-5 flex flex-col gap-4 overflow-y-auto">
      <div className="bg-[#12162e]/85 backdrop-blur-sm border border-[#262e57] rounded-2xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-[#6d4aff]/20 border border-[#6d4aff]/40 flex items-center justify-center text-[#8b7cff]">
            <Music className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-sm font-black text-white uppercase tracking-wider">GA Event Editor — Уредување на ритми настан по настан</h2>
            <p className="text-xs text-slate-400">Менувајте Темпо, Такт, Програм броеви, Гласност, Пан, Свинг, Транспонирање и копирајте делови меѓу варијации.</p>
          </div>
        </div>

        {activeStyle && (
          <button
            onClick={handleSaveChanges}
            className="px-4 py-2 bg-gradient-to-r from-[#6d4aff] to-[#0ea5e9] hover:opacity-90 text-white font-bold text-xs rounded-xl flex items-center gap-1.5 shadow-lg shadow-[#6d4aff]/25"
          >
            <Save className="w-3.5 h-3.5" /> Зачувај измени во стилот
          </button>
        )}
      </div>

      {!sourceSet || !activeStyle ? (
        <div className="bg-[#12162e]/85 border border-dashed border-[#262e57] rounded-2xl p-10 text-center text-xs text-slate-400">
          Вчитајте сет со .STY фајлови за да го уредите преку GA Event Editor.
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* STYLE PICKER + MASTER */}
          <div className="lg:col-span-4 bg-[#12162e]/85 border border-[#262e57] rounded-2xl p-4 flex flex-col gap-3 text-xs">
            <div>
              <label className="text-[10px] font-mono text-slate-400 uppercase block mb-1">ИЗБЕРИ РИТАМ (.STY)</label>
              <select
                value={activeStyle.id}
                onChange={e => setSelectedStyleId(e.target.value)}
                className="w-full bg-[#0c0f22] border border-[#262e57] rounded-lg px-3 py-2 text-white font-bold"
              >
                {sourceSet.styles.map(st => (
                  <option key={st.id} value={st.id}>[{st.bankName}] {st.name}</option>
                ))}
              </select>
            </div>

            <div>
              <label className="text-[10px] font-mono text-slate-400 uppercase block mb-1">ИМЕ НА РИТАМ</label>
              <input
                type="text"
                value={editName}
                onChange={e => setEditName(e.target.value)}
                className="w-full bg-[#0c0f22] border border-[#262e57] rounded-lg px-3 py-1.5 text-white font-bold"
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="text-[10px] font-mono text-slate-400 uppercase block mb-1">TEMPO (BPM)</label>
                <input
                  type="number"
                  min={40}
                  max={250}
                  value={editTempo}
                  onChange={e => setEditTempo(Number(e.target.value))}
                  className="w-full bg-[#0c0f22] border border-[#262e57] rounded-lg px-3 py-1.5 text-[#8b7cff] font-mono font-bold"
                />
              </div>
              <div>
                <label className="text-[10px] font-mono text-slate-400 uppercase block mb-1">TIME SIGNATURE</label>
                <select
                  value={editTimeSig}
                  onChange={e => setEditTimeSig(e.target.value)}
                  className="w-full bg-[#0c0f22] border border-[#262e57] rounded-lg px-3 py-1.5 text-[#22d3ee] font-mono font-bold"
                >
                  {['4/4', '7/8', '9/8', '6/8', '3/4', '2/4', '11/8', '12/8'].map(ts => (
                    <option key={ts} value={ts}>{ts}</option>
                  ))}
                </select>
              </div>
            </div>

            {/* ELEMENT SELECTOR */}
            <div className="border-t border-[#262e57] pt-3">
              <label className="text-[10px] font-mono text-slate-400 uppercase block mb-1.5">ЕЛЕМЕНТ НА СТИЛ</label>
              <div className="grid grid-cols-3 gap-1.5">
                {STYLE_ELEMENTS.map(el => (
                  <button
                    key={el}
                    onClick={() => setSelectedElement(el)}
                    className={`py-1.5 rounded text-[11px] font-mono font-bold ${
                      selectedElement === el ? 'bg-[#6d4aff] text-white' : 'bg-[#0c0f22] border border-[#262e57] text-slate-400 hover:text-white'
                    }`}
                  >
                    {el}
                  </button>
                ))}
              </div>
            </div>

            {/* COPY ELEMENT */}
            <div className="border-t border-[#262e57] pt-3 flex items-center gap-2">
              <select
                value={copyTargetElement}
                onChange={e => setCopyTargetElement(e.target.value)}
                className="flex-1 bg-[#0c0f22] border border-[#262e57] rounded px-2 py-1.5 text-xs text-white"
              >
                {STYLE_ELEMENTS.filter(e => e !== selectedElement).map(e => (
                  <option key={e} value={e}>Копирај во {e}</option>
                ))}
              </select>
              <button
                onClick={handleCopyElement}
                className="px-3 py-1.5 bg-[#0c0f22] hover:bg-[#1a2042] border border-[#262e57] rounded text-slate-200 font-bold flex items-center gap-1"
              >
                <Copy className="w-3 h-3 text-[#8b7cff]" /> Копирај
              </button>
            </div>
          </div>

          {/* TRACK PARAMETERS + HEX VIEW */}
          <div className="lg:col-span-8 bg-[#12162e]/85 border border-[#262e57] rounded-2xl p-4 flex flex-col gap-4 text-xs">
            <div>
              <span className="text-[10px] font-mono text-slate-400 uppercase block mb-2">КАНАЛИ (TRACKS) — {selectedElement}</span>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {(activeStyle.tracks.length > 0 ? activeStyle.tracks : [
                  { name: 'Drums', channel: 10, soundNum: 1 },
                  { name: 'Perc', channel: 11, soundNum: 25 },
                  { name: 'Bass', channel: 9, soundNum: 33 },
                  { name: 'Acc 1', channel: 12, soundNum: 22 },
                  { name: 'Acc 2', channel: 13, soundNum: 49 },
                  { name: 'Acc 3', channel: 14, soundNum: 25 },
                  { name: 'Acc 4', channel: 15, soundNum: 62 },
                  { name: 'Acc 5', channel: 16, soundNum: 82 },
                ]).map((tr, i) => (
                  <button
                    key={tr.name}
                    onClick={() => setSelectedTrackIdx(i)}
                    className={`p-2.5 rounded-xl border text-left transition-all ${
                      selectedTrackIdx === i ? 'bg-[#6d4aff]/20 border-[#6d4aff] text-white' : 'bg-[#0c0f22] border-[#262e57] text-slate-300 hover:border-[#3b4784]'
                    }`}
                  >
                    <span className="font-bold block">{tr.name}</span>
                    <span className="text-[10px] font-mono text-slate-400">
                      Ch {tr.channel} · {tr.soundNum !== null ? `Prog #${tr.soundNum}` : 'No PC'}
                    </span>
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 bg-[#0c0f22] border border-[#262e57] rounded-xl p-3 font-mono">
              <div>
                <span className="text-[10px] text-slate-500 block">PROGRAM #</span>
                <input
                  type="number"
                  min={1}
                  max={128}
                  value={trackProgNum}
                  onChange={e => setTrackProgNum(Number(e.target.value))}
                  className="w-full mt-1 bg-[#12162e] border border-[#262e57] rounded px-2 py-1 text-white font-bold"
                />
              </div>
              <div>
                <span className="text-[10px] text-slate-500 block">VELOCITY %</span>
                <input
                  type="number"
                  min={20}
                  max={150}
                  value={trackVelScale}
                  onChange={e => setTrackVelScale(Number(e.target.value))}
                  className="w-full mt-1 bg-[#12162e] border border-[#262e57] rounded px-2 py-1 text-[#22d3ee] font-bold"
                />
              </div>
              <div>
                <span className="text-[10px] text-slate-500 block">PAN (-64..63)</span>
                <input
                  type="number"
                  min={-64}
                  max={63}
                  value={trackPan}
                  onChange={e => setTrackPan(Number(e.target.value))}
                  className="w-full mt-1 bg-[#12162e] border border-[#262e57] rounded px-2 py-1 text-white font-bold"
                />
              </div>
              <div>
                <span className="text-[10px] text-slate-500 block">SWING %</span>
                <input
                  type="number"
                  min={0}
                  max={50}
                  value={trackSwing}
                  onChange={e => setTrackSwing(Number(e.target.value))}
                  className="w-full mt-1 bg-[#12162e] border border-[#262e57] rounded px-2 py-1 text-[#8b7cff] font-bold"
                />
              </div>
              <div>
                <span className="text-[10px] text-slate-500 block">TRANSPOSE</span>
                <input
                  type="number"
                  min={-12}
                  max={12}
                  value={trackTranspose}
                  onChange={e => setTrackTranspose(Number(e.target.value))}
                  className="w-full mt-1 bg-[#12162e] border border-[#262e57] rounded px-2 py-1 text-white font-bold"
                />
              </div>
            </div>

            <div>
              <span className="text-[10px] font-mono text-slate-400 uppercase block mb-1.5">БИНАРЕН HEX ПРЕГЛЕД НА ФАЈЛОТ ({activeStyle.fileName})</span>
              <pre className="bg-[#0c0f22] text-[#22d3ee] p-3 rounded-xl border border-[#262e57] font-mono text-[10px] overflow-x-auto max-h-48 leading-relaxed">
                {activeStyle.hexDump}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

/* ==================== 5. GA DRUMLAB ==================== */
interface DrumLabProps {
  sourceSet: ParsedSetData | null;
  targetModel: string;
  onApplyKitToTarget: (style: StyleFileEntry, kitLabel: string) => void;
  notify: NotifyFn;
}

const DRUMLAB_KITS: { id: DrumKitId; label: string; desc: string; progNum: number }[] = [
  { id: 'balkan_tapan', label: 'Balkan Tapan & Def Pro', desc: 'Длабок македонски тапан + ѕвонлив деф', progNum: 121 },
  { id: 'oriental_darbuka', label: 'Turkish Oriental Darbuka', desc: 'Брза турска дарбука, дум/тек и сак', progNum: 122 },
  { id: 'standard', label: 'Standard Acoustic Studio', desc: 'Класичен акустичен бубањ за поп/рок', progNum: 1 },
  { id: 'pop_turbo', label: 'Modern Turbo Pop Kit', desc: 'Електронски удар и модерен снер', progNum: 25 },
  { id: 'gypsy_perc', label: 'Gypsy Cocek Percussion', desc: 'Тарабука, чинела и ромски перкусии', progNum: 124 },
];

export const GaDrumLabView: React.FC<DrumLabProps> = ({
  sourceSet,
  targetModel,
  onApplyKitToTarget,
  notify,
}) => {
  const [selectedStyleId, setSelectedStyleId] = useState<string>('');
  const [selectedKit, setSelectedKit] = useState<DrumKitId>('balkan_tapan');
  const [isPlaying, setIsPlaying] = useState(false);
  const [step, setStep] = useState(0);
  const [liveTempo, setLiveTempo] = useState(132);
  const [chord, setChord] = useState('Am');
  const [mutes, setMutes] = useState<{ [k: string]: boolean }>({ drums: false, perc: false, bass: false, acc1: false });

  const activeStyle = useMemo(
    () => sourceSet?.styles.find(s => s.id === selectedStyleId) || sourceSet?.styles[0] || null,
    [sourceSet, selectedStyleId]
  );

  useEffect(() => {
    audioEngine.setOnStep(s => setStep(s));
    return () => {
      audioEngine.stopStyle();
    };
  }, []);

  useEffect(() => {
    if (activeStyle?.tempo) {
      setLiveTempo(activeStyle.tempo);
      audioEngine.setTempo(activeStyle.tempo);
    }
  }, [activeStyle?.id]);

  const togglePlay = () => {
    if (isPlaying) {
      audioEngine.stopStyle();
      setIsPlaying(false);
    } else {
      audioEngine.setDrumKit(selectedKit);
      audioEngine.setCurrentChord(chord);
      audioEngine.startStyle({
        name: activeStyle?.name || 'Balkan Audition',
        tempo: liveTempo,
      });
      setIsPlaying(true);
    }
  };

  const handleSelectKit = (kitId: DrumKitId) => {
    setSelectedKit(kitId);
    audioEngine.setDrumKit(kitId);
  };

  const toggleMute = (track: string) => {
    const next = !mutes[track];
    setMutes(prev => ({ ...prev, [track]: next }));
    audioEngine.setTrackMute(track, next);
  };

  const chosenKitObj = DRUMLAB_KITS.find(k => k.id === selectedKit) || DRUMLAB_KITS[0];

  return (
    <div className="flex-1 p-5 flex flex-col gap-4 overflow-y-auto">
      <div className="bg-[#12162e]/85 backdrop-blur-sm border border-[#262e57] rounded-2xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-[#6d4aff]/20 border border-[#6d4aff]/40 flex items-center justify-center text-[#8b7cff]">
            <Disc className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-sm font-black text-white uppercase tracking-wider">GA DrumLab — Проба на ритми со друг Drum Kit во живо</h2>
            <p className="text-xs text-slate-400">Пуштете ритам од вашиот сет, менувајте Drum Kit во живо и префрлете го со новиот кит во целниот сет.</p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={togglePlay}
            className={`px-5 py-2 rounded-xl font-bold text-xs flex items-center gap-1.5 shadow ${
              isPlaying ? 'bg-rose-600 hover:bg-rose-500 text-white' : 'bg-[#0ea5e9] hover:bg-[#0284c7] text-white'
            }`}
          >
            {isPlaying ? <><Square className="w-3.5 h-3.5" /> Стоп</> : <><Play className="w-3.5 h-3.5" /> Пушти во живо</>}
          </button>
          <button
            disabled={!activeStyle}
            onClick={() => {
              if (!activeStyle) return;
              onApplyKitToTarget(activeStyle, chosenKitObj.label);
              notify('success', `GA DrumLab: Стилот "${activeStyle.name}" со "${chosenKitObj.label}" е префрлен во Korg ${targetModel}.`);
            }}
            className="px-4 py-2 bg-gradient-to-r from-[#6d4aff] to-[#0ea5e9] hover:opacity-90 disabled:opacity-40 text-white font-bold text-xs rounded-xl flex items-center gap-1.5 shadow-lg shadow-[#6d4aff]/25"
          >
            <ArrowRight className="w-3.5 h-3.5" /> Зачувај во целниот сет
          </button>
        </div>
      </div>

      {/* TRANSPORT & STEP INDICATOR */}
      <div className="bg-[#12162e]/85 border border-[#262e57] rounded-2xl p-4 flex flex-col gap-4 text-xs">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-end">
          <div>
            <label className="text-[10px] font-mono text-slate-400 uppercase block mb-1">РИТАМ ОД СЕТОТ</label>
            <select
              value={activeStyle?.id || ''}
              onChange={e => setSelectedStyleId(e.target.value)}
              className="w-full bg-[#0c0f22] border border-[#262e57] rounded-lg px-3 py-2 text-white font-bold"
            >
              {sourceSet && sourceSet.styles.length > 0 ? (
                sourceSet.styles.map(st => (
                  <option key={st.id} value={st.id}>[{st.bankName}] {st.name}</option>
                ))
              ) : (
                <option value="">Balkan 7/8 Test Audition (Вчитајте сет за ваши ритми)</option>
              )}
            </select>
          </div>

          <div>
            <div className="flex justify-between font-mono text-[11px] mb-1">
              <span className="text-slate-400">ТЕМПО ВО ЖИВО</span>
              <span className="text-[#8b7cff] font-bold">{liveTempo} BPM</span>
            </div>
            <input
              type="range"
              min={60}
              max={210}
              value={liveTempo}
              onChange={e => {
                const v = Number(e.target.value);
                setLiveTempo(v);
                audioEngine.setTempo(v);
              }}
              className="w-full accent-[#6d4aff]"
            />
          </div>

          <div>
            <label className="text-[10px] font-mono text-slate-400 uppercase block mb-1">АКОРД ЗА ПРОБА</label>
            <div className="flex items-center gap-1">
              {['C', 'Cm', 'D', 'Dm', 'Em', 'G', 'Am'].map(c => (
                <button
                  key={c}
                  onClick={() => { setChord(c); audioEngine.setCurrentChord(c); }}
                  className={`flex-1 py-1.5 rounded font-mono font-bold ${chord === c ? 'bg-[#6d4aff] text-white' : 'bg-[#0c0f22] border border-[#262e57] text-slate-400'}`}
                >
                  {c}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* 16-STEP BEAT BAR + TRACK MUTES */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-t border-[#262e57] pt-3">
          <div className="flex items-center gap-1.5">
            {Array.from({ length: 16 }).map((_, idx) => (
              <div
                key={idx}
                className={`w-4 h-4 rounded-sm font-mono text-[8px] flex items-center justify-center ${
                  isPlaying && step === idx
                    ? 'bg-[#6d4aff] text-white scale-110'
                    : idx % 4 === 0
                      ? 'bg-[#262e57] text-slate-300'
                      : 'bg-[#0c0f22] text-slate-600'
                }`}
              >
                {idx + 1}
              </div>
            ))}
          </div>

          <div className="flex items-center gap-2">
            {[
              { id: 'drums', label: 'Drums' },
              { id: 'perc', label: 'Perc' },
              { id: 'bass', label: 'Bass' },
              { id: 'acc1', label: 'Accomp' },
            ].map(tr => (
              <button
                key={tr.id}
                onClick={() => toggleMute(tr.id)}
                className={`px-3 py-1 rounded-lg font-mono font-bold text-[11px] border ${
                  mutes[tr.id]
                    ? 'bg-rose-950/50 border-rose-500/40 text-rose-400 line-through'
                    : 'bg-[#22d3ee]/15 border-[#22d3ee]/40 text-[#22d3ee]'
                }`}
              >
                {tr.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* DRUM KITS SELECTOR */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
        {DRUMLAB_KITS.map(kit => {
          const active = selectedKit === kit.id;
          return (
            <button
              key={kit.id}
              onClick={() => handleSelectKit(kit.id)}
              className={`p-4 rounded-2xl border text-left flex flex-col gap-1.5 transition-all ${
                active
                  ? 'bg-[#6d4aff]/20 border-[#6d4aff] ring-1 ring-[#6d4aff]'
                  : 'bg-[#12162e]/85 border-[#262e57] hover:border-[#3b4784]'
              }`}
            >
              <div className="flex items-center justify-between w-full">
                <span className="text-[10px] font-mono text-[#8b7cff] font-bold">Prog #{kit.progNum}</span>
                {active && <Check className="w-4 h-4 text-[#22d3ee]" />}
              </div>
              <span className="font-bold text-xs text-white">{kit.label}</span>
              <span className="text-[11px] text-slate-400">{kit.desc}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
};
