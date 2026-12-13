// Diagnostico de problemas fisicos/eletricos do microfone INMP441, a partir
// do audio que chega e (se o firmware enviar) do status do ESP32.
//
// Problemas detectados e causa provavel:
//   SEM_SINAL      so zeros            -> INMP441 sem energia (VDD/GND), fio SD solto,
//                                         L/R no canal errado, mic queimado
//   TRAVADO        valor fixo          -> SCK/WS desconectados, SD em curto
//   SATURADO       muito no limite     -> bits desalinhados no firmware, mic em curto
//   MUDO           quase sem sinal     -> mic mal alimentado/danificado, ganho baixo
//   QUEDAS         buracos de zeros    -> mau contato nos fios, leitura I2S falhando
//   REPETIDO       frames iguais       -> firmware reenviando o mesmo buffer
//   INTERFERENCIA  estalos periodicos  -> ruido da alimentacao (Wi-Fi do ESP32 puxando
//                                         corrente), falta de capacitor, GND ruim
//   RUIDO_ALTO     ruido de fundo alto -> interferencia eletrica ou ambiente
//   FRAMES         taxa != 50/s        -> firmware travando, Wi-Fi fraco
//   BROWNOUT       ESP32 reiniciou por queda de tensao (status do firmware)
//   WIFI_FRACO     RSSI baixo (status do firmware)
//   I2S            erros de leitura relatados pelo firmware

import { FRAME } from "./audio.js";

export type Severity = "falha" | "alerta";

export type MicIssue = {
  code: string;
  severity: Severity;
  message: string;
  /** O que verificar no hardware/firmware. */
  fix: string;
  /** Numeros que justificam o diagnostico. */
  data?: Record<string, unknown>;
};

export type FirmwareStatus = {
  fps?: number;
  rms?: number;
  peak?: number;
  clipped?: number;
  rawZero?: number;
  rawStuck?: number;
  rawDc?: number;
  i2sErrors?: number;
  loopMaxMs?: number;
  sendFail?: number;
  rssi?: number;
  heap?: number;
  uptime?: number;
  reset?: string;
  micReady?: boolean;
  /** Frames/s enviados ao servidor (firmware ivone-3+). */
  sentFps?: number;
  /** Frames descartados na fila do ESP32 (rede nao acompanhou). */
  dropped?: number;
  queueMax?: number;
};

const SAMPLES = FRAME / 2;

export class MicHealth {
  private frames = 0;
  private zeroFrames = 0;
  private constantFrames = 0;
  private saturatedSamples = 0;
  private framesWithHoles = 0;
  private duplicateFrames = 0;
  private sumSquares = 0;
  private sumSamples = 0;
  private lastFrame?: Buffer;

  // Envelope de 5 ms dos frames mais quietos, para achar estalos periodicos.
  private envelope: number[] = [];
  private readonly ENVELOPE_MAX = 1000; // 5 s

  // Nivel (RMS) de cada frame, para estimar o ruido de fundo.
  private levels: number[] = [];

  private firmware?: FirmwareStatus;
  private firmwareAt = 0;
  private hello?: FirmwareStatus;

  push(frame: Buffer): void {
    if (frame.length !== FRAME) return;
    this.frames++;

    let min = 32767;
    let max = -32768;
    let sum = 0;
    let sq = 0;
    let saturated = 0;
    let zeroRun = 0;
    let longestZeroRun = 0;
    let nonZero = 0;

    for (let i = 0; i < frame.length; i += 2) {
      const s = frame.readInt16LE(i);
      if (s < min) min = s;
      if (s > max) max = s;
      sum += s;
      sq += s * s;
      if (s >= 32767 || s <= -32768) saturated++;
      if (s === 0) {
        zeroRun++;
        if (zeroRun > longestZeroRun) longestZeroRun = zeroRun;
      } else {
        zeroRun = 0;
        nonZero++;
      }
    }

    this.sumSamples += sum;
    this.sumSquares += sq;
    this.saturatedSamples += saturated;

    if (nonZero === 0) this.zeroFrames++;
    else if (min === max) this.constantFrames++;
    // Sinal real nunca tem 3 ms seguidos de zero exato no meio do frame.
    else if (longestZeroRun >= 48) this.framesWithHoles++;

    if (nonZero > 0 && this.lastFrame && frame.equals(this.lastFrame)) {
      this.duplicateFrames++;
    }
    this.lastFrame = Buffer.from(frame);

    const mean = sum / SAMPLES;
    const level = Math.sqrt(Math.max(0, sq / SAMPLES - mean * mean));
    this.levels.push(level);
    if (this.levels.length > 250) this.levels.shift();

    // Envelope de 5 ms (80 amostras), sem o DC do frame. Trechos com fala
    // ou silencio digital entram como NaN: so o ruido de fundo e analisado.
    const noise = this.noiseLevel();
    const isBackground = level >= 1 && (this.levels.length < 25 || level < noise * 4);

    for (let w = 0; w < 4; w++) {
      if (!isBackground) {
        this.envelope.push(NaN);
        continue;
      }
      let e = 0;
      for (let i = w * 80; i < (w + 1) * 80; i++) {
        const s = frame.readInt16LE(i * 2) - mean;
        e += s * s;
      }
      this.envelope.push(Math.sqrt(e / 80));
    }
    if (this.envelope.length > this.ENVELOPE_MAX) {
      this.envelope.splice(0, this.envelope.length - this.ENVELOPE_MAX);
    }
  }

  /** Status periodico enviado pelo firmware ({"type":"status",...}). */
  private joinsPerSecond = 0;

  /** Emendas com degrau (pipocos) corrigidas pelo FrameJoiner. */
  noteJoins(joins: number, seconds: number): void {
    this.joinsPerSecond = seconds > 0 ? joins / seconds : 0;
  }

  firmwareStatus(status: FirmwareStatus): void {
    this.firmware = status;
    this.firmwareAt = Date.now();
  }

  /** Mensagem enviada pelo firmware ao conectar ({"type":"hello",...}). */
  firmwareHello(status: FirmwareStatus): void {
    this.hello = status;
  }

  /** Ruido de fundo: percentil 20 do nivel dos frames recentes. */
  noiseLevel(): number {
    if (!this.levels.length) return 0;
    const sorted = [...this.levels].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length * 0.2)];
  }

  /**
   * Estalos periodicos no ruido de fundo. Devolve o periodo em ms e a
   * forca (autocorrelacao, 0..1), ou null.
   */
  periodicInterference(): { periodMs: number; strength: number; clicksPerSecond: number } | null {
    const e = this.envelope;
    const valid = e.filter((v) => !Number.isNaN(v));
    if (valid.length < 400) return null;

    const sorted = [...valid].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    if (median < 1) return null;

    const capped = valid.map((v) => Math.min(v, median * 6));
    const mean = capped.reduce((a, b) => a + b, 0) / capped.length;
    const x = e.map((v) => (Number.isNaN(v) ? NaN : Math.min(v, median * 6) - mean));

    let best = { lag: 0, value: 0 };
    // Periodos de 20 a 250 ms (passos de 5 ms). Pares com NaN sao ignorados.
    for (let lag = 4; lag <= 50; lag++) {
      let acc = 0;
      let ea = 0;
      let eb = 0;
      for (let i = 0; i + lag < x.length; i++) {
        const a = x[i];
        const b = x[i + lag];
        if (Number.isNaN(a) || Number.isNaN(b)) continue;
        acc += a * b;
        ea += a * a;
        eb += b * b;
      }
      if (!ea || !eb) continue;
      const value = acc / Math.sqrt(ea * eb);
      if (value > best.value) best = { lag, value };
    }

    const clicks = valid.filter((v) => v > median * 2.5).length;
    const seconds = valid.length / 200;

    if (best.value < 0.3 || clicks / seconds < 3) return null;

    return {
      periodMs: best.lag * 5,
      strength: Math.round(best.value * 100) / 100,
      clicksPerSecond: Math.round(clicks / seconds),
    };
  }

  /**
   * Avalia o periodo desde a ultima chamada e zera os contadores.
   * `framesPerSecond` vem do servidor (frames recebidos).
   */
  evaluate(framesPerSecond?: number): MicIssue[] {
    const issues: MicIssue[] = [];

    if (this.joinsPerSecond >= 2) {
      const lossy = framesPerSecond !== undefined && framesPerSecond > 0 && framesPerSecond < 45;
      issues.push({
        code: "PIPOCOS",
        severity: "alerta",
        message: `${this.joinsPerSecond.toFixed(1)} emendas com estalo por segundo (frames de audio faltando)`,
        fix: lossy
          ? "Audio se perdendo no caminho: veja o alerta FRAMES/REDE."
          : "O ESP32 esta descartando frames (fila cheia ou I2S travando). Veja no Serial 'descartados' e " +
            "'Lidos/s'; se os dois estiverem bons, e mau contato/energia no microfone. Os estalos ja sao " +
            "suavizados no servidor.",
        data: { emendasPorSegundo: Number(this.joinsPerSecond.toFixed(1)) },
      });
    }
    const n = this.frames;
    const fw = Date.now() - this.firmwareAt < 15000 ? this.firmware : undefined;

    if (n >= 25) {
      const zeroRatio = this.zeroFrames / n;
      const constantRatio = this.constantFrames / n;
      const samples = n * SAMPLES;
      const saturatedRatio = this.saturatedSamples / samples;
      const mean = this.sumSamples / samples;
      const rms = Math.sqrt(Math.max(0, this.sumSquares / samples - mean * mean));
      const noise = this.noiseLevel();

      if (zeroRatio > 0.9) {
        issues.push({
          code: "SEM_SINAL",
          severity: "falha",
          message: "Microfone enviando somente zeros",
          fix:
            "Verifique a alimentacao do INMP441 (VDD em 3.3V, nao 5V; GND comum com o ESP32), " +
            "o fio SD (pino 6), e se o pino L/R esta no GND (canal esquerdo). Mic pode estar queimado.",
          data: { framesZerados: `${Math.round(zeroRatio * 100)}%` },
        });
      } else if (constantRatio > 0.5) {
        issues.push({
          code: "TRAVADO",
          severity: "falha",
          message: "Microfone enviando um valor fixo",
          fix:
            "Verifique os fios SCK (pino 4) e WS (pino 5): sem clock o INMP441 nao fala. " +
            "SD em curto com VDD/GND tambem causa isso.",
          data: { framesConstantes: `${Math.round(constantRatio * 100)}%` },
        });
      } else {
        if (saturatedRatio > 0.2) {
          issues.push({
            code: "SATURADO",
            severity: "falha",
            message: "Audio quase todo saturado (no limite)",
            fix:
              "Conversao de bits errada no firmware (deslocamento pequeno demais) ou dados I2S " +
              "desalinhados. Confira o modo I2S (Philips, 32 bits, canal esquerdo).",
            data: { saturadas: `${(saturatedRatio * 100).toFixed(1)}%` },
          });
        } else if (saturatedRatio > 0.005) {
          issues.push({
            code: "SATURADO",
            severity: "alerta",
            message: "Picos saturando o audio",
            fix: "Fala muito perto do microfone ou ganho alto demais no firmware (MIC_SHIFT).",
            data: { saturadas: `${(saturatedRatio * 100).toFixed(2)}%` },
          });
        }

        if (rms < 2 && zeroRatio < 0.9) {
          issues.push({
            code: "MUDO",
            severity: "falha",
            message: "Sinal do microfone praticamente nulo",
            fix:
              "INMP441 mal alimentado (tensao baixa), danificado, ou conversao de bits jogando " +
              "o sinal fora. Meça 3.3V entre VDD e GND do modulo.",
            data: { rms: Math.round(rms * 10) / 10 },
          });
        }

        if (this.framesWithHoles / n > 0.02) {
          issues.push({
            code: "QUEDAS",
            severity: "alerta",
            message: "Buracos de silencio absoluto no meio do audio",
            fix:
              "Mau contato nos fios do microfone (protoboard/jumpers) ou leitura I2S falhando. " +
              "Solde ou troque os jumpers; firmware nao deve ficar travado no loop.",
            data: { frames: this.framesWithHoles, de: n },
          });
        }

        if (this.duplicateFrames / n > 0.05) {
          issues.push({
            code: "REPETIDO",
            severity: "alerta",
            message: "Frames de audio repetidos",
            fix: "O firmware esta reenviando o mesmo buffer: leitura do I2S nao completou.",
            data: { repetidos: this.duplicateFrames, de: n },
          });
        }

        if (noise > 400) {
          issues.push({
            code: "RUIDO_ALTO",
            severity: "alerta",
            message: "Ruido de fundo alto",
            fix:
              "Desligue TV/ventilador perto do robo. Se o ambiente estiver silencioso, e ruido " +
              "eletrico: capacitor de 100nF + 10uF entre VDD e GND do INMP441 e fios curtos.",
            data: { ruido: Math.round(noise) },
          });
        }

        // Com frames faltando, as emendas entre pedacos parecem estalos:
        // a analise de interferencia so vale com o audio completo.
        const lossy = framesPerSecond !== undefined && framesPerSecond > 0 && framesPerSecond < 45;
        const periodic = lossy ? null : this.periodicInterference();
        if (periodic) {
          issues.push({
            code: "INTERFERENCIA",
            severity: "alerta",
            message: `Estalos eletricos periodicos a cada ~${periodic.periodMs} ms`,
            fix:
              "Tipico do Wi-Fi do ESP32 puxando corrente e derrubando os 3.3V do microfone. " +
              "Coloque 100nF + 10uF no VDD do INMP441, use fios curtos e GND direto no ESP32, " +
              "e alimente o ESP32 com fonte/cabo USB de boa qualidade.",
            data: periodic,
          });
        }
      }
    }

    const fwFps = fw?.fps;
    const serverFps = framesPerSecond;

    if (fwFps !== undefined && fwFps > 0 && fwFps < 45) {
      // O proprio microfone/I2S nao entrega 50 frames/s.
      issues.push({
        code: "I2S_LENTO",
        severity: "falha",
        message: `O microfone entrega so ${fwFps} de 50 frames/s ao ESP32`,
        fix:
          "Problema na leitura do I2S: confira SAMPLE_RATE 16000, fios SCK/WS e se a tarefa de " +
          "audio esta rodando (Serial: 'Lidos/s').",
        data: { lidosPorSegundo: fwFps },
      });
    } else if (
      serverFps !== undefined &&
      serverFps > 0 &&
      serverFps < 45 &&
      (fwFps === undefined || fwFps >= 45)
    ) {
      const lost = Math.round(100 * (1 - serverFps / 50));
      issues.push({
        code: fwFps !== undefined ? "REDE" : "FRAMES",
        severity: serverFps < 35 ? "falha" : "alerta",
        message:
          fwFps !== undefined
            ? `O ESP32 captura ${fwFps} frames/s, mas so ${serverFps} chegam ao servidor (${lost}% perdido)`
            : `Recebendo ${serverFps} de 50 frames/s: ${lost}% do audio se perde e a fala chega picotada`,
        fix:
          fwFps !== undefined
            ? "Envio pela rede lento: Wi-Fi fraco/instavel ou PC ocupado. Aproxime o robo do roteador."
            : "Grave o firmware ivone-3 (captura em tarefa propria + envio em lotes). O firmware " +
              "antigo enviava 1 frame por vez e a rede nao acompanhava.",
        data: { recebidosPorSegundo: serverFps, capturadosPorSegundo: fwFps },
      });
    } else if (serverFps !== undefined && serverFps > 55) {
      issues.push({
        code: "FRAMES",
        severity: "alerta",
        message: `Recebendo ${serverFps} frames/s (esperado 50)`,
        fix: "Taxa de amostragem do I2S errada no firmware (deveria ser 16000).",
        data: { fps: serverFps },
      });
    }

    if (fw && (fw.dropped ?? 0) > 0) {
      issues.push({
        code: "AUDIO_DESCARTADO",
        severity: (fw.dropped ?? 0) > 25 ? "falha" : "alerta",
        message: `O ESP32 descartou ${fw.dropped} frames: a rede nao acompanhou`,
        fix: "Wi-Fi lento ou servidor travado. Fila maxima: " + (fw.queueMax ?? "?") + " frames.",
        data: { descartados: fw.dropped, filaMax: fw.queueMax },
      });
    }

    // Dados do firmware (se ele mandar status).
    if (fw) {
      if (fw.micReady === false) {
        issues.push({
          code: "I2S",
          severity: "falha",
          message: "Firmware nao conseguiu iniciar o I2S do microfone",
          fix: "Confira pinos MIC_SCK/MIC_WS/MIC_SD no firmware e a fiacao.",
        });
      }
      if ((fw.rawZero ?? 0) > 0.9) {
        issues.push({
          code: "SEM_SINAL",
          severity: "falha",
          message: "Firmware le zeros direto do I2S",
          fix: "INMP441 sem energia ou SD desconectado (veja SEM_SINAL).",
          data: { rawZero: fw.rawZero },
        });
      }
      if ((fw.rawStuck ?? 0) > 0.5) {
        issues.push({
          code: "TRAVADO",
          severity: "falha",
          message: "Firmware le valor fixo do I2S",
          fix: "Clock do I2S (SCK/WS) desconectado ou SD em curto.",
          data: { rawStuck: fw.rawStuck },
        });
      }
      if ((fw.i2sErrors ?? 0) > 5) {
        issues.push({
          code: "I2S",
          severity: "alerta",
          message: "Leituras do I2S incompletas no firmware",
          fix: "Loop do firmware bloqueando (OLED, Wi-Fi). Veja loopMaxMs.",
          data: { erros: fw.i2sErrors, loopMaxMs: fw.loopMaxMs },
        });
      }
      if ((fw.loopMaxMs ?? 0) > 80) {
        issues.push({
          code: "LOOP_LENTO",
          severity: "alerta",
          message: `Loop do firmware travou por ${fw.loopMaxMs} ms`,
          fix: "Acima de ~90 ms o buffer do I2S estoura e partes da fala somem.",
          data: { loopMaxMs: fw.loopMaxMs },
        });
      }
      if (fw.rssi !== undefined && fw.rssi < -75) {
        issues.push({
          code: "WIFI_FRACO",
          severity: "alerta",
          message: `Wi-Fi fraco (${fw.rssi} dBm)`,
          fix: "Aproxime o robo do roteador: Wi-Fi fraco atrasa e perde audio.",
          data: { rssi: fw.rssi },
        });
      }
      if ((fw.sendFail ?? 0) > 5) {
        issues.push({
          code: "ENVIO",
          severity: "alerta",
          message: "Firmware falhou ao enviar audio",
          fix: "Wi-Fi instavel ou servidor lento.",
          data: { falhas: fw.sendFail },
        });
      }
    }

    if (this.hello?.reset === "brownout") {
      issues.push({
        code: "BROWNOUT",
        severity: "falha",
        message: "O ESP32 reiniciou por queda de tensao (brownout)",
        fix:
          "Fonte/cabo USB fraco ou picos de consumo (Wi-Fi + OLED). Use fonte 5V/1A+, cabo curto " +
          "e um capacitor de 100-470uF na alimentacao.",
      });
    }

    this.frames = 0;
    this.zeroFrames = 0;
    this.constantFrames = 0;
    this.saturatedSamples = 0;
    this.framesWithHoles = 0;
    this.duplicateFrames = 0;
    this.sumSquares = 0;
    this.sumSamples = 0;

    return issues;
  }
}

/** Remove problemas repetidos e informa so mudancas (para nao poluir o log). */
export class IssueTracker {
  private active = new Map<string, { issue: MicIssue; since: number; lastLog: number }>();

  constructor(private readonly remindMs = 5 * 60_000) {}

  update(issues: MicIssue[], now = Date.now()) {
    const added: MicIssue[] = [];
    const reminded: MicIssue[] = [];
    const resolved: MicIssue[] = [];
    const seen = new Set<string>();

    for (const issue of issues) {
      seen.add(issue.code);
      const prev = this.active.get(issue.code);
      if (!prev) {
        this.active.set(issue.code, { issue, since: now, lastLog: now });
        added.push(issue);
      } else {
        prev.issue = issue;
        if (now - prev.lastLog >= this.remindMs) {
          prev.lastLog = now;
          reminded.push(issue);
        }
      }
    }

    for (const [code, entry] of this.active) {
      if (!seen.has(code)) {
        this.active.delete(code);
        resolved.push(entry.issue);
      }
    }

    return { added, reminded, resolved };
  }

  current(): MicIssue[] {
    return [...this.active.values()].map((e) => e.issue);
  }

  status(): "ok" | "alerta" | "falha" {
    const list = this.current();
    if (list.some((i) => i.severity === "falha")) return "falha";
    if (list.length) return "alerta";
    return "ok";
  }
}
