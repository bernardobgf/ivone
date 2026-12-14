export const SAMPLE_RATE = 16000;
export const FRAME = 640;
export const FRAME_MS = 20;

const INT16_MAX = 32767;

/** Maximo de frames por mensagem (o firmware envia em lotes). */
export const MAX_FRAMES_PER_MESSAGE = 25;

/**
 * Divide uma mensagem binaria em frames de 640 bytes. O firmware pode
 * mandar 1 frame (antigo) ou varios de uma vez (lotes). Devolve null se o
 * tamanho nao for multiplo de 640.
 */
export function splitFrames(message: Buffer): Buffer[] | null {
  if (!message.length || message.length % FRAME !== 0) return null;
  const count = message.length / FRAME;
  if (count > MAX_FRAMES_PER_MESSAGE) return null;

  const frames: Buffer[] = [];
  for (let i = 0; i < message.length; i += FRAME) frames.push(message.subarray(i, i + FRAME));
  return frames;
}

/**
 * Remove os "pipocos" das emendas entre frames.
 *
 * Quando um ou mais frames de 20 ms se perdem (ESP32/rede), o frame seguinte
 * comeca num ponto da onda diferente de onde o anterior parou: esse degrau
 * vira um estalo a cada emenda. Na gravacao real do robo o salto medio nas
 * emendas era 8x maior que entre amostras vizinhas.
 *
 * Aqui cada frame e comparado com a continuacao prevista do anterior; se o
 * degrau for anormal, ele e desfeito com uma rampa suave de 3 ms. Audio
 * continuo (sem perdas) passa intacto.
 */
export class FrameJoiner {
  private last = 0;
  private prev = 0;
  private started = false;
  private typical = 30;
  /** Emendas corrigidas desde o ultimo takeJoins(). */
  private joins = 0;

  static readonly RAMP = 48; // 3 ms

  process(frame: Buffer): Buffer {
    const n = frame.length >> 1;
    if (n < FrameJoiner.RAMP) return frame;

    const x = new Int16Array(n);
    // Tamanho tipico do erro de previsao linear (2a diferenca) no frame.
    let errSum = 0;
    for (let i = 0; i < n; i++) {
      x[i] = frame.readInt16LE(i * 2);
      if (i >= 2) errSum += Math.abs(x[i] - 2 * x[i - 1] + x[i - 2]);
    }
    const inner = errSum / (n - 2);

    let changed = false;

    if (this.started) {
      // Continuacao prevista (extrapolacao linear) e o erro na emenda,
      // comparado ao erro tipico dentro dos frames.
      const predicted = this.last + (this.last - this.prev);
      const jump = x[0] - predicted;
      const typical = Math.max(this.typical, inner, 15);

      if (Math.abs(jump) > 8 * typical && Math.abs(jump) > 150) {
        for (let i = 0; i < FrameJoiner.RAMP; i++) {
          const w = 0.5 * (1 + Math.cos((Math.PI * i) / FrameJoiner.RAMP));
          x[i] = Math.max(-32768, Math.min(32767, Math.round(x[i] - jump * w)));
        }
        this.joins++;
        changed = true;
      }
    }

    this.typical = this.started ? this.typical * 0.95 + inner * 0.05 : inner;
    this.prev = x[n - 2];
    this.last = x[n - 1];
    this.started = true;

    if (!changed) return frame;
    const out = Buffer.alloc(frame.length);
    for (let i = 0; i < n; i++) out.writeInt16LE(x[i], i * 2);
    return out;
  }

  takeJoins(): number {
    const j = this.joins;
    this.joins = 0;
    return j;
  }

  reset(): void {
    this.started = false;
    this.joins = 0;
  }
}

export function rms(b: Buffer): number {
  if (!b.length || b.length % 2 !== 0) {
    return 0;
  }

  let sum = 0;

  for (let i = 0; i < b.length; i += 2) {
    const sample = b.readInt16LE(i);
    sum += sample * sample;
  }

  return Math.sqrt(sum / (b.length / 2));
}

export function wav(pcm: Buffer): Buffer {
  const h = Buffer.alloc(44);

  h.write("RIFF");
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVEfmt ", 8);

  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);

  h.writeUInt32LE(SAMPLE_RATE, 24);
  h.writeUInt32LE(SAMPLE_RATE * 2, 28);

  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);

  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);

  return Buffer.concat([h, pcm]);
}

/**
 * Filtro passa-alta Butterworth de 2a ordem (biquad), com estado entre
 * frames. Remove offset DC do INMP441, zumbido da rede e ruido grave que
 * inflavam o RMS do ruido e atrapalhavam o VAD e o Whisper.
 */
export class HighPass {
  private readonly b0: number;
  private readonly b1: number;
  private readonly b2: number;
  private readonly a1: number;
  private readonly a2: number;

  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;

  constructor(cutoffHz = 90, sampleRate = SAMPLE_RATE) {
    const w0 = (2 * Math.PI * cutoffHz) / sampleRate;
    const cos = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
    const a0 = 1 + alpha;

    this.b0 = (1 + cos) / 2 / a0;
    this.b1 = -(1 + cos) / a0;
    this.b2 = (1 + cos) / 2 / a0;
    this.a1 = (-2 * cos) / a0;
    this.a2 = (1 - alpha) / a0;
  }

  reset(): void {
    this.x1 = this.x2 = this.y1 = this.y2 = 0;
  }

  process(input: Buffer): Buffer {
    const out = Buffer.alloc(input.length);

    for (let i = 0; i < input.length; i += 2) {
      const x = input.readInt16LE(i);

      const y =
        this.b0 * x +
        this.b1 * this.x1 +
        this.b2 * this.x2 -
        this.a1 * this.y1 -
        this.a2 * this.y2;

      this.x2 = this.x1;
      this.x1 = x;
      this.y2 = this.y1;
      this.y1 = y;

      out.writeInt16LE(clamp16(y), i);
    }

    return out;
  }
}

function clamp16(v: number): number {
  return Math.max(-32768, Math.min(INT16_MAX, Math.round(v)));
}

export type SttPrep = {
  /** Ganho aplicado (x). */
  gain: number;
  /** Nivel RMS tipico da fala antes do ganho. */
  speechLevel: number;
  /** Pico antes do ganho. */
  peak: number;
};

/**
 * Prepara o trecho capturado para o Whisper:
 * - ganho automatico baseado no nivel da fala (nao no pico, para que um
 *   estalo isolado nao impeca a amplificacao);
 * - limitador suave para evitar clipping;
 * - silencio curto antes e depois, o que reduz palavras cortadas.
 */
export function prepareForStt(pcm: Buffer, info?: Partial<SttPrep>): Buffer {
  const frames: number[] = [];

  for (let i = 0; i + FRAME <= pcm.length; i += FRAME) {
    frames.push(rms(pcm.subarray(i, i + FRAME)));
  }

  frames.sort((a, b) => a - b);

  // Nivel tipico da fala: percentil 90 dos frames.
  const speechLevel = frames.length
    ? frames[Math.floor(frames.length * 0.9)]
    : rms(pcm);

  const TARGET = 4000; // ~ -18 dBFS
  const MAX_GAIN = 16; // ~ +24 dB

  const gain =
    speechLevel > 0 ? Math.min(MAX_GAIN, Math.max(1, TARGET / speechLevel)) : 1;

  const KNEE = 20000;
  const out = Buffer.alloc(pcm.length);
  let peak = 0;

  for (let i = 0; i < pcm.length; i += 2) {
    const x = pcm.readInt16LE(i);
    peak = Math.max(peak, Math.abs(x));

    let y = x * gain;
    const a = Math.abs(y);

    if (a > KNEE) {
      // Compressao suave acima do joelho.
      const over = a - KNEE;
      const room = INT16_MAX - KNEE;
      y = Math.sign(y) * (KNEE + room * Math.tanh(over / room));
    }

    out.writeInt16LE(clamp16(y), i);
  }

  if (info) {
    info.gain = gain;
    info.speechLevel = speechLevel;
    info.peak = peak;
  }

  const pad = Buffer.alloc((SAMPLE_RATE / 1000) * 2 * 200); // 200 ms

  return Buffer.concat([pad, out, pad]);
}

/** Le um WAV PCM 16-bit mono 16 kHz (aceita chunks extras no cabecalho). */
export function readWav(file: Buffer): Buffer {
  if (file.toString("ascii", 0, 4) !== "RIFF" || file.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("Arquivo nao e WAV");
  }

  let offset = 12;
  let format: { channels: number; rate: number; bits: number } | undefined;

  while (offset + 8 <= file.length) {
    const id = file.toString("ascii", offset, offset + 4);
    const size = file.readUInt32LE(offset + 4);
    const body = offset + 8;

    if (id === "fmt ") {
      format = {
        channels: file.readUInt16LE(body + 2),
        rate: file.readUInt32LE(body + 4),
        bits: file.readUInt16LE(body + 14),
      };
    }

    if (id === "data") {
      if (!format || format.channels !== 1 || format.rate !== SAMPLE_RATE || format.bits !== 16) {
        throw new Error(
          `WAV precisa ser mono 16 kHz 16-bit (recebido: ${JSON.stringify(format)})`,
        );
      }
      return file.subarray(body, Math.min(file.length, body + size));
    }

    offset = body + size + (size % 2);
  }

  throw new Error("WAV sem chunk data");
}

export type VadOptions = {
  /** Nivel RMS minimo para considerar fala (apos o filtro). */
  threshold: number;
  /** Quanto acima do ruido a fala precisa estar para iniciar (x). */
  startRatio?: number;
  /** Quanto acima do ruido a fala precisa estar para continuar (x). */
  endRatio?: number;
  /** Silencio que encerra a frase, em ms. */
  silenceMs?: number;
  /** Duracao maxima de uma frase, em ms. */
  maxMs?: number;
  /**
   * Pausa curta que dispara onPause (transcricao antecipada), em ms.
   * Se a pessoa nao voltar a falar, o audio final e identico ao da pausa
   * e o resultado ja esta pronto quando a frase termina.
   */
  pauseMs?: number;
};

export type VadStart = {
  level: number;
  start: number;
  noise: number;
};

export type VadSegment = {
  /** Duracao do audio entregue, em ms. */
  durationMs: number;
  /** Tempo com nivel de fala, em ms. */
  speechMs: number;
  /** Maior nivel RMS (mediana de 3 frames) durante a frase. */
  maxLevel: number;
  /** Nivel RMS medio dos frames com fala. */
  avgSpeechLevel: number;
  noise: number;
  start: number;
  end: number;
  /** Por que a frase terminou. */
  reason: "silencio" | "limite";
};

export type VadMeter = {
  frames: number;
  noise: number;
  avgLevel: number;
  maxLevel: number;
  speaking: boolean;
  start: number;
  end: number;
};

/**
 * Detector de atividade de voz por energia, com:
 * - filtro passa-alta antes da medicao;
 * - calibracao inicial pela mediana (um estalo na conexao nao estraga);
 * - estimativa de ruido que desce rapido e sobe devagar (nao "aprende"
 *   a fala como se fosse ruido);
 * - mediana de 3 frames: ignora estalos isolados de 20 ms;
 * - inicio por janela (N de M frames altos) em vez de frames consecutivos,
 *   pois a fala tem pausas naturais entre silabas;
 * - histerese entre limiar de inicio e de continuacao.
 */
// Distancia de quem fala. "longe": limiar menor (voz a 3-5 m), mais
// sensivel a ruido; "perto": como antes (fala a ~1 m, ignora mais a TV).
export const VAD_DISTANCE_PRESETS = {
  perto: (t: number) => ({ threshold: t, startRatio: 3, endRatio: 2.5 }),
  normal: (t: number) => ({ threshold: t * 0.75, startRatio: 2.7, endRatio: 2.2 }),
  longe: (t: number) => ({ threshold: t * 0.5, startRatio: 2.3, endRatio: 1.8 }),
} as const;

export class Vad {
  private readonly filter = new HighPass();

  private pre: Buffer[] = [];
  private window: boolean[] = [];
  private active: Buffer[] = [];

  private recent: number[] = [];
  private quiet = 0;
  private speechFrames = 0;
  private speechLevelSum = 0;
  private maxLevel = 0;

  private noiseFloor = 0;
  private calibration: number[] = [];
  private calibrated = false;

  // Medidor periodico (para logs).
  private meterFrames = 0;
  private meterSum = 0;
  private meterMax = 0;

  private readonly PRE_FRAMES = 20; // 400 ms de pre-roll
  private readonly WINDOW_FRAMES = 10; // janela de 200 ms
  private readonly START_FRAMES = 5; // 100 ms altos dentro da janela
  private readonly MIN_SPEECH_FRAMES = 10; // 200 ms de fala real
  private readonly KEEP_TAIL_FRAMES = 12; // 240 ms de silencio no fim
  private readonly SETTLE_FRAMES = 5; // filtro assentando
  private readonly CALIBRATION_FRAMES = 25; // 500 ms

  private readonly startRatio: number;
  private readonly endRatio: number;
  private readonly silenceFrames: number;
  private readonly pauseFrames: number;
  private readonly maxFrames: number;
  /** Chamado numa pausa curta com o audio ate ali (ver VadOptions.pauseMs). */
  onPause?: (pcm: Buffer) => void;
  private readonly threshold: number;

  constructor(
    options: number | VadOptions,
    private onStart: (info: VadStart) => void,
    private onEnd: (pcm: Buffer, info: VadSegment) => void,
    private onDiscard: (reason: string, info: VadSegment) => void = () => {},
  ) {
    const o = typeof options === "number" ? { threshold: options } : options;

    this.threshold = o.threshold;
    this.startRatio = o.startRatio ?? 3;
    this.endRatio = o.endRatio ?? 2.5;
    this.silenceFrames = Math.round((o.silenceMs ?? 600) / FRAME_MS);
    this.pauseFrames = Math.round((o.pauseMs ?? 240) / FRAME_MS);
    this.maxFrames = Math.round((o.maxMs ?? 12000) / FRAME_MS);
  }

  get noise(): number {
    return this.noiseFloor;
  }

  get isCalibrated(): boolean {
    return this.calibrated;
  }

  get speaking(): boolean {
    return this.active.length > 0;
  }

  /** Estatisticas desde a ultima chamada (para o log periodico). */
  meter(): VadMeter {
    const { start, end } = this.thresholds();
    const m: VadMeter = {
      frames: this.meterFrames,
      noise: Math.round(this.noiseFloor),
      avgLevel: Math.round(this.meterFrames ? this.meterSum / this.meterFrames : 0),
      maxLevel: Math.round(this.meterMax),
      speaking: this.speaking,
      start: Math.round(start),
      end: Math.round(end),
    };
    this.meterFrames = this.meterSum = this.meterMax = 0;
    return m;
  }

  /** Descarta a frase em andamento, mas mantem a calibracao do ruido. */
  reset(): void {
    this.pre = [];
    this.window = [];
    this.active = [];
    this.quiet = 0;
    this.speechFrames = 0;
    this.speechLevelSum = 0;
    this.maxLevel = 0;
  }

  private thresholds() {
    return {
      start: Math.max(this.threshold, this.noiseFloor * this.startRatio),
      end: Math.max(this.threshold * 0.6, this.noiseFloor * this.endRatio),
    };
  }

  push(raw: Buffer): void {
    if (raw.length !== FRAME) {
      throw new Error("Expected 640 bytes");
    }

    const b = this.filter.process(raw);
    const level = rms(b);

    this.meterFrames++;
    this.meterSum += level;
    this.meterMax = Math.max(this.meterMax, level);

    // Mediana dos ultimos 3 frames: ignora estalos isolados de 20 ms
    // (comuns no INMP441) sem atrasar a deteccao da fala.
    this.recent.push(level);
    if (this.recent.length > 3) this.recent.shift();
    const smooth = [...this.recent].sort((x, y) => x - y)[
      Math.floor(this.recent.length / 2)
    ];

    if (!this.calibrated) {
      this.calibration.push(level);

      this.pre.push(b);
      if (this.pre.length > this.PRE_FRAMES) this.pre.shift();

      if (this.calibration.length >= this.CALIBRATION_FRAMES) {
        // Mediana: robusta a estalos e a uma palavra no momento da conexao.
        const sorted = this.calibration.slice(this.SETTLE_FRAMES).sort((x, y) => x - y);
        this.noiseFloor = sorted[Math.floor(sorted.length / 2)];
        this.calibrated = true;
        this.calibration = [];
      }

      return;
    }

    const { start, end } = this.thresholds();

    if (!this.active.length) {
      const isLoud = smooth >= start;

      // Ruido: desce rapido e sobe devagar. Frames que parecem fala
      // baixa quase nao contam, para o limiar nao "fugir" da voz; mas
      // uma mudanca real do ambiente (TV ligada) ainda e aprendida em
      // alguns segundos.
      if (!isLoud) {
        const rate =
          smooth < this.noiseFloor
            ? 0.05
            : smooth < this.noiseFloor * 2
              ? 0.01
              : 0.002;
        this.noiseFloor += (smooth - this.noiseFloor) * rate;
      }

      this.pre.push(b);
      if (this.pre.length > this.PRE_FRAMES) this.pre.shift();

      this.window.push(isLoud);
      if (this.window.length > this.WINDOW_FRAMES) this.window.shift();

      const loudCount = this.window.filter(Boolean).length;

      if (isLoud && loudCount >= this.START_FRAMES) {
        this.active = this.pre;
        this.pre = [];
        this.window = [];

        this.speechFrames = loudCount;
        this.speechLevelSum = smooth * loudCount;
        this.maxLevel = smooth;
        this.quiet = 0;

        this.onStart({
          level: Math.round(smooth),
          start: Math.round(start),
          noise: Math.round(this.noiseFloor),
        });
      }

      return;
    }

    this.active.push(b);
    this.maxLevel = Math.max(this.maxLevel, smooth);

    if (smooth >= end) {
      this.speechFrames++;
      this.speechLevelSum += smooth;
      this.quiet = 0;
    } else {
      this.quiet++;
    }

    // Pausa: entrega o audio ate aqui para transcricao antecipada. Com
    // pauseFrames == KEEP_TAIL_FRAMES, o audio final (se a pessoa nao
    // voltar a falar) e exatamente este.
    if (
      this.onPause &&
      this.quiet === this.pauseFrames &&
      this.pauseFrames < this.silenceFrames &&
      this.speechFrames >= this.MIN_SPEECH_FRAMES
    ) {
      const trim = Math.max(0, this.quiet - this.KEEP_TAIL_FRAMES);
      this.onPause(Buffer.concat(this.active.slice(0, this.active.length - trim)));
    }

    const bySilence = this.quiet >= this.silenceFrames;
    const byLimit = this.active.length >= this.maxFrames;

    if (!bySilence && !byLimit) return;

    const valid = this.speechFrames >= this.MIN_SPEECH_FRAMES;

    const trimFrames = Math.max(0, this.quiet - this.KEEP_TAIL_FRAMES);
    const frames = this.active.slice(0, this.active.length - trimFrames);

    // Se cortou pelo limite, o fim vira o pre-roll da proxima frase.
    const tail = this.active.slice(-this.PRE_FRAMES);

    const pcm = Buffer.concat(frames);

    const info: VadSegment = {
      durationMs: Math.round(pcm.length / (SAMPLE_RATE * 2) * 1000),
      speechMs: this.speechFrames * FRAME_MS,
      maxLevel: Math.round(this.maxLevel),
      avgSpeechLevel: Math.round(this.speechLevelSum / Math.max(1, this.speechFrames)),
      noise: Math.round(this.noiseFloor),
      start: Math.round(start),
      end: Math.round(end),
      reason: bySilence ? "silencio" : "limite",
    };

    this.reset();
    this.pre = bySilence ? [] : tail;

    if (!valid) {
      this.onDiscard("fala curta demais (estalo ou ruido)", info);
      return;
    }

    this.onEnd(pcm, info);
  }
}
