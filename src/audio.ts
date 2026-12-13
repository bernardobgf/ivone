export const SAMPLE_RATE = 16000;
export const FRAME = 640;
export const FRAME_MS = 20;

const INT16_MAX = 32767;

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

/**
 * Prepara o trecho capturado para o Whisper:
 * - ganho automatico baseado no nivel da fala (nao no pico, para que um
 *   estalo isolado nao impeca a amplificacao);
 * - limitador suave para evitar clipping;
 * - silencio curto antes e depois, o que reduz palavras cortadas.
 */
export function prepareForStt(pcm: Buffer): Buffer {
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

  for (let i = 0; i < pcm.length; i += 2) {
    let y = pcm.readInt16LE(i) * gain;
    const a = Math.abs(y);

    if (a > KNEE) {
      // Compressao suave acima do joelho.
      const over = a - KNEE;
      const room = INT16_MAX - KNEE;
      y = Math.sign(y) * (KNEE + room * Math.tanh(over / room));
    }

    out.writeInt16LE(clamp16(y), i);
  }

  const pad = Buffer.alloc((SAMPLE_RATE / 1000) * 2 * 200); // 200 ms

  return Buffer.concat([pad, out, pad]);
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
};

/**
 * Detector de atividade de voz por energia, com:
 * - filtro passa-alta antes da medicao;
 * - estimativa de ruido que desce rapido e sobe devagar (nao "aprende"
 *   a fala como se fosse ruido);
 * - inicio por janela (N de M frames altos) em vez de frames consecutivos,
 *   pois a fala tem pausas naturais entre silabas;
 * - histerese entre limiar de inicio e de continuacao.
 */
export class Vad {
  private readonly filter = new HighPass();

  private pre: Buffer[] = [];
  private window: boolean[] = [];
  private active: Buffer[] = [];

  private recent: number[] = [];
  private quiet = 0;
  private speechFrames = 0;

  private noiseFloor = 0;
  private calibrationFrames = 0;

  private readonly PRE_FRAMES = 20; // 400 ms de pre-roll
  private readonly WINDOW_FRAMES = 10; // janela de 200 ms
  private readonly START_FRAMES = 5; // 100 ms altos dentro da janela
  private readonly MIN_SPEECH_FRAMES = 10; // 200 ms de fala real
  private readonly KEEP_TAIL_FRAMES = 15; // 300 ms de silencio no fim
  private readonly CALIBRATION_FRAMES = 25; // 500 ms

  private readonly startRatio: number;
  private readonly endRatio: number;
  private readonly silenceFrames: number;
  private readonly maxFrames: number;
  private readonly threshold: number;

  constructor(
    options: number | VadOptions,
    private onStart: () => void,
    private onEnd: (pcm: Buffer) => void,
  ) {
    const o = typeof options === "number" ? { threshold: options } : options;

    this.threshold = o.threshold;
    this.startRatio = o.startRatio ?? 3;
    this.endRatio = o.endRatio ?? 2.5;
    this.silenceFrames = Math.round((o.silenceMs ?? 700) / FRAME_MS);
    this.maxFrames = Math.round((o.maxMs ?? 12000) / FRAME_MS);
  }

  get noise(): number {
    return this.noiseFloor;
  }

  get speaking(): boolean {
    return this.active.length > 0;
  }

  /** Descarta a frase em andamento, mas mantem a calibracao do ruido. */
  reset(): void {
    this.pre = [];
    this.window = [];
    this.active = [];
    this.quiet = 0;
    this.speechFrames = 0;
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

    // Mediana dos ultimos 3 frames: ignora estalos isolados de 20 ms
    // (comuns no INMP441) sem atrasar a deteccao da fala.
    this.recent.push(level);
    if (this.recent.length > 3) this.recent.shift();
    const smooth = [...this.recent].sort((x, y) => x - y)[
      Math.floor(this.recent.length / 2)
    ];

    if (this.calibrationFrames < this.CALIBRATION_FRAMES) {
      this.calibrationFrames++;

      // Ignora os primeiros frames: o filtro ainda esta assentando.
      if (this.calibrationFrames > 5) {
        const n = this.calibrationFrames - 5;
        this.noiseFloor += (level - this.noiseFloor) / n;
      }

      this.pre.push(b);
      if (this.pre.length > this.PRE_FRAMES) this.pre.shift();

      if (this.calibrationFrames === this.CALIBRATION_FRAMES) {
        console.log("[VAD] Ruido inicial:", Math.round(this.noiseFloor));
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
        this.quiet = 0;

        console.log(
          "[VAD] Fala detectada | nivel:",
          Math.round(smooth),
          "| inicio:",
          Math.round(start),
          "| ruido:",
          Math.round(this.noiseFloor),
        );

        this.onStart();
      }

      return;
    }

    this.active.push(b);

    if (smooth >= end) {
      this.speechFrames++;
      this.quiet = 0;
    } else {
      this.quiet++;
    }

    const finished =
      this.quiet >= this.silenceFrames || this.active.length >= this.maxFrames;

    if (!finished) return;

    const valid = this.speechFrames >= this.MIN_SPEECH_FRAMES;

    const trimFrames = Math.max(0, this.quiet - this.KEEP_TAIL_FRAMES);
    const frames = this.active.slice(0, this.active.length - trimFrames);

    // O fim da frase vira o pre-roll da proxima, sem perder audio.
    const tail = this.active.slice(-this.PRE_FRAMES);

    const pcm = Buffer.concat(frames);

    this.reset();
    this.pre = this.quiet >= this.silenceFrames ? [] : tail;

    if (!valid) {
      console.log("[VAD] Ruido curto descartado");
      return;
    }

    console.log(
      "[VAD] Audio capturado:",
      (pcm.length / (SAMPLE_RATE * 2)).toFixed(2),
      "segundos",
    );

    this.onEnd(pcm);
  }
}
