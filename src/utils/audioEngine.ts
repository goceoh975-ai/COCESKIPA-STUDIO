/**
 * Web Audio API Engine for COCESKI PA SET CONVERTER (Korg Pa Virtual Arranger + Real PCM/KSF Sample Decoder)
 */

import {
  StyleFileEntry,
  SoundFileEntry,
  ResolvedStyleBundle,
  ParsedStyleSequence,
  StyleNoteEvent,
  extractStyleSequence,
  getStepsPerBarForTimeSig,
} from './paParser';

export type DrumKitId = 'standard' | 'balkan_tapan' | 'oriental_darbuka' | 'pop_turbo' | 'gypsy_perc';

export type SampleRole =
  | 'kick'
  | 'snare'
  | 'hihat'
  | 'perc'
  | 'bass'
  | 'acc1'
  | 'acc2'
  | 'acc3'
  | 'general';

export interface DecodedSampleSlot {
  id: string;
  name: string;
  role: SampleRole;
  buffer: AudioBuffer;
  sampleRate: number;
  durationSec: number;
  rootMidi: number;
}

export interface FullStyleAuditionMeta {
  styleId: string;
  styleName: string;
  origin: 'SET 1' | 'SET 2';
  section: string;
  hasRealMidi: boolean;
  loadedOriginalSamples: string[];
  activeSampleCount: number;
  stepsPerBar: number;
  timeSignature: string;
  tempo: number;
  trackAssignments: { [trackKey: string]: string };
}

export interface AudioOutputDeviceInfo {
  deviceId: string;
  label: string;
  kind: 'audiooutput';
  isDefault?: boolean;
  isNativePicked?: boolean;
}

export interface AudioDeviceDiscoveryResult {
  devices: AudioOutputDeviceInfo[];
  sinkSupported: boolean;
  needsPermission: boolean;
  isIframe: boolean;
  nativePickerSupported: boolean;
  noMicrophoneFound: boolean;
  policyBlocked: boolean;
  permissionError?: string;
}

export interface AudioSettingsState {
  deviceId: string;
  deviceLabel: string;
  masterVolume: number;   // 0..100
  styleVolume: number;    // 0..100
  drumsGain: number;      // 0..150
  bassSampleGain: number; // 0..150
  keyboardVolume: number; // 0..100
  eqBassDb: number;       // -12..+12
  eqMidDb: number;        // -12..+12
  eqTrebleDb: number;     // -12..+12
  roomAmbience: number;   // 0..60
  limiterEnabled: boolean;
  latencyHint: 'interactive' | 'balanced' | 'playback';
}

export const DEFAULT_AUDIO_SETTINGS: AudioSettingsState = {
  deviceId: 'default',
  deviceLabel: 'Системски стандарден излез (Default Driver)',
  masterVolume: 85,
  styleVolume: 85,
  drumsGain: 100,
  bassSampleGain: 100,
  keyboardVolume: 90,
  eqBassDb: 2,
  eqMidDb: 0,
  eqTrebleDb: 1,
  roomAmbience: 12,
  limiterEnabled: true,
  latencyHint: 'interactive',
};

class AudioEngine {
  private ctx: AudioContext | null = null;
  private isPlaying: boolean = false;
  private tempo: number = 120;
  private timerId: number | null = null;
  private currentStep: number = 0;
  private currentBar: number = 0;
  private stepsPerBar: number = 16;
  private currentStyle: any = null;
  private currentChord: string = 'Am';
  private activeSection: string = 'Var 1';
  private drumKit: DrumKitId = 'balkan_tapan';
  private microtuning: { [note: number]: number } = {}; // cents offset per semitone (0-11)
  private masterVolume: number = 0.85;
  private styleVolume: number = 0.85;
  private drumsGain: number = 1.0;
  private bassSampleGain: number = 1.0;
  private keyboardVolume: number = 0.9;
  private audioSettings: AudioSettingsState = { ...DEFAULT_AUDIO_SETTINGS };

  // Master DSP chain & Audio Output Driver Sink Routing
  private masterBusIn: GainNode | null = null;
  private eqBass: BiquadFilterNode | null = null;
  private eqMid: BiquadFilterNode | null = null;
  private eqTreble: BiquadFilterNode | null = null;
  private roomDelay: DelayNode | null = null;
  private roomWet: GainNode | null = null;
  private limiterNode: DynamicsCompressorNode | null = null;
  private masterOutGain: GainNode | null = null;
  private sinkAudioEl: HTMLAudioElement | null = null;
  private sinkStreamDest: MediaStreamAudioDestinationNode | null = null;
  private isMuted: { [track: string]: boolean } = {
    drums: false,
    perc: false,
    bass: false,
    acc1: false,
    acc2: false,
    acc3: false,
    acc4: false,
    acc5: false,
  };

  private onStepCallback?: (step: number) => void;
  private onStepDetailedCallback?: (step: number, stepsPerBar: number, activeChannels: number[]) => void;

  // Real parsed sequence + decoded original samples for the currently auditioned style
  private activeSequence: ParsedStyleSequence | null = null;
  private decodedCache = new Map<string, DecodedSampleSlot[]>();
  private roleSamples: { [role in SampleRole]: DecodedSampleSlot[] } = {
    kick: [],
    snare: [],
    hihat: [],
    perc: [],
    bass: [],
    acc1: [],
    acc2: [],
    acc3: [],
    general: [],
  };
  private auditionMeta: FullStyleAuditionMeta | null = null;
  private activePreviewSource: AudioBufferSourceNode | null = null;

  public init() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      this.ctx = new AudioCtx({ latencyHint: this.audioSettings.latencyHint || 'interactive' });
      this.setupMasterBus();
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
  }

  public async ensureRunning(): Promise<boolean> {
    this.init();
    if (!this.ctx) return false;
    if (this.ctx.state === 'suspended') {
      try {
        await this.ctx.resume();
      } catch {
        // Ignore resume rejection if not in user gesture
      }
    }
    return this.ctx.state === 'running';
  }

  private ensureDefaultConnected() {
    if (!this.ctx || !this.masterOutGain) return;
    try {
      this.masterOutGain.disconnect();
    } catch { /* ignore */ }
    this.masterOutGain.connect(this.ctx.destination);
    if (this.sinkAudioEl) {
      try {
        this.sinkAudioEl.pause();
      } catch { /* ignore */ }
    }
  }

  private setupMasterBus() {
    if (!this.ctx) return;
    this.masterBusIn = this.ctx.createGain();
    this.eqBass = this.ctx.createBiquadFilter();
    this.eqBass.type = 'lowshelf';
    this.eqBass.frequency.value = 120;

    this.eqMid = this.ctx.createBiquadFilter();
    this.eqMid.type = 'peaking';
    this.eqMid.frequency.value = 1200;
    this.eqMid.Q.value = 1.0;

    this.eqTreble = this.ctx.createBiquadFilter();
    this.eqTreble.type = 'highshelf';
    this.eqTreble.frequency.value = 6000;

    this.roomDelay = this.ctx.createDelay(0.2);
    this.roomDelay.delayTime.value = 0.042;
    this.roomWet = this.ctx.createGain();
    this.roomWet.gain.value = (this.audioSettings.roomAmbience / 100) * 0.45;

    this.limiterNode = this.ctx.createDynamicsCompressor();
    this.limiterNode.threshold.value = -4;
    this.limiterNode.knee.value = 6;
    this.limiterNode.ratio.value = this.audioSettings.limiterEnabled ? 12 : 1;
    this.limiterNode.attack.value = 0.003;
    this.limiterNode.release.value = 0.15;

    this.masterOutGain = this.ctx.createGain();
    this.masterOutGain.gain.value = this.masterVolume;

    this.masterBusIn.connect(this.eqBass);
    this.eqBass.connect(this.eqMid);
    this.eqMid.connect(this.eqTreble);

    // Dry path
    this.eqTreble.connect(this.limiterNode);
    // Subtle room ambience wet path
    this.eqTreble.connect(this.roomDelay);
    this.roomDelay.connect(this.roomWet);
    this.roomWet.connect(this.limiterNode);

    this.limiterNode.connect(this.masterOutGain);
    this.masterOutGain.connect(this.ctx.destination);

    this.applyMasterDspParams();
    if (this.audioSettings.deviceId && this.audioSettings.deviceId !== 'default') {
      void this.setOutputDevice(this.audioSettings.deviceId).then(res => {
        if (!res.ok) {
          this.audioSettings.deviceId = 'default';
          this.audioSettings.deviceLabel = DEFAULT_AUDIO_SETTINGS.deviceLabel;
          this.ensureDefaultConnected();
        }
      });
    }
  }

  private getOutputNode(): AudioNode {
    if (this.masterBusIn) return this.masterBusIn;
    return this.ctx!.destination;
  }

  private applyMasterDspParams() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    if (this.eqBass) this.eqBass.gain.setTargetAtTime(this.audioSettings.eqBassDb, now, 0.02);
    if (this.eqMid) this.eqMid.gain.setTargetAtTime(this.audioSettings.eqMidDb, now, 0.02);
    if (this.eqTreble) this.eqTreble.gain.setTargetAtTime(this.audioSettings.eqTrebleDb, now, 0.02);
    if (this.roomWet) this.roomWet.gain.setTargetAtTime((this.audioSettings.roomAmbience / 100) * 0.45, now, 0.02);
    if (this.limiterNode) {
      this.limiterNode.ratio.setTargetAtTime(this.audioSettings.limiterEnabled ? 12 : 1, now, 0.02);
      this.limiterNode.threshold.setTargetAtTime(this.audioSettings.limiterEnabled ? -4 : 0, now, 0.02);
    }
    if (this.masterOutGain) {
      this.masterOutGain.gain.setTargetAtTime(this.masterVolume, now, 0.02);
    }
  }

  public getAudioSettings(): AudioSettingsState {
    return { ...this.audioSettings };
  }

  public applyAudioSettings(partial: Partial<AudioSettingsState>) {
    const prevLatency = this.audioSettings.latencyHint;
    this.audioSettings = { ...this.audioSettings, ...partial };
    this.masterVolume = Math.max(0, Math.min(1, this.audioSettings.masterVolume / 100));
    this.styleVolume = Math.max(0, Math.min(1, this.audioSettings.styleVolume / 100));
    this.drumsGain = Math.max(0, Math.min(1.5, this.audioSettings.drumsGain / 100));
    this.bassSampleGain = Math.max(0, Math.min(1.5, this.audioSettings.bassSampleGain / 100));
    this.keyboardVolume = Math.max(0, Math.min(1, this.audioSettings.keyboardVolume / 100));
    this.applyMasterDspParams();

    // If latency hint changed and context wasn't started yet or idle, recreate context next init
    if (partial.latencyHint && partial.latencyHint !== prevLatency && !this.isPlaying && this.ctx) {
      const prevDev = this.audioSettings.deviceId;
      void this.ctx.close().catch(() => {});
      this.ctx = null;
      this.masterBusIn = null;
      this.sinkStreamDest = null;
      this.init();
      if (prevDev && prevDev !== 'default') {
        void this.setOutputDevice(prevDev);
      }
    }
  }

  private customPickedDevices: Map<string, AudioOutputDeviceInfo> = new Map();

  public async listAudioOutputDevices(requestLabels: boolean = false): Promise<AudioDeviceDiscoveryResult> {
    const isIframe = typeof window !== 'undefined' && window.self !== window.top;
    const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    const sinkSupported =
      (typeof AudioContext !== 'undefined' && 'setSinkId' in AudioContext.prototype) ||
      (typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype);

    const docAny = typeof document !== 'undefined' ? (document as any) : null;
    const policyApi = docAny?.permissionsPolicy || docAny?.featurePolicy;
    let speakerPolicyAllowed = true;
    let micPolicyAllowed = true;
    try {
      if (policyApi && typeof policyApi.allowsFeature === 'function') {
        speakerPolicyAllowed = policyApi.allowsFeature('speaker-selection') !== false;
        micPolicyAllowed = policyApi.allowsFeature('microphone') !== false;
      }
    } catch { /* ignore */ }

    const nativePickerSupported = Boolean(
      mediaDevices &&
      typeof (mediaDevices as any).selectAudioOutput === 'function' &&
      speakerPolicyAllowed
    );

    if (!mediaDevices || !mediaDevices.enumerateDevices) {
      return {
        devices: Array.from(this.customPickedDevices.values()),
        sinkSupported,
        needsPermission: false,
        isIframe,
        nativePickerSupported,
        noMicrophoneFound: false,
        policyBlocked: isIframe && !speakerPolicyAllowed && !micPolicyAllowed,
      };
    }

    let permissionError: string | undefined;
    let noMicrophoneFound = false;
    let policyBlocked = false;

    if (requestLabels) {
      try {
        if (mediaDevices.getUserMedia) {
          const stream = await mediaDevices.getUserMedia({ audio: true });
          stream.getTracks().forEach(t => t.stop());
        }
      } catch (err: any) {
        const errName = err?.name || '';
        const errMsg = String(err?.message || '');
        if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
          noMicrophoneFound = true;
          permissionError = 'На овој PC не е пронајден микрофон (Input уред), па прелистувачот не ги отклучува имињата преку getUserMedia. Користете „Избери од PC“ или отворете во нов таб.';
        } else if (errName === 'NotAllowedError' || errName === 'SecurityError' || /policy|permission/i.test(errMsg)) {
          policyBlocked = isIframe;
          permissionError = isIframe
            ? 'Вградениот преглед (iframe) ги блокира хардверските аудио драјвери од PC. Отворете ја апликацијата во нов таб.'
            : 'Прелистувачот ја одби дозволата за аудио уреди. Кликнете на иконата за дозволи во адресната лента и дозволете Audio/Microphone.';
        } else {
          permissionError = errMsg || 'Прелистувачот ја одби дозволата за аудио уреди.';
        }
      }
    }

    const all = await mediaDevices.enumerateDevices();
    const outputs = all.filter(d => d.kind === 'audiooutput');
    const needsPermission = outputs.length === 0 || outputs.every(d => !d.label);

    const devMap = new Map<string, AudioOutputDeviceInfo>();
    outputs.forEach((d, idx) => {
      const id = d.deviceId || 'default';
      const label =
        d.label ||
        (id === 'default'
          ? 'Системски стандарден драјвер (Default)'
          : `Аудио излез #${idx + 1}`);
      const existing = devMap.get(id);
      if (!existing || (!existing.label && d.label)) {
        devMap.set(id, {
          deviceId: id,
          label,
          kind: 'audiooutput',
          isDefault: id === 'default',
        });
      }
    });

    // Keep any device selected via native selectAudioOutput() visible in dropdown & cards
    this.customPickedDevices.forEach((customDev, id) => {
      if (!devMap.has(id)) {
        devMap.set(id, customDev);
      } else if (customDev.label && devMap.get(id)!.label.startsWith('Аудио излез #')) {
        devMap.set(id, { ...devMap.get(id)!, label: customDev.label, isNativePicked: true });
      }
    });

    const devices = Array.from(devMap.values());
    if (isIframe && !speakerPolicyAllowed && needsPermission) {
      policyBlocked = true;
    }

    return {
      devices,
      sinkSupported,
      needsPermission,
      isIframe,
      nativePickerSupported,
      noMicrophoneFound,
      policyBlocked,
      permissionError,
    };
  }

  public async pickNativeAudioOutput(): Promise<{ ok: boolean; deviceId?: string; label?: string; message: string }> {
    const mediaDevices = typeof navigator !== 'undefined' ? (navigator.mediaDevices as any) : null;
    if (!mediaDevices || typeof mediaDevices.selectAudioOutput !== 'function') {
      return { ok: false, message: 'selectAudioOutput() не е поддржано во овој прелистувач/прозорец.' };
    }
    try {
      const picked = await mediaDevices.selectAudioOutput();
      if (picked?.deviceId !== undefined) {
        const devId = picked.deviceId || 'default';
        const label = picked.label || (devId === 'default' ? DEFAULT_AUDIO_SETTINGS.deviceLabel : 'Избран уред од PC');
        if (devId !== 'default') {
          this.customPickedDevices.set(devId, {
            deviceId: devId,
            label,
            kind: 'audiooutput',
            isNativePicked: true,
          });
        }
        const res = await this.setOutputDevice(devId, label);
        return {
          ok: res.ok,
          deviceId: devId,
          label,
          message: res.message,
        };
      }
      return { ok: false, message: 'Не е избран аудио уред.' };
    } catch (err: any) {
      const isIframe = typeof window !== 'undefined' && window.self !== window.top;
      return {
        ok: false,
        message: isIframe
          ? 'Вградениот преглед го блокира изборот на PC звучна картичка (iframe speaker-selection). Отворете во нов таб.'
          : err?.message || 'Изборот на уред од PC беше откажан или одбиен.',
      };
    }
  }

  public async setOutputDevice(
    deviceId: string,
    explicitLabel?: string
  ): Promise<{ ok: boolean; method: 'ctx' | 'element' | 'default'; message: string }> {
    await this.ensureRunning();
    if (!this.ctx) {
      return { ok: false, method: 'default', message: 'AudioContext не е иницијализиран.' };
    }

    // Default system driver: always route cleanly directly to ctx.destination
    if (!deviceId || deviceId === 'default') {
      this.audioSettings.deviceId = 'default';
      this.audioSettings.deviceLabel = explicitLabel || DEFAULT_AUDIO_SETTINGS.deviceLabel;
      this.ensureDefaultConnected();
      const ctxAny = this.ctx as any;
      if (typeof ctxAny.setSinkId === 'function') {
        try { await ctxAny.setSinkId(''); } catch { /* ignore */ }
      }
      return { ok: true, method: 'ctx', message: 'Активен е системскиот стандарден аудио драјвер.' };
    }

    const ctxAny = this.ctx as any;
    if (typeof ctxAny.setSinkId === 'function') {
      try {
        this.ensureDefaultConnected();
        await ctxAny.setSinkId(deviceId);
        this.audioSettings.deviceId = deviceId;
        if (explicitLabel) this.audioSettings.deviceLabel = explicitLabel;
        return { ok: true, method: 'ctx', message: 'Аудио драјверот е успешно сменет.' };
      } catch {
        // Fallback to <audio> element routing if ctx.setSinkId failed
        return await this.routeViaAudioElement(deviceId, explicitLabel);
      }
    }

    return await this.routeViaAudioElement(deviceId, explicitLabel);
  }

  private async routeViaAudioElement(
    deviceId: string,
    explicitLabel?: string
  ): Promise<{ ok: boolean; method: 'element' | 'default'; message: string }> {
    if (!this.ctx || !this.masterOutGain) {
      return { ok: false, method: 'default', message: 'Master bus не е спремен.' };
    }
    if (!this.sinkStreamDest) {
      this.sinkStreamDest = this.ctx.createMediaStreamDestination();
    }
    if (!this.sinkAudioEl) {
      this.sinkAudioEl = document.createElement('audio');
      this.sinkAudioEl.autoplay = true;
      this.sinkAudioEl.srcObject = this.sinkStreamDest.stream;
    }

    const audioAny = this.sinkAudioEl as any;
    if (typeof audioAny.setSinkId !== 'function') {
      this.ensureDefaultConnected();
      return { ok: false, method: 'default', message: 'Овој прелистувач користи стандарден системски аудио излез.' };
    }

    try {
      // Test sink change + playback BEFORE disconnecting ctx.destination so sound never dies!
      await audioAny.setSinkId(deviceId);
      this.masterOutGain.disconnect();
      this.masterOutGain.connect(this.sinkStreamDest);
      await this.sinkAudioEl.play();
      this.audioSettings.deviceId = deviceId;
      if (explicitLabel) this.audioSettings.deviceLabel = explicitLabel;
      return { ok: true, method: 'element', message: 'Аудио излезот е пренасочен преку избраниот драјвер.' };
    } catch {
      // Always restore default ctx.destination so audio remains audible!
      this.audioSettings.deviceId = 'default';
      this.audioSettings.deviceLabel = DEFAULT_AUDIO_SETTINGS.deviceLabel;
      this.ensureDefaultConnected();
      return {
        ok: false,
        method: 'default',
        message: 'Вградениот преглед го блокира менувањето на драјвер — звукот продолжува на стандардниот излез (отворете во нов таб за директен драјвер).',
      };
    }
  }

  public getEngineDiagnostics(): {
    sampleRate: number;
    baseLatencyMs: number;
    state: string;
    sinkSupported: boolean;
    activeSinkId: string;
  } {
    const sinkSupported =
      (typeof AudioContext !== 'undefined' && 'setSinkId' in AudioContext.prototype) ||
      (typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype);
    const rawSink = this.ctx ? (this.ctx as any).sinkId : '';
    const activeSinkId =
      typeof rawSink === 'string'
        ? rawSink || this.audioSettings.deviceId || 'default'
        : this.audioSettings.deviceId || 'default';
    return {
      sampleRate: this.ctx?.sampleRate || 48000,
      baseLatencyMs: this.ctx && typeof (this.ctx as any).baseLatency === 'number'
        ? Math.round((this.ctx as any).baseLatency * 1000)
        : 10,
      state: this.ctx?.state || 'ready',
      sinkSupported,
      activeSinkId,
    };
  }

  public async playDriverTestSound(): Promise<boolean> {
    const running = await this.ensureRunning();
    if (!this.ctx) return false;
    const now = this.ctx.currentTime + 0.02;
    this.playKick(now);
    this.playSnare(now + 0.18);
    this.playKick(now + 0.36);
    this.playAccordionVoice(now + 0.02, 261.63, 0.35);
    this.playAccordionVoice(now + 0.18, 329.63, 0.35);
    this.playAccordionVoice(now + 0.34, 392.00, 0.45);
    return running;
  }

  public setDrumKit(kit: DrumKitId) {
    this.drumKit = kit;
  }

  public getDrumKit(): DrumKitId {
    return this.drumKit;
  }

  public getIsPlaying(): boolean {
    return this.isPlaying;
  }

  public getAuditionMeta(): FullStyleAuditionMeta | null {
    return this.auditionMeta;
  }

  public setTempo(newTempo: number) {
    this.tempo = Math.max(40, Math.min(260, newTempo));
    if (this.auditionMeta) {
      this.auditionMeta = { ...this.auditionMeta, tempo: this.tempo };
    }
    if (this.isPlaying) {
      this.restartLoop();
    }
  }

  public getTempo() {
    return this.tempo;
  }

  public setMicrotuning(offsets: { [note: number]: number }) {
    this.microtuning = offsets;
  }

  public setVolumes(master: number, style: number, keyboard: number) {
    this.masterVolume = master;
    this.styleVolume = style;
    this.keyboardVolume = keyboard;
  }

  public setTrackMute(track: string, muted: boolean) {
    this.isMuted[track] = muted;
  }

  public getTrackMutes(): { [track: string]: boolean } {
    return { ...this.isMuted };
  }

  public setCurrentChord(chord: string) {
    this.currentChord = chord;
  }

  public setAuditionSection(section: string) {
    this.activeSection = section;
    this.currentStep = 0;
    this.currentBar = 0;
    if (this.auditionMeta) {
      this.auditionMeta = { ...this.auditionMeta, section };
    }
  }

  public setStyle(style: any) {
    this.currentStyle = style;
    if (style && style.tempo) {
      this.tempo = style.tempo;
    }
  }

  public setOnStep(cb: (step: number) => void) {
    this.onStepCallback = cb;
  }

  public setOnStepDetailed(cb: ((step: number, stepsPerBar: number, activeChannels: number[]) => void) | undefined) {
    this.onStepDetailedCallback = cb;
  }

  // Classify a sample name into its musical track role
  private classifySampleRole(name: string): SampleRole {
    const s = name.toLowerCase();
    if (/kick|tapan|goc|surdo|bd\b|bassdr|dum/.test(s)) return 'kick';
    if (/snare|sd\b|rim|sak|tek/.test(s)) return 'snare';
    if (/hat|hh\b|hihat|cym|crash|ride|zil/.test(s)) return 'hihat';
    if (/darb|tarab|def|perc|conga|bongo|doum|tamb|shaker|clap/.test(s)) return 'perc';
    if (/bass|bas\b|slap|fret|sub/.test(s)) return 'bass';
    if (/acc|harm|braj|klar|clar|zurna|kaval|lead|sax|trub|trumpet|flute/.test(s)) return 'acc1';
    if (/str|viol|pad|choir|cello/.test(s)) return 'acc2';
    if (/git|guit|oud|bouz|kanun|piano|org|rhod|clav/.test(s)) return 'acc3';
    return 'general';
  }

  // Decode signed 16-bit PCM array with automatic BE vs LE smoothness detection
  private decodeRawInt16Pcm(
    bytes: Uint8Array,
    startOffset: number,
    byteLength: number,
    sampleRate: number,
    channels: number,
    maxDurationSec: number = 2.5
  ): AudioBuffer | null {
    if (!this.ctx) return null;
    const availBytes = Math.min(byteLength, bytes.length - startOffset);
    const frameBytes = 2 * channels;
    const maxSamples = Math.floor(sampleRate * maxDurationSec);
    const totalFrames = Math.min(maxSamples, Math.floor(availBytes / frameBytes));
    if (totalFrames < 320) return null;

    const view = new DataView(bytes.buffer, bytes.byteOffset + startOffset, totalFrames * frameBytes);

    // Measure sample-to-sample smoothness in LE vs BE on up to 2048 frames
    const probeLen = Math.min(totalFrames, 2048);
    let diffLE = 0;
    let diffBE = 0;
    let energyLE = 0;
    let energyBE = 0;
    let prevLE = view.getInt16(0, true) / 32768;
    let prevBE = view.getInt16(0, false) / 32768;

    for (let i = 1; i < probeLen; i++) {
      const off = i * frameBytes;
      const sLE = view.getInt16(off, true) / 32768;
      const sBE = view.getInt16(off, false) / 32768;
      diffLE += Math.abs(sLE - prevLE);
      diffBE += Math.abs(sBE - prevBE);
      energyLE += Math.abs(sLE);
      energyBE += Math.abs(sBE);
      prevLE = sLE;
      prevBE = sBE;
    }

    const roughLE = energyLE > 0.001 ? diffLE / energyLE : 99;
    const roughBE = energyBE > 0.001 ? diffBE / energyBE : 99;
    const useLittleEndian = roughLE <= roughBE;
    const bestRough = Math.min(roughLE, roughBE);

    // Reject pure noise / unreadable encrypted blocks so we don't blast harsh static
    if (bestRough > 1.25 || (energyLE < 0.01 && energyBE < 0.01)) {
      return null;
    }

    const audioBuf = this.ctx.createBuffer(channels, totalFrames, sampleRate);
    let maxPeak = 0;
    let firstNonSilent = totalFrames;
    let lastNonSilent = 0;

    for (let ch = 0; ch < channels; ch++) {
      const chData = audioBuf.getChannelData(ch);
      for (let i = 0; i < totalFrames; i++) {
        const val = view.getInt16((i * channels + ch) * 2, useLittleEndian) / 32768;
        chData[i] = val;
        const abs = Math.abs(val);
        if (abs > maxPeak) maxPeak = abs;
        if (abs > 0.006) {
          if (i < firstNonSilent) firstNonSilent = i;
          if (i > lastNonSilent) lastNonSilent = i;
        }
      }
    }

    if (maxPeak < 0.008 || lastNonSilent <= firstNonSilent + 160) return null;

    // Trim silence and normalize cleanly with fade-in/fade-out
    const trimmedLen = Math.min(totalFrames - firstNonSilent, Math.max(400, lastNonSilent - firstNonSilent + 64));
    const cleanBuf = this.ctx.createBuffer(channels, trimmedLen, sampleRate);
    const normGain = Math.min(3.5, 0.85 / maxPeak);
    const fadeInSamples = Math.min(96, Math.floor(trimmedLen * 0.05));
    const fadeOutSamples = Math.min(256, Math.floor(trimmedLen * 0.12));

    for (let ch = 0; ch < channels; ch++) {
      const src = audioBuf.getChannelData(ch);
      const dst = cleanBuf.getChannelData(ch);
      for (let i = 0; i < trimmedLen; i++) {
        let s = src[firstNonSilent + i] * normGain;
        if (i < fadeInSamples) s *= i / fadeInSamples;
        if (i > trimmedLen - fadeOutSamples) s *= (trimmedLen - i) / fadeOutSamples;
        dst[i] = Math.max(-0.98, Math.min(0.98, s));
      }
    }

    return cleanBuf;
  }

  // Decode a Korg .KSF, .PCM bank, or .WAV SoundFileEntry into one or more playable AudioBuffers
  public async decodeSampleEntry(entry: SoundFileEntry): Promise<DecodedSampleSlot[]> {
    this.init();
    if (!this.ctx) return [];
    const cacheKey = `${entry.id}_${entry.fileName}_${entry.fileSize}`;
    const existing = this.decodedCache.get(cacheKey);
    if (existing) return existing;

    const results: DecodedSampleSlot[] = [];

    // Read full buffer if small, or up to 6 MB slice from File reference for huge .PCM banks
    let workBuf = entry.buffer;
    if (entry.fileRef && entry.buffer.byteLength <= 65536 && entry.fileSize > 65536) {
      try {
        const readCap = Math.min(entry.fileSize, 6 * 1024 * 1024);
        workBuf = await entry.fileRef.slice(0, readCap).arrayBuffer();
      } catch {
        workBuf = entry.buffer;
      }
    }

    const bytes = new Uint8Array(workBuf);
    if (bytes.length < 128) {
      this.decodedCache.set(cacheKey, results);
      return results;
    }

    // 1. Native RIFF WAVE check
    if (
      bytes.length >= 44 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46
    ) {
      try {
        const audioBuf = await this.ctx.decodeAudioData(workBuf.slice(0));
        results.push({
          id: entry.id,
          name: entry.name,
          role: this.classifySampleRole(entry.name),
          buffer: audioBuf,
          sampleRate: audioBuf.sampleRate,
          durationSec: audioBuf.duration,
          rootMidi: 60,
        });
        this.decodedCache.set(cacheKey, results);
        return results;
      } catch {
        // Fallback to raw scanner below
      }
    }

    const view = new DataView(workBuf);

    // 2. Scan for Korg SMP1 / DATA / SMD1 chunks (works inside both .KSF and packed .PCM banks!)
    let currentRate = 44100;
    let currentChannels = 1;
    let currentLabel = entry.name;

    for (let i = 0; i < bytes.length - 16 && results.length < 18; i++) {
      const tag = String.fromCharCode(bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]);

      if (tag === 'SMP1' && i + 28 < bytes.length) {
        const srBE = view.getUint32(i + 12, false);
        const srLE = view.getUint32(i + 12, true);
        if (srBE >= 8000 && srBE <= 96000) currentRate = srBE;
        else if (srLE >= 8000 && srLE <= 96000) currentRate = srLE;

        // Try reading embedded sample name inside SMP1 chunk
        const nameBytes = bytes.slice(i + 8, Math.min(bytes.length, i + 40));
        const rawTxt = new TextDecoder('latin1').decode(nameBytes).replace(/[^\x20-\x7E]/g, ' ').trim();
        if (rawTxt.length >= 3 && /[A-Za-z]/.test(rawTxt)) {
          currentLabel = rawTxt.split(/\s{2,}/)[0].slice(0, 24);
        }
      }

      if ((tag === 'DATA' || tag === 'SMD1') && i + 16 < bytes.length) {
        const lenBE = view.getUint32(i + 4, false);
        const lenLE = view.getUint32(i + 4, true);
        const chunkLen =
          lenBE >= 400 && lenBE <= bytes.length - i
            ? lenBE
            : lenLE >= 400 && lenLE <= bytes.length - i
              ? lenLE
              : Math.min(bytes.length - (i + 8), 220500);

        const audioBuf = this.decodeRawInt16Pcm(bytes, i + 8, chunkLen, currentRate, currentChannels, 2.2);
        if (audioBuf) {
          const label = results.length === 0 ? currentLabel : `${currentLabel}_${results.length + 1}`;
          results.push({
            id: `${entry.id}_${results.length}`,
            name: label,
            role: this.classifySampleRole(label),
            buffer: audioBuf,
            sampleRate: audioBuf.sampleRate,
            durationSec: audioBuf.duration,
            rootMidi: 60,
          });
          i += Math.max(8, Math.min(chunkLen, bytes.length - i - 1));
          currentLabel = entry.name;
        }
      }
    }

    // 3. Raw fallback for headerless Korg .PCM / .KSF blobs (slice bursts across the file)
    if (results.length === 0 && !entry.fileName.toUpperCase().endsWith('.KMP') && !entry.fileName.toUpperCase().endsWith('.PCG')) {
      const headerSkip = bytes.length > 1024 ? 512 : 64;
      const chunkBytes = Math.min(131072, bytes.length - headerSkip);
      const stride = Math.max(chunkBytes, Math.floor((bytes.length - headerSkip) / 8));

      for (let off = headerSkip; off + 2048 < bytes.length && results.length < 8; off += stride) {
        const audioBuf = this.decodeRawInt16Pcm(bytes, off, chunkBytes, 44100, 1, 1.4);
        if (audioBuf) {
          const idx = results.length;
          const slotName = idx === 0 ? entry.name : `${entry.name} #${idx + 1}`;
          const fallbackRoles: SampleRole[] = ['kick', 'snare', 'perc', 'bass', 'acc1', 'acc2', 'hihat', 'acc3'];
          const inferredRole = this.classifySampleRole(entry.name);
          results.push({
            id: `${entry.id}_raw_${idx}`,
            name: slotName,
            role: inferredRole === 'general' ? fallbackRoles[idx % fallbackRoles.length] : inferredRole,
            buffer: audioBuf,
            sampleRate: audioBuf.sampleRate,
            durationSec: audioBuf.duration,
            rootMidi: 60,
          });
        }
      }
    }

    this.decodedCache.set(cacheKey, results);
    return results;
  }

  // Preview a single original sample file directly (for Sample Manager & Samples Tab)
  public async previewSingleSample(entry: SoundFileEntry): Promise<{ ok: boolean; durationSec: number; sampleRate: number }> {
    await this.ensureRunning();
    if (!this.ctx) return { ok: false, durationSec: 0, sampleRate: 44100 };

    if (this.activePreviewSource) {
      try { this.activePreviewSource.stop(); } catch { /* ignore */ }
      this.activePreviewSource = null;
    }

    const slots = await this.decodeSampleEntry(entry);
    if (slots.length === 0) return { ok: false, durationSec: 0, sampleRate: 44100 };

    await this.ensureRunning();
    const slot = slots[0];
    const src = this.ctx.createBufferSource();
    src.buffer = slot.buffer;
    const gain = this.ctx.createGain();
    gain.gain.value = this.masterVolume * 0.9;
    src.connect(gain);
    gain.connect(this.getOutputNode());
    src.start(this.ctx.currentTime);
    this.activePreviewSource = src;

    return { ok: true, durationSec: slot.durationSec, sampleRate: slot.sampleRate };
  }

  // Start full style audition using REAL parsed MIDI/groove + decoded ORIGINAL SET samples
  public async startFullStyle(options: {
    style: StyleFileEntry;
    origin: 'SET 1' | 'SET 2';
    bundle: ResolvedStyleBundle;
    allSetSounds: SoundFileEntry[];
    section?: string;
    chord?: string;
  }): Promise<FullStyleAuditionMeta> {
    await this.ensureRunning();
    this.stopStyle();

    const { style, origin, bundle, allSetSounds, section, chord } = options;
    this.currentStyle = style;
    this.tempo = style.tempo || 126;
    if (chord) this.currentChord = chord;
    this.activeSection = section || 'Var 1';
    this.stepsPerBar = getStepsPerBarForTimeSig(style.timeSignature);

    // 1. Parse real SMF / MTrk MIDI pattern from the .STY buffer (require dense multi-channel notes to avoid silent sparse blocks)
    const seq = extractStyleSequence(style);
    const distinctChannels = new Set(seq.allNotes.map(n => n.channel)).size;
    if (seq.hasRealMidi && seq.allNotes.length >= 12 && distinctChannels >= 2) {
      this.activeSequence = seq;
      this.stepsPerBar = seq.stepsPerBar;
      if (!seq.barsBySection[this.activeSection]) {
        const firstAvailable = Object.keys(seq.barsBySection)[0];
        if (firstAvailable && !section) this.activeSection = firstAvailable;
      }
    } else {
      this.activeSequence = null;
    }

    // 2. Gather & decode original set samples (bundle.samples prioritized + remaining set PCM/KSF samples)
    const emptyRoles: { [role in SampleRole]: DecodedSampleSlot[] } = {
      kick: [],
      snare: [],
      hihat: [],
      perc: [],
      bass: [],
      acc1: [],
      acc2: [],
      acc3: [],
      general: [],
    };
    this.roleSamples = emptyRoles;

    const candidateEntries: SoundFileEntry[] = [];
    const seenIds = new Set<string>();
    const addCandidate = (s: SoundFileEntry) => {
      if (s.type === 'PCG Sound Bank') return;
      if (!seenIds.has(s.id)) {
        seenIds.add(s.id);
        candidateEntries.push(s);
      }
    };

    bundle.samples.forEach(addCandidate);
    allSetSounds.forEach(addCandidate);

    const decodedNames: string[] = [];
    // Decode up to 24 candidate sample files for zero-lag instant start
    for (const entry of candidateEntries.slice(0, 24)) {
      const slots = await this.decodeSampleEntry(entry);
      for (const slot of slots) {
        this.roleSamples[slot.role].push(slot);
        decodedNames.push(slot.name);
      }
      if (decodedNames.length >= 36) break;
    }

    // Auto-select appropriate drum kit character based on style name / time sig if synth layer assists
    const lowerName = style.name.toLowerCase();
    if (/cocek|orient|tursk|turk|arab|tall/.test(lowerName) || style.timeSignature === '9/8') {
      this.drumKit = 'oriental_darbuka';
    } else if (/oro|maced|maked|7\/8|narod|balkan|kolo|vlas/.test(lowerName) || style.timeSignature === '7/8') {
      this.drumKit = 'balkan_tapan';
    } else if (/pop|dance|house|edm|turbo/.test(lowerName)) {
      this.drumKit = 'pop_turbo';
    } else if (/rumba|gypsy|cigan/.test(lowerName)) {
      this.drumKit = 'gypsy_perc';
    } else {
      this.drumKit = 'balkan_tapan';
    }

    const trackAssignments: { [k: string]: string } = {
      Drums: this.roleSamples.kick[0]?.name || this.roleSamples.general[0]?.name || `Korg ${this.drumKit}`,
      Perc: this.roleSamples.perc[0]?.name || this.roleSamples.snare[0]?.name || 'Darbuka/Def Sample',
      Bass: this.roleSamples.bass[0]?.name || 'Pa Bass Layer',
      'Acc 1': this.roleSamples.acc1[0]?.name || this.roleSamples.general[1]?.name || 'Accordion/Lead',
      'Acc 2': this.roleSamples.acc2[0]?.name || 'Strings/Pad',
      'Acc 3': this.roleSamples.acc3[0]?.name || 'Guitar/Bouzouki',
    };

    this.auditionMeta = {
      styleId: style.id,
      styleName: style.name,
      origin,
      section: this.activeSection,
      hasRealMidi: Boolean(this.activeSequence?.hasRealMidi),
      loadedOriginalSamples: Array.from(new Set(decodedNames)),
      activeSampleCount: decodedNames.length,
      stepsPerBar: this.stepsPerBar,
      timeSignature: style.timeSignature || '4/4',
      tempo: this.tempo,
      trackAssignments,
    };

    this.isPlaying = true;
    this.currentStep = 0;
    this.currentBar = 0;
    this.restartLoop();

    return this.auditionMeta;
  }

  // Backward-compatible DrumLab start
  public startStyle(style: any) {
    this.init();
    this.currentStyle = style || {
      name: 'Balkan 7/8 Oro',
      timeSignature: '7/8',
      tempo: 132,
    };
    this.activeSequence = null;
    this.auditionMeta = null;
    this.stepsPerBar = getStepsPerBarForTimeSig(this.currentStyle.timeSignature || '4/4');
    if (this.currentStyle.tempo) {
      this.tempo = this.currentStyle.tempo;
    }
    this.isPlaying = true;
    this.currentStep = 0;
    this.currentBar = 0;
    this.restartLoop();
  }

  public stopStyle() {
    this.isPlaying = false;
    if (this.timerId) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    if (this.activePreviewSource) {
      try { this.activePreviewSource.stop(); } catch { /* ignore */ }
      this.activePreviewSource = null;
    }
    this.currentStep = 0;
    this.currentBar = 0;
    if (this.onStepCallback) {
      this.onStepCallback(0);
    }
    if (this.onStepDetailedCallback) {
      this.onStepDetailedCallback(0, this.stepsPerBar, []);
    }
  }

  public previewDrumKey(midiNote: number, kit?: DrumKitId) {
    this.init();
    if (!this.ctx) return;
    const prevKit = this.drumKit;
    if (kit) this.drumKit = kit;
    const now = this.ctx.currentTime;
    const mod = midiNote % 12;
    if (midiNote <= 37 || mod === 0) {
      this.playKick(now);
    } else if (midiNote <= 41 || mod === 2 || mod === 4) {
      this.playSnare(now);
    } else if (midiNote === 42 || midiNote === 44 || midiNote === 46 || mod === 6 || mod === 10) {
      this.playHiHat(now, midiNote === 46 ? 0.55 : 0.3);
    } else {
      this.playPercussion(now, 240 + (midiNote - 36) * 9);
    }
    this.drumKit = prevKit;
  }

  private restartLoop() {
    if (this.timerId) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    const interval = (60 / this.tempo) * 1000 / 4;
    this.timerId = window.setInterval(() => {
      if (!this.isPlaying) return;
      const activeChannels = this.playStep(this.currentStep, this.currentBar);
      if (this.onStepCallback) {
        this.onStepCallback(this.currentStep);
      }
      if (this.onStepDetailedCallback) {
        this.onStepDetailedCallback(this.currentStep, this.stepsPerBar, activeChannels);
      }
      this.currentStep++;
      if (this.currentStep >= this.stepsPerBar) {
        this.currentStep = 0;
        this.currentBar++;
      }
    }, interval);
  }

  // Trigger a real decoded original sample AudioBuffer at given pitch & gain
  private triggerSampleBuffer(
    slot: DecodedSampleSlot,
    time: number,
    volume: number,
    midiNote?: number,
    maxDurSec?: number
  ) {
    if (!this.ctx) return;
    const src = this.ctx.createBufferSource();
    src.buffer = slot.buffer;

    if (midiNote !== undefined) {
      const microOffset = this.microtuning[midiNote % 12] || 0;
      const semitones = midiNote - slot.rootMidi + microOffset / 100;
      const rate = Math.pow(2, semitones / 12);
      src.playbackRate.setValueAtTime(Math.max(0.35, Math.min(2.6, rate)), time);
    }

    const roleMult =
      slot.role === 'kick' || slot.role === 'snare' || slot.role === 'hihat' || slot.role === 'perc'
        ? this.drumsGain
        : this.bassSampleGain;
    const scaledVol = Math.max(0.01, Math.min(1.4, volume * roleMult));

    const gain = this.ctx.createGain();
    const dur = Math.min(maxDurSec ?? slot.durationSec, slot.durationSec);
    gain.gain.setValueAtTime(0.001, time);
    gain.gain.linearRampToValueAtTime(scaledVol, time + 0.005);
    gain.gain.setValueAtTime(scaledVol, time + Math.max(0.01, dur - 0.03));
    gain.gain.exponentialRampToValueAtTime(0.001, time + Math.max(0.02, dur));

    src.connect(gain);
    gain.connect(this.getOutputNode());
    src.start(time);
    src.stop(time + dur + 0.02);
  }

  private pickSample(role: SampleRole, indexHint: number = 0): DecodedSampleSlot | null {
    const list = this.roleSamples[role];
    if (list && list.length > 0) return list[indexHint % list.length];
    if (this.roleSamples.general.length > 0) {
      return this.roleSamples.general[indexHint % this.roleSamples.general.length];
    }
    return null;
  }

  private playStep(step: number, bar: number): number[] {
    if (!this.ctx) return [];
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    const now = this.ctx.currentTime;
    const activeChannels: number[] = [];

    // CASE A: Real extracted MIDI notes from .STY MTrk chunks
    if (this.activeSequence?.hasRealMidi) {
      const secNotes =
        this.activeSequence.barsBySection[this.activeSection] ||
        Object.values(this.activeSequence.barsBySection)[0] ||
        this.activeSequence.allNotes;

      if (secNotes && secNotes.length > 0) {
        const populatedBars = Array.from(new Set(secNotes.map(n => n.bar))).sort((a, b) => a - b);
        const targetBar = populatedBars[bar % populatedBars.length];
        const barNotes = secNotes.filter(n => n.bar === targetBar);
        const stepNotes: StyleNoteEvent[] = barNotes.filter(n => n.step === step);

        if (barNotes.length >= 3) {
          const chordShift = this.getChordSemitoneOffset(this.currentChord);
          for (const ev of stepNotes) {
            const velNorm = Math.max(0.25, ev.velocity / 127);

            // Ch 10: Drums
            if (ev.channel === 10 && !this.isMuted.drums) {
              activeChannels.push(10);
              if (ev.note <= 37) {
                const smp = this.pickSample('kick', ev.note);
                if (smp) this.triggerSampleBuffer(smp, now, this.masterVolume * this.styleVolume * velNorm * 0.9, undefined, 0.35);
                else this.playKick(now);
              } else if (ev.note <= 41) {
                const smp = this.pickSample('snare', ev.note);
                if (smp) this.triggerSampleBuffer(smp, now, this.masterVolume * this.styleVolume * velNorm * 0.75, undefined, 0.25);
                else this.playSnare(now);
              } else if (ev.note === 42 || ev.note === 44 || ev.note === 46) {
                const smp = this.pickSample('hihat', ev.note);
                if (smp) this.triggerSampleBuffer(smp, now, this.masterVolume * this.styleVolume * velNorm * 0.55, undefined, 0.14);
                else this.playHiHat(now, velNorm * 0.35);
              } else {
                const smp = this.pickSample('perc', ev.note);
                if (smp) this.triggerSampleBuffer(smp, now, this.masterVolume * this.styleVolume * velNorm * 0.7, undefined, 0.22);
                else this.playPercussion(now, 250 + (ev.note % 16) * 18);
              }
            }
            // Ch 11: Percussion
            else if (ev.channel === 11 && !this.isMuted.perc) {
              activeChannels.push(11);
              const smp = this.pickSample('perc', ev.note) || this.pickSample('snare', ev.note);
              if (smp) {
                this.triggerSampleBuffer(smp, now, this.masterVolume * this.styleVolume * velNorm * 0.75, undefined, 0.25);
              } else {
                this.playPercussion(now, 260 + (ev.note % 16) * 20);
              }
            }
            // Ch 9: Bass
            else if (ev.channel === 9 && !this.isMuted.bass) {
              activeChannels.push(9);
              const shiftedMidi = Math.max(28, Math.min(60, ev.note + chordShift));
              const smp = this.roleSamples.bass[0];
              if (smp) {
                this.triggerSampleBuffer(smp, now, this.masterVolume * this.styleVolume * velNorm * 0.85, shiftedMidi + 12, 0.45);
              } else {
                this.playBass(now, this.midiToFreq(shiftedMidi));
              }
            }
            // Ch 12..16 or fallback Ch 1..8: Acc 1..5
            else {
              const accIdx = ev.channel >= 12 ? (ev.channel - 11) : ((ev.channel - 1) % 3) + 1;
              const muteKey = `acc${accIdx}`;
              if (!this.isMuted[muteKey]) {
                activeChannels.push(11 + accIdx);
                const shiftedMidi = Math.max(48, Math.min(96, ev.note + chordShift));
                const role: SampleRole = accIdx === 1 ? 'acc1' : accIdx === 2 ? 'acc2' : 'acc3';
                const smp = this.roleSamples[role][0] || this.roleSamples.acc1[0] || this.roleSamples.general[accIdx % Math.max(1, this.roleSamples.general.length)];
                if (smp) {
                  this.triggerSampleBuffer(smp, now, this.masterVolume * this.styleVolume * velNorm * 0.55, shiftedMidi, 0.38);
                } else {
                  const freq = this.midiToFreq(shiftedMidi);
                  if (accIdx === 2) this.playStringsVoice(now, freq, 0.35);
                  else this.playAccordionNote(now, freq, 0.28);
                }
              }
            }
          }
          // If this SMF bar had notes, return activeChannels (avoid double-playing Case B on same step)
          return activeChannels;
        }
      }
    }

    // CASE B: Korg Time-Signature & Variation Groove Engine driven by Original Decoded Samples
    const spb = this.stepsPerBar;
    const isVar1 = this.activeSection === 'Var 1';
    const isVar2 = this.activeSection === 'Var 2';
    const isVar3 = this.activeSection === 'Var 3';
    const isVar4 = this.activeSection === 'Var 4';
    const isIntro = this.activeSection.startsWith('Intro');
    const isFill = this.activeSection.startsWith('Fill') || this.activeSection === 'Break';
    const isEnding = this.activeSection.startsWith('Ending');

    const kickSteps =
      spb === 14 ? [0, 6, 10] : // 7/8 (3+2+2)
      spb === 18 ? [0, 4, 8, 12, 15] : // 9/8 (2+2+2+3)
      spb === 12 ? [0, 6] : // 6/8 or 3/4
      spb === 8 ? [0, 4] : // 2/4
      [0, 6, 10]; // 4/4 Balkan / Pop

    const snareSteps =
      spb === 14 ? (isFill ? [2, 4, 8, 12, 13] : [4, 12]) :
      spb === 18 ? (isFill ? [2, 6, 10, 14, 16, 17] : [6, 14]) :
      spb === 12 ? [4, 10] :
      isFill ? [4, 8, 12, 13, 14, 15] : [4, 12];

    const percSteps =
      spb === 14 ? [2, 6, 8, 10, 12] :
      spb === 18 ? [2, 4, 8, 10, 12, 16] :
      [2, 7, 11, 14];

    const bassSteps =
      spb === 14 ? [0, 6, 10] :
      spb === 18 ? [0, 4, 8, 12] :
      spb === 12 ? [0, 6] :
      [0, 4, 8, 12];

    const accSteps =
      isEnding && step > 4 ? [] :
      spb === 14 ? (isVar3 || isVar4 ? [0, 3, 6, 8, 10, 12] : [2, 6, 10]) :
      spb === 18 ? (isVar3 || isVar4 ? [0, 2, 4, 6, 8, 12, 15] : [2, 6, 10, 14]) :
      (isVar3 || isVar4 ? [0, 2, 6, 8, 10, 14] : [2, 6, 10, 14]);

    // 1. Drums
    if (!this.isMuted.drums) {
      if (kickSteps.includes(step)) {
        activeChannels.push(10);
        const smp = this.pickSample('kick', 0);
        if (smp) this.triggerSampleBuffer(smp, now, this.masterVolume * this.styleVolume * 0.9, undefined, 0.35);
        else this.playKick(now);
      }
      if (snareSteps.includes(step) && (!isIntro || step % 4 === 0)) {
        activeChannels.push(10);
        const smp = this.pickSample('snare', step);
        if (smp) this.triggerSampleBuffer(smp, now, this.masterVolume * this.styleVolume * 0.75, undefined, 0.25);
        else this.playSnare(now);
      }
      if (step % 2 === 0 && !isVar1) {
        const smp = this.pickSample('hihat', step);
        if (smp) this.triggerSampleBuffer(smp, now, this.masterVolume * this.styleVolume * 0.42, undefined, 0.14);
        else this.playHiHat(now, step % 4 === 0 ? 0.3 : 0.15);
      }
    }

    // 2. Percussion
    if (!this.isMuted.perc && percSteps.includes(step)) {
      activeChannels.push(11);
      const smp = this.pickSample('perc', step);
      if (smp) {
        this.triggerSampleBuffer(smp, now, this.masterVolume * this.styleVolume * 0.72, 60 + (step % 3) * 2, 0.22);
      } else {
        this.playPercussion(now, step % 4 === 2 ? 420 : 280);
      }
    }

    // 3. Bass
    if (!this.isMuted.bass && bassSteps.includes(step)) {
      activeChannels.push(9);
      const rootFreq = this.getChordRootFrequency(this.currentChord);
      const rootMidi = 36 + this.getChordSemitoneOffset(this.currentChord);
      const smp = this.roleSamples.bass[0];
      if (smp) {
        this.triggerSampleBuffer(smp, now, this.masterVolume * this.styleVolume * 0.85, rootMidi + (step === 0 ? 12 : 19), 0.42);
      } else {
        this.playBass(now, step === 0 ? rootFreq / 2 : (rootFreq / 2) * 1.498);
      }
    }

    // 4. Acc 1..3 (Harmony & Lead)
    if (accSteps.includes(step)) {
      const chordFreqs = this.getChordFrequencies(this.currentChord);
      const chordMidis = this.getChordMidiNotes(this.currentChord);

      if (!this.isMuted.acc1) {
        activeChannels.push(12);
        const accSmp = this.roleSamples.acc1[0] || this.roleSamples.general[0];
        if (accSmp) {
          chordMidis.slice(0, isVar4 ? 3 : 2).forEach(m => {
            this.triggerSampleBuffer(accSmp, now, this.masterVolume * this.styleVolume * 0.45, m, 0.28);
          });
        } else {
          chordFreqs.forEach((freq, idx) => {
            const detunedFreq = freq * Math.pow(2, (this.microtuning[idx % 12] || 0) / 1200);
            this.playAccordionNote(now, detunedFreq, 0.24);
          });
        }
      }

      if (!this.isMuted.acc2 && (isVar2 || isVar3 || isVar4) && step === 0) {
        activeChannels.push(13);
        const padSmp = this.roleSamples.acc2[0];
        if (padSmp) {
          this.triggerSampleBuffer(padSmp, now, this.masterVolume * this.styleVolume * 0.42, chordMidis[0] + 12, 0.65);
        } else {
          this.playStringsVoice(now, chordFreqs[0] * 2, 0.55);
        }
      }

      if (!this.isMuted.acc3 && (isVar3 || isVar4) && (step === 4 || step === 10)) {
        activeChannels.push(14);
        const leadSmp = this.roleSamples.acc3[0] || this.roleSamples.acc1[0];
        const melNote = chordMidis[(step + bar) % chordMidis.length] + 12;
        if (leadSmp) {
          this.triggerSampleBuffer(leadSmp, now, this.masterVolume * this.styleVolume * 0.48, melNote, 0.25);
        } else {
          this.playAccordionNote(now, this.midiToFreq(melNote), 0.22);
        }
      }
    }

    return activeChannels;
  }

  // Play a live keyboard note (PCM / Synth Instrument simulation)
  public playNote(midiNote: number, instrument: string = 'accordion') {
    this.init();
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const freq = this.midiToFreq(midiNote);

    if (instrument === 'accordion') {
      this.playAccordionVoice(now, freq, 1.2);
    } else if (instrument === 'piano') {
      this.playPianoVoice(now, freq, 1.5);
    } else if (instrument === 'strings') {
      this.playStringsVoice(now, freq, 2.0);
    } else if (instrument === 'brass') {
      this.playBrassVoice(now, freq, 1.0);
    } else {
      this.playSynthVoice(now, freq, 1.0);
    }
  }

  private midiToFreq(midi: number): number {
    const semitone = midi - 69;
    const noteInOctave = midi % 12;
    const microOffset = this.microtuning[noteInOctave] || 0;
    const standardFreq = 440 * Math.pow(2, semitone / 12);
    return standardFreq * Math.pow(2, microOffset / 1200);
  }

  private getChordSemitoneOffset(chord: string): number {
    const clean = chord.replace(/m(aj)?|7/g, '').toUpperCase();
    const map: { [k: string]: number } = {
      C: 0, 'C#': 1, D: 2, 'D#': 3, E: 4, F: 5,
      'F#': 6, G: 7, 'G#': 8, A: 9, 'A#': 10, B: 11,
    };
    return map[clean] ?? 0;
  }

  private getChordMidiNotes(chord: string): number[] {
    const root = 60 + this.getChordSemitoneOffset(chord);
    const isMin = chord.includes('m') && !chord.includes('maj');
    const is7 = chord.includes('7');
    const third = root + (isMin ? 3 : 4);
    const fifth = root + 7;
    return is7 ? [root, third, fifth, root + 10] : [root, third, fifth];
  }

  private getChordRootFrequency(chord: string): number {
    const clean = chord.replace(/m(aj)?|7/g, '').toUpperCase();
    const map: { [key: string]: number } = {
      C: 130.81, 'C#': 138.59, D: 146.83, 'D#': 155.56, E: 164.81,
      F: 174.61, 'F#': 185.00, G: 196.00, 'G#': 207.65, A: 220.00,
      'A#': 233.08, B: 246.94,
    };
    return map[clean] || 130.81;
  }

  private getChordFrequencies(chord: string): number[] {
    const root = this.getChordRootFrequency(chord);
    const isMin = chord.includes('m') && !chord.includes('maj');
    const is7 = chord.includes('7');
    const third = isMin ? root * Math.pow(2, 3 / 12) : root * Math.pow(2, 4 / 12);
    const fifth = root * Math.pow(2, 7 / 12);
    const seventh = is7 ? root * Math.pow(2, 10 / 12) : 0;
    return seventh > 0 ? [root, third, fifth, seventh] : [root, third, fifth];
  }

  // Kit-aware Synthesis fallback layers
  private playKick(time: number) {
    if (!this.ctx) return;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    const vol = this.masterVolume * this.styleVolume * this.drumsGain * 0.9;

    const kitStartFreq =
      this.drumKit === 'balkan_tapan' ? 125 :
      this.drumKit === 'oriental_darbuka' ? 185 :
      this.drumKit === 'pop_turbo' ? 170 :
      this.drumKit === 'gypsy_perc' ? 140 : 150;
    const kitEndFreq =
      this.drumKit === 'balkan_tapan' ? 42 :
      this.drumKit === 'oriental_darbuka' ? 68 : 32;
    const dur = this.drumKit === 'balkan_tapan' ? 0.24 : 0.15;

    osc.type = this.drumKit === 'balkan_tapan' ? 'triangle' : 'sine';
    osc.frequency.setValueAtTime(kitStartFreq, time);
    osc.frequency.exponentialRampToValueAtTime(kitEndFreq, time + dur * 0.85);

    gain.gain.setValueAtTime(vol, time);
    gain.gain.exponentialRampToValueAtTime(0.001, time + dur);

    osc.connect(gain);
    gain.connect(this.getOutputNode());

    osc.start(time);
    osc.stop(time + dur);
  }

  private playSnare(time: number) {
    if (!this.ctx) return;
    const dur = this.drumKit === 'pop_turbo' ? 0.14 : 0.1;
    const noiseBuffer = this.ctx.createBuffer(1, this.ctx.sampleRate * dur, this.ctx.sampleRate);
    const output = noiseBuffer.getChannelData(0);
    for (let i = 0; i < noiseBuffer.length; i++) {
      output[i] = Math.random() * 2 - 1;
    }

    const noise = this.ctx.createBufferSource();
    noise.buffer = noiseBuffer;

    const filter = this.ctx.createBiquadFilter();
    filter.type = this.drumKit === 'oriental_darbuka' ? 'bandpass' : 'highpass';
    filter.frequency.value =
      this.drumKit === 'balkan_tapan' ? 1100 :
      this.drumKit === 'oriental_darbuka' ? 1600 :
      this.drumKit === 'pop_turbo' ? 900 : 800;

    const gain = this.ctx.createGain();
    const vol = this.masterVolume * this.styleVolume * this.drumsGain * 0.6;
    gain.gain.setValueAtTime(vol, time);
    gain.gain.exponentialRampToValueAtTime(0.001, time + dur);

    noise.connect(filter);
    filter.connect(gain);
    gain.connect(this.getOutputNode());

    noise.start(time);
  }

  private playHiHat(time: number, volume: number) {
    if (!this.ctx) return;
    const dur = this.drumKit === 'gypsy_perc' ? 0.06 : 0.04;
    const noiseBuffer = this.ctx.createBuffer(1, this.ctx.sampleRate * dur, this.ctx.sampleRate);
    const output = noiseBuffer.getChannelData(0);
    for (let i = 0; i < noiseBuffer.length; i++) {
      output[i] = Math.random() * 2 - 1;
    }

    const noise = this.ctx.createBufferSource();
    noise.buffer = noiseBuffer;

    const filter = this.ctx.createBiquadFilter();
    filter.type = 'highpass';
    filter.frequency.value = this.drumKit === 'balkan_tapan' ? 6200 : 5000;

    const gain = this.ctx.createGain();
    const vol = this.masterVolume * this.styleVolume * this.drumsGain * volume * 0.45;
    gain.gain.setValueAtTime(vol, time);
    gain.gain.exponentialRampToValueAtTime(0.001, time + dur);

    noise.connect(filter);
    filter.connect(gain);
    gain.connect(this.getOutputNode());

    noise.start(time);
  }

  private playPercussion(time: number, baseFreq?: number) {
    if (!this.ctx) return;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    const vol = this.masterVolume * this.styleVolume * this.drumsGain * 0.55;

    const startFreq = baseFreq ?? (
      this.drumKit === 'oriental_darbuka' ? 480 :
      this.drumKit === 'balkan_tapan' ? 280 :
      this.drumKit === 'gypsy_perc' ? 410 : 320
    );

    osc.type = this.drumKit === 'oriental_darbuka' ? 'sine' : 'triangle';
    osc.frequency.setValueAtTime(startFreq, time);
    osc.frequency.exponentialRampToValueAtTime(startFreq * 0.42, time + 0.08);

    gain.gain.setValueAtTime(vol, time);
    gain.gain.exponentialRampToValueAtTime(0.001, time + 0.09);

    osc.connect(gain);
    gain.connect(this.getOutputNode());

    osc.start(time);
    osc.stop(time + 0.09);
  }

  private playBass(time: number, freq: number) {
    if (!this.ctx) return;
    const osc = this.ctx.createOscillator();
    const filter = this.ctx.createBiquadFilter();
    const gain = this.ctx.createGain();
    const vol = this.masterVolume * this.styleVolume * this.bassSampleGain * 0.8;

    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(freq, time);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(800, time);
    filter.frequency.exponentialRampToValueAtTime(200, time + 0.3);

    gain.gain.setValueAtTime(vol, time);
    gain.gain.exponentialRampToValueAtTime(0.001, time + 0.35);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(this.getOutputNode());

    osc.start(time);
    osc.stop(time + 0.35);
  }

  private playAccordionNote(time: number, freq: number, duration: number) {
    if (!this.ctx) return;
    const osc1 = this.ctx.createOscillator();
    const osc2 = this.ctx.createOscillator();
    const filter = this.ctx.createBiquadFilter();
    const gain = this.ctx.createGain();
    const vol = this.masterVolume * this.styleVolume * 0.38;

    osc1.type = 'sawtooth';
    osc2.type = 'square';
    osc1.frequency.setValueAtTime(freq, time);
    osc2.frequency.setValueAtTime(freq * 1.003, time);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(2500, time);

    gain.gain.setValueAtTime(0.001, time);
    gain.gain.linearRampToValueAtTime(vol, time + 0.04);
    gain.gain.setValueAtTime(vol, time + duration - 0.05);
    gain.gain.linearRampToValueAtTime(0.001, time + duration);

    osc1.connect(filter);
    osc2.connect(filter);
    filter.connect(gain);
    gain.connect(this.getOutputNode());

    osc1.start(time);
    osc2.start(time);
    osc1.stop(time + duration);
    osc2.stop(time + duration);
  }

  private playAccordionVoice(time: number, freq: number, duration: number) {
    if (!this.ctx) return;
    const osc1 = this.ctx.createOscillator();
    const osc2 = this.ctx.createOscillator();
    const filter = this.ctx.createBiquadFilter();
    const gain = this.ctx.createGain();
    const vol = this.masterVolume * this.keyboardVolume * 0.5;

    osc1.type = 'sawtooth';
    osc2.type = 'square';
    osc1.frequency.setValueAtTime(freq, time);
    osc2.frequency.setValueAtTime(freq * 1.004, time);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(3200, time);

    gain.gain.setValueAtTime(0.001, time);
    gain.gain.linearRampToValueAtTime(vol, time + 0.05);
    gain.gain.setValueAtTime(vol, time + duration - 0.1);
    gain.gain.linearRampToValueAtTime(0.001, time + duration);

    osc1.connect(filter);
    osc2.connect(filter);
    filter.connect(gain);
    gain.connect(this.getOutputNode());

    osc1.start(time);
    osc2.start(time);
    osc1.stop(time + duration);
    osc2.stop(time + duration);
  }

  private playPianoVoice(time: number, freq: number, duration: number) {
    if (!this.ctx) return;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    const vol = this.masterVolume * this.keyboardVolume * 0.6;

    osc.type = 'triangle';
    osc.frequency.setValueAtTime(freq, time);

    gain.gain.setValueAtTime(vol, time);
    gain.gain.exponentialRampToValueAtTime(0.001, time + duration);

    osc.connect(gain);
    gain.connect(this.getOutputNode());

    osc.start(time);
    osc.stop(time + duration);
  }

  private playStringsVoice(time: number, freq: number, duration: number) {
    if (!this.ctx) return;
    const osc1 = this.ctx.createOscillator();
    const osc2 = this.ctx.createOscillator();
    const filter = this.ctx.createBiquadFilter();
    const gain = this.ctx.createGain();
    const vol = this.masterVolume * this.keyboardVolume * 0.45;

    osc1.type = 'sawtooth';
    osc2.type = 'sawtooth';
    osc1.frequency.setValueAtTime(freq, time);
    osc2.frequency.setValueAtTime(freq * 1.008, time);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(1500, time);

    gain.gain.setValueAtTime(0.001, time);
    gain.gain.linearRampToValueAtTime(vol, time + 0.2);
    gain.gain.setValueAtTime(vol, time + duration - 0.2);
    gain.gain.linearRampToValueAtTime(0.001, time + duration);

    osc1.connect(filter);
    osc2.connect(filter);
    filter.connect(gain);
    gain.connect(this.getOutputNode());

    osc1.start(time);
    osc2.start(time);
    osc1.stop(time + duration);
    osc2.stop(time + duration);
  }

  private playBrassVoice(time: number, freq: number, duration: number) {
    if (!this.ctx) return;
    const osc = this.ctx.createOscillator();
    const filter = this.ctx.createBiquadFilter();
    const gain = this.ctx.createGain();
    const vol = this.masterVolume * this.keyboardVolume * 0.5;

    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(freq, time);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(800, time);
    filter.frequency.linearRampToValueAtTime(2200, time + 0.1);

    gain.gain.setValueAtTime(0.001, time);
    gain.gain.linearRampToValueAtTime(vol, time + 0.08);
    gain.gain.setValueAtTime(vol, time + duration - 0.1);
    gain.gain.linearRampToValueAtTime(0.001, time + duration);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(this.getOutputNode());

    osc.start(time);
    osc.stop(time + duration);
  }

  private playSynthVoice(time: number, freq: number, duration: number) {
    if (!this.ctx) return;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    const vol = this.masterVolume * this.keyboardVolume * 0.5;

    osc.type = 'square';
    osc.frequency.setValueAtTime(freq, time);

    gain.gain.setValueAtTime(vol, time);
    gain.gain.exponentialRampToValueAtTime(0.001, time + duration);

    osc.connect(gain);
    gain.connect(this.getOutputNode());

    osc.start(time);
    osc.stop(time + duration);
  }
}

export const audioEngine = new AudioEngine();
