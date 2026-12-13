export const SAMPLE_RATE = 16000;
export const FRAME = 640;
export const FRAME_MS = 20;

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

export class Vad {
  private pre: Buffer[] = [];
  private active: Buffer[] = [];

  private loud = 0;
  private quiet = 0;
  private speechFrames = 0;

  private noiseFloor = 0;
  private calibrationFrames = 0;

  private readonly PRE_FRAMES = 25;
  private readonly START_FRAMES = 6;
  private readonly MIN_SPEECH_FRAMES = 12;
  private readonly SILENCE_FRAMES = 35;
  private readonly MAX_FRAMES = 500;
  private readonly CALIBRATION_FRAMES = 50;

  constructor(
    private threshold: number,
    private onStart: () => void,
    private onEnd: (pcm: Buffer) => void,
  ) {}

  reset(): void {
    this.pre = [];
    this.active = [];
    this.loud = 0;
    this.quiet = 0;
    this.speechFrames = 0;
  }

  push(b: Buffer): void {
    if (b.length !== FRAME) {
      throw new Error("Expected 640 bytes");
    }

    const level = rms(b);

    // Calibra o ruido ambiente durante
    // o primeiro segundo de captura.

    if (this.calibrationFrames < this.CALIBRATION_FRAMES) {
      this.calibrationFrames++;

      this.noiseFloor += (level - this.noiseFloor) / this.calibrationFrames;

      if (this.calibrationFrames === this.CALIBRATION_FRAMES) {
        console.log("[VAD] Ruido inicial:", Math.round(this.noiseFloor));
      }

      return;
    }

    const startThreshold = Math.max(this.threshold, this.noiseFloor * 2.0);

    const endThreshold = Math.max(this.threshold * 0.65, this.noiseFloor * 1.6);

    if (!this.active.length) {
      const isLoud = level >= startThreshold;

      // Atualiza a estimativa somente
      // quando nao ha candidato a fala.

      if (!isLoud) {
        this.noiseFloor = this.noiseFloor * 0.98 + level * 0.02;
      }

      this.pre.push(Buffer.from(b));

      if (this.pre.length > this.PRE_FRAMES) {
        this.pre.shift();
      }

      this.loud = isLoud ? this.loud + 1 : 0;

      if (this.loud >= this.START_FRAMES) {
        this.active = this.pre;
        this.pre = [];

        this.speechFrames = this.loud;
        this.quiet = 0;

        console.log(
          "[VAD] Possivel fala:",
          Math.round(level),
          "| Limite:",
          Math.round(startThreshold),
        );

        this.onStart();
      }

      return;
    }

    this.active.push(Buffer.from(b));

    const speaking = level >= endThreshold;

    if (speaking) {
      this.speechFrames++;
      this.quiet = 0;
    } else {
      this.quiet++;
    }

    const finished =
      this.quiet >= this.SILENCE_FRAMES ||
      this.active.length >= this.MAX_FRAMES;

    if (!finished) return;

    const valid = this.speechFrames >= this.MIN_SPEECH_FRAMES;

    // Preserva 200 ms de silencio no final.
    const trimFrames = Math.max(0, this.quiet - 10);

    const frames = this.active.slice(0, this.active.length - trimFrames);

    const pcm = Buffer.concat(frames);

    this.reset();

    if (!valid) {
      console.log("[VAD] Ruido descartado");
      return;
    }

    console.log(
      "[VAD] Audio capturado:",
      (pcm.length / 32000).toFixed(2),
      "segundos",
    );

    this.onEnd(pcm);
  }
}
