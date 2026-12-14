import express from "express";

import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";

import { env } from "./config.js";
import { Vad, VAD_DISTANCE_PRESETS, FRAME, FrameJoiner, splitFrames, MAX_FRAMES_PER_MESSAGE } from "./audio.js";
import { appByKey } from "./apps.js";
import { react, interpretCommand, transcribe, warmUp, sttHasRoom, wantsCommandHint, transcribeCommandHint, transcribeWithFallback, sttPrompt, fallbackModel, type Transcription } from "./ai.js";
import { WAKE_NAME, findWakeWord } from "./personality.js";
import { decide, clearSpeech, type Decision, type ActionParams } from "./decide.js";
import type { Reaction } from "./personality.js";
import { execute, explainAdbError, startFireTvMonitor, fireTvStatus } from "./firestick.js";
import { logger, enabled } from "./log.js";
import { debugEnabled, saveUtterance } from "./debug.js";
import { MicHealth, IssueTracker, type MicIssue, type FirmwareStatus } from "./mic-health.js";
import type { VadSegment } from "./audio.js";

const app = express();

app.disable("x-powered-by");

const server = createServer(app);

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: FRAME * MAX_FRAMES_PER_MESSAGE + 1024,
});

let robot: WebSocket | undefined;

// Estado do microfone para o /health.
let micState: { status: string; issues: MicIssue[]; firmware?: unknown; at?: string } = {
  status: "desconectado",
  issues: [],
};

const WAKE_TIMEOUT = 10000;
const FOLLOW_UP_MS = 10000;

const ACTION_TEXT: Record<string, string> = {
  POWER_ON: "Ligando a TV",
  POWER_OFF: "Desligando a TV",
  VOLUME_UP: "Volume +",
  VOLUME_DOWN: "Volume -",
  MUTE: "Mudo",
  PLAY_PAUSE: "Play/Pause",
  HOME: "Tela inicial",
  BACK: "Voltando",
  MENU: "Menu",
  SEARCH: "Pesquisa",
  NEXT: "Proximo",
  PREVIOUS: "Anterior",
  REWIND: "Voltando um pouco",
  FAST_FORWARD: "Avancando",
  CAPTIONS: "Legendas",
  CHANNEL_UP: "Canal +",
  CHANNEL_DOWN: "Canal -",
  UP: "Cima",
  DOWN: "Baixo",
  LEFT: "Esquerda",
  RIGHT: "Direita",
  OK: "OK",
};

// Ultimo comando de TV (para "de novo") e timer de desligar a TV.
let lastAction: { action: Exclude<Reaction["action"], "NONE">; params?: ActionParams } | undefined;
let sleepTimer: { at: number; timer: NodeJS.Timeout } | undefined;

const LOCAL_ACTIONS = new Set(["TIME", "DATE", "SLEEP_TIMER", "CANCEL_TIMER"]);

/** Executa uma acao do proprio robo e devolve o texto para a tela. */
function runLocalAction(action: string, params: ActionParams, ulog: ReturnType<typeof logger>): string {
  const now = new Date();
  switch (action) {
    case "TIME":
      return `Sao ${now.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}`;
    case "DATE":
      return now.toLocaleDateString("pt-BR", { weekday: "long", day: "numeric", month: "long" });
    case "CANCEL_TIMER":
      if (!sleepTimer) return "Nenhum timer ativo";
      clearTimeout(sleepTimer.timer);
      sleepTimer = undefined;
      return "Timer cancelado";
    case "SLEEP_TIMER": {
      const minutes = params.minutes ?? 30;
      if (sleepTimer) clearTimeout(sleepTimer.timer);
      const at = Date.now() + minutes * 60_000;
      const timer = setTimeout(() => {
        sleepTimer = undefined;
        const tv = logger("TIMER");
        if (!FIRE_TV_ENABLED) {
          tv.warn("Timer terminou, mas FIRE_TV_ENABLED=false: TV nao foi desligada");
          return;
        }
        execute("POWER_OFF")
          .then(() => tv.info("TV desligada pelo timer"))
          .catch((e) => tv.error("Timer nao conseguiu desligar a TV", { erro: explainAdbError(e).message }));
      }, minutes * 60_000);
      timer.unref();
      sleepTimer = { at, timer };
      ulog.info("Timer de desligar a TV", { minutos: minutes, as: new Date(at).toLocaleTimeString("pt-BR") });
      return `Desligo a TV em ${minutes} min`;
    }
  }
  return "";
}

/** Texto curto da acao para a tela do robo. */
function describeAction(
  d: { action: string; params?: ActionParams },
  detail?: string,
): string {
  const p = d.params ?? {};
  if (d.action === "NETFLIX" || d.action === "YOUTUBE" || d.action === "OPEN_APP") {
    const label = appByKey(p.app ?? d.action)?.label ?? detail ?? p.app ?? d.action;
    return `Abrindo ${label}`;
  }
  if (d.action === "YOUTUBE_SEARCH") return `${p.play ? "Tocando" : "YouTube"}: ${detail ?? p.query ?? ""}`;
  const base = ACTION_TEXT[d.action] ?? d.action;
  return p.count && p.count > 1 ? `${base} x${p.count}` : base;
}
const REACTION_DURATION = 3500;
const METER_INTERVAL = 5000;

// Ativar somente apos configurar o Fire Stick.
const FIRE_TV_ENABLED = process.env.FIRE_TV_ENABLED === "true";

const log = logger("SERVIDOR");

/**
 * Uma linha por frase no log normal:
 *   #3 ouvi "E ai" -> ignorado (nome nao detectado)  conf=alta fala=1.5s perdido=86%
 * Os detalhes de cada etapa (VAD, STT, DECISAO) ficam em LOG_LEVEL=debug.
 */
function summarize(
  ulog: ReturnType<typeof logger>,
  item: { input: string | Buffer; vad?: VadSegment & { lossPct?: number } },
  t: Transcription | undefined,
  d: Decision | undefined,
  meta: Record<string, unknown>,
  totalMs: number,
): void {
  const heardText = t?.raw || t?.text || "";
  const heard = typeof item.input === "string" ? `texto "${item.input}"` : `ouvi "${heardText}"`;

  let outcome: string;
  if (!d) outcome = meta.erro ? `ERRO (${meta.erro})` : "nao processado";
  else if (d.kind === "ignorar") outcome = `ignorado (${d.reason})`;
  else if (d.kind === "acordar") outcome = "ACORDOU (so o nome)";
  else if (d.kind === "repetir") outcome = `pediu para repetir (${d.reason})`;
  else if (d.kind === "acao")
    outcome = meta.erroFireTv
      ? `ACAO ${d.action} FALHOU (${meta.erroFireTv})`
      : `ACAO ${d.action} (${meta.fireTv === "desativado" ? "Fire TV DESATIVADA: nada enviado" : meta.fireTv ?? "?"})`;
  else {
    const r = meta.reacao as { emotion?: string; reply?: string } | undefined;
    outcome = `conversa -> ${r?.emotion ?? "?"}${r?.reply ? ` "${r.reply}"` : ""}`;
  }

  const wake = d && "wake" in d ? d.wake : undefined;
  const v = item.vad;
  const lossPct = v?.lossPct ?? 0;

  const fields = {
    nome: wake ? `${wake.method === "exato" ? "" : "~"}${wake.heard}` : undefined,
    conf: t && typeof item.input !== "string" && t.text ? t.confidence : undefined,
    fala: v ? `${(v.durationMs / 1000).toFixed(1)}s` : undefined,
    perdido: lossPct >= 10 ? `${lossPct}%` : undefined,
    voz: v && v.avgSpeechLevel < 800 ? "baixa" : undefined,
    modelo: t?.fallback ? "2a tentativa" : undefined,
    ms: totalMs,
  };

  ulog.info(`${heard} -> ${outcome}`, fields);
}

app.get("/health", (_req, res) => {
  res.json({
    status: "online",
    robotConnected: robot?.readyState === WebSocket.OPEN,
    aiConfigured: !!env.GROQ_API_KEY,
    wakeWord: WAKE_NAME,
    fireTvEnabled: FIRE_TV_ENABLED,
    fireTv: fireTvStatus(),
    debugAudio: debugEnabled(),
    microphone: micState,
  });
});

server.on("upgrade", (req, socket, head) => {
  const supplied = Buffer.from(req.headers.authorization ?? "");
  const expected = Buffer.from("Bearer " + env.ROBOT_TOKEN);
  const from = req.socket.remoteAddress;

  const reject = (reason: string) => {
    log.warn("Conexao recusada", { motivo: reason, de: from, url: req.url });
    socket.end("HTTP/1.1 403 Forbidden\r\n" + "Connection: close\r\n\r\n");
  };

  if (req.url !== "/robot") return reject("caminho diferente de /robot");

  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return reject("token invalido ou ausente");
  }

  // O robo reconectou antes de o servidor perceber que a conexao antiga
  // caiu: substitui a antiga em vez de recusar a nova por ate 30 s.
  if (robot) {
    log.warn("Nova conexao autenticada: encerrando a anterior", { de: from });
    robot.terminate();
    robot = undefined;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    robot = ws;
    wss.emit("connection", ws, req);
  });
});

const event = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("touch"),
    pressed: z.boolean().optional(),
    // Firmware ivone-5: "tap" (liga/desliga), "double" (cara diferente), "long" (carinho).
    gesture: z.enum(["tap", "double", "long"]).optional(),
    face: z.string().max(20).optional(),
  }),

  // Robo ligado/desligado pelo toque.
  z.object({ type: z.literal("power"), on: z.boolean() }),

  z.object({
    type: z.literal("text"),
    text: z.string().trim().min(1).max(2000),
  }),

  // Diagnostico enviado pelo firmware (opcional).
  z.object({ type: z.literal("status") }).passthrough(),
  z.object({ type: z.literal("hello") }).passthrough(),
]);

const firmwareStatus = z
  .object({
    fps: z.number(),
    rms: z.number(),
    peak: z.number(),
    clipped: z.number(),
    rawZero: z.number(),
    rawStuck: z.number(),
    rawDc: z.number(),
    i2sErrors: z.number(),
    loopMaxMs: z.number(),
    sendFail: z.number(),
    rssi: z.number(),
    heap: z.number(),
    uptime: z.number(),
    reset: z.string(),
    micReady: z.boolean(),
    firmware: z.string(),
    micShift: z.number(),
    sentFps: z.number(),
    sendsPerSec: z.number(),
    dropped: z.number(),
    queueMax: z.number(),
    batch: z.number(),
  })
  .partial();

let utteranceCounter = 0;

wss.on("connection", (ws, req: { socket?: { remoteAddress?: string } } = {}) => {
  const wsLog = logger("WS");

  wsLog.info(`${WAKE_NAME} conectado`, {
    de: req.socket?.remoteAddress,
    ia: env.GROQ_API_KEY ? "groq" : "sem chave (so regras locais)",
    stt: env.GROQ_STT_MODEL,
    chat: env.GROQ_CHAT_MODEL,
    fireTv: FIRE_TV_ENABLED ? "ativada" : "desativada",
    debugAudio: debugEnabled(),
  });

  let busy = false;
  let alive = true;

  let awakeUntil = 0;
  let lastText = 0;

  let budget = 0;
  let windowStart = Date.now();

  // Diagnostico fisico do microfone.
  const mic = new MicHealth();
  // Suaviza os degraus entre frames (pipocos de audio perdido).
  const joiner = new FrameJoiner();
  const micIssues = new IssueTracker();
  const micLog = logger("MIC");
  micState = { status: "aguardando audio", issues: [] };

  // Estatisticas de recepcao para o log periodico.
  let framesInWindow = 0;
  // Ligado/desligado pelo toque no robo.
  let robotOn = true;
  const setPower = (on: boolean) => {
    if (on === robotOn) return;
    robotOn = on;
    logger("ROBO").info(on ? "Ligado pelo toque: ouvindo de novo" : "Desligado pelo toque: microfone e tela desligados");
    vad.reset();
    speculative = undefined;
    if (!on) {
      sleep();
      clearTimeout(faceTimer);
    }
  };
  let totalFrames = 0;
  let speechStartAt = 0;
  let speechStartFrames = 0;
  let invalidFrames = 0;
  let lastFrameAt = 0;
  let connectedAt = Date.now();

  let faceTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;

  const send = (data: object) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(data));
    }
  };

  const face = (emotion: string, durationMs = 0) => {
    clearTimeout(faceTimer);

    send({ type: "face", emotion, durationMs });
    wsLog.debug("Expressao", { emocao: emotion, duracaoMs: durationMs || undefined });

    if (durationMs > 0) {
      faceTimer = setTimeout(() => face("IDLE"), durationMs);
    }
  };

  function isAwake(): boolean {
    return Date.now() < awakeUntil;
  }

  function sleep(): void {
    awakeUntil = 0;
    clearTimeout(wakeTimer);
  }

  function wake(reason: string, ms = WAKE_TIMEOUT, showFace = true): void {
    clearTimeout(wakeTimer);

    awakeUntil = Date.now() + ms;

    logger("ESCUTA").debug(`Ouvindo por ${ms / 1000} s (pode falar sem o nome)`, {
      motivo: reason,
    });

    if (showFace) face("LISTENING");

    wakeTimer = setTimeout(() => {
      sleep();
      logger("ESCUTA").debug("Tempo de escuta encerrado");
      if (!busy) face("IDLE");
    }, ms);
  }

  // -------------------------------------------------------------------------
  // Fila de frases
  // -------------------------------------------------------------------------

  // Frases capturadas enquanto outra esta sendo processada entram na
  // fila (antes eram descartadas, perdendo o comando dito logo apos o
  // nome). Limite pequeno para nao responder a coisas antigas.
  type Utterance = {
    id: number;
    input: string | Buffer;
    awake: boolean;
    at: number;
    /** Transcricao antecipada (comecou na pausa). */
    first?: Promise<Transcription>;
    vad?: VadSegment & { lossPct?: number };
  };

  const queue: Utterance[] = [];
  const MAX_QUEUE = 3;
  const MAX_AGE = 15000;

  function enqueue(
    input: string | Buffer,
    awake = false,
    vad?: VadSegment & { lossPct?: number },
    first?: Promise<Transcription>,
  ): number {
    const id = ++utteranceCounter;
    queue.push({ id, input, awake, at: Date.now(), vad, first });

    while (queue.length > MAX_QUEUE) {
      const dropped = queue.shift()!;
      logger(`#${dropped.id} FILA`).warn("Fila cheia: frase antiga descartada");
    }

    if (busy) {
      logger(`#${id} FILA`).debug("Aguardando a frase anterior", { naFila: queue.length });
    }

    void drain();
    return id;
  }

  async function drain() {
    if (busy) return;

    busy = true;

    try {
      while (queue.length && ws.readyState === WebSocket.OPEN) {
        const item = queue.shift()!;
        const age = Date.now() - item.at;

        if (age > MAX_AGE) {
          logger(`#${item.id} FILA`).warn("Frase antiga demais, descartada", { idadeMs: age });
          continue;
        }

        await processSpeech(item);
      }
    } finally {
      busy = false;
    }
  }

  // -------------------------------------------------------------------------
  // Processamento de uma frase
  // -------------------------------------------------------------------------

  async function processSpeech(item: Utterance) {
    const ulog = logger(`#${item.id}`);
    const started = performance.now();
    const wasAwake = item.awake || isAwake();
    const isText = typeof item.input === "string";

    const meta: Record<string, unknown> = {
      id: item.id,
      quando: new Date().toISOString(),
      origem: isText ? "texto" : "microfone",
      vad: item.vad,
      ouvindoAntes: wasAwake,
      promptWhisper: isText ? undefined : sttPrompt(),
      modeloStt: isText ? undefined : env.GROQ_STT_MODEL,
    };

    let transcription: Transcription | undefined;
    let decision: Decision | undefined;
    let authorized = false;

    try {
      // 1. Texto ------------------------------------------------------------
      if (typeof item.input === "string") {
        transcription = {
          text: item.input,
          raw: item.input,
          segments: [],
          confidence: "alta",
          minLogprob: 0,
          maxNoSpeech: 0,
          ms: 0,
        };
        ulog.child("TEXTO").debug("Recebido", { texto: item.input });
      } else {
        const stt = ulog.child("STT");
        const { result, second } = await transcribeWithFallback(item.input, {
          vad: item.vad,
          awake: wasAwake,
          log: stt,
          first: item.first,
        });
        if (item.first) meta.antecipada = true;
        transcription = result;
        if (second) meta.segundaTentativa = { ...second, audio: undefined };

        const t = transcription!;

        if (t.rejected) {
          stt.debug("Descartado", {
            motivo: t.rejected,
            bruto: t.raw || undefined,
            ms: t.ms,
            ganho: t.prep?.gain,
          });
        } else {
          stt.debug("Transcrito", {
            texto: t.text,
            modelo: t.model,
            tentativa: t.fallback ? "segunda (so o nome vale)" : undefined,
            conf: t.confidence,
            logprob: t.minLogprob,
            semFala: t.maxNoSpeech,
            ms: t.ms,
            ganho: t.prep?.gain,
          });
        }
      }

      // Fala picotada (audio perdido no caminho): o texto nao e confiavel.
      const lossPct = item.vad?.lossPct ?? 0;
      if (lossPct >= 40 && transcription.text && transcription.confidence !== "baixa") {
        ulog.child("STT").debug("Fala picotada: acoes reais bloqueadas para esta frase", {
          audioPerdido: `${lossPct}%`,
          confOriginal: transcription.confidence,
        });
        transcription = { ...transcription, confidence: "baixa" };
      }

      meta.transcricao = { ...transcription, audio: undefined };

      if (ws.readyState !== WebSocket.OPEN) return;

      // 2. Decisao ----------------------------------------------------------
      decision = decide({
        text: transcription.text,
        confidence: transcription.confidence,
        awake: wasAwake,
        rejected: transcription.rejected,
        raw: transcription.raw,
        clearSpeech: clearSpeech(item.vad),
      });

      // "Ivone, <palavra que nao virou comando>": tenta de novo com os
      // comandos curtos no prompt ("sobe" ouvido como "Flavia").
      if (Buffer.isBuffer(item.input) && wantsCommandHint(transcription.text, decision.kind, item.vad?.durationMs ?? 9999)) {
        const hint = await transcribeCommandHint(item.input, ulog.child("STT dica")).catch(() => null);
        if (hint) {
          meta.dicaDeComando = { antes: transcription.text, depois: hint.text };
          transcription = { ...hint, confidence: hint.confidence === "baixa" ? "media" : hint.confidence };
          decision = decide({
            text: transcription.text,
            confidence: transcription.confidence,
            awake: wasAwake,
            raw: transcription.raw,
            clearSpeech: clearSpeech(item.vad),
          });
        }
      }

      meta.decisao = decision;

      const dlog = ulog.child("DECISAO");
      const heard = "wake" in decision && decision.wake ? decision.wake : undefined;
      const nome = heard ? `${heard.method} "${heard.heard}" (${heard.position})` : undefined;

      switch (decision.kind) {
        case "ignorar":
          dlog.debug("Ignorado", { motivo: decision.reason, nome });
          if (!isAwake()) face("IDLE");
          return;

        case "acordar":
          dlog.debug("So o nome", { nome });
          authorized = true;
          wake(`nome ${nome}`);
          return;

        case "repetir":
          authorized = true;
          dlog.debug("Nao entendi com seguranca, pedindo para repetir", {
            motivo: decision.reason,
            comando: decision.command,
            nome,
          });
          send({
            type: "reaction",
            emotion: "CURIOUS",
            action: "NONE",
            reply: "Não entendi direito. Pode repetir?",
          });
          // Fica ouvindo: a pessoa pode repetir sem dizer o nome.
          wake("pedido para repetir");
          face("CURIOUS", 1500);
          setTimeout(() => {
            if (isAwake() && !busy) face("LISTENING");
          }, 1600);
          return;

        case "acao":
        case "conversa":
          authorized = true;
          dlog.debug(decision.kind === "acao" ? "Comando" : "Conversa", {
            comando: decision.command,
            acao: decision.kind === "acao" ? decision.action : undefined,
            regra: decision.kind === "acao" ? decision.rule : undefined,
            nome: nome ?? "(ja estava ouvindo)",
          });
          break;
      }

      // Frase que as regras nao entenderam: a IA tenta achar um comando de
      // TV ("ta muito alto aqui" -> VOLUME_DOWN).
      if (decision.kind === "conversa" && transcription.confidence !== "baixa") {
        const intent = await interpretCommand(decision.command, ulog.child("IA"));
        if (intent) {
          meta.interpretacaoIa = intent;
          decision = {
            kind: "acao",
            command: decision.command,
            action: intent.action,
            rule: "ia",
            wake: decision.wake,
            params: { app: intent.app, count: intent.count, query: intent.query },
          };
        }
      }

      // Conversa encerra a ativacao; depois de um comando o robo continua
      // ouvindo por 10 s ("mais alto", "de novo", "volta") sem o nome.
      if (decision.kind === "acao") wake("comando seguinte", FOLLOW_UP_MS, false);
      else sleep();

      // "de novo" / "mais": repete o ultimo comando de TV.
      if (decision.kind === "acao" && decision.action === "REPEAT") {
        if (lastAction) {
          decision = { ...decision, action: lastAction.action, params: lastAction.params, rule: "repetir" };
        } else {
          send({ type: "reaction", emotion: "CURIOUS", action: "NONE", reply: "Repetir o que?" });
          face("CURIOUS", REACTION_DURATION);
          return;
        }
      }

      // Acoes do proprio robo (nao vao para a TV).
      if (decision.kind === "acao" && LOCAL_ACTIONS.has(decision.action)) {
        const reply = runLocalAction(decision.action, decision.params ?? {}, ulog);
        meta.reacao = { emotion: "HAPPY", action: decision.action, reply };
        meta.fireTv = "local";
        send({ type: "reaction", emotion: "HAPPY", action: "NONE", reply });
        face("HAPPY", REACTION_DURATION);
        return;
      }

      // 3. Acao na Fire TV ---------------------------------------------------
      if (decision.kind === "acao") {
        lastAction = { action: decision.action, params: decision.params };
        const tv = ulog.child("FIRE TV");
        let reply = "Comando reconhecido!";

        if (FIRE_TV_ENABLED) {
          const t0 = performance.now();
          try {
            // Mostra a reacao ja (resposta rapida); se a TV falhar, corrige.
            const quick = describeAction(decision);
            send({ type: "reaction", emotion: "HAPPY", action: decision.action, reply: quick });
            face("HAPPY", REACTION_DURATION);
            const r = await execute(decision.action, decision.params);
            meta.fireTv = "executado";
            reply = describeAction(decision, r.detail);
            // Ex.: titulo do video encontrado.
            if (reply !== quick) send({ type: "reaction", emotion: "HAPPY", action: "NONE", reply });
            tv.debug("Executado", {
              acao: decision.action,
              app: r.detail,
              ms: Math.round(performance.now() - t0),
            });
            meta.reacao = { emotion: "HAPPY", action: decision.action, reply };
            return;
          } catch (error) {
            const e = explainAdbError(error);
            tv.error(`Falha ao executar ${decision.action}: ${e.message}`, { verificar: e.fix });
            reply = e.code === "SEM_APP" ? "Esse app não está instalado na TV." : "Não consegui falar com a TV.";
            meta.erroFireTv = e.message;
            send({ type: "reaction", emotion: "SAD", action: "NONE", reply });
            face("SAD", REACTION_DURATION);
            return;
          }
        } else {
          meta.fireTv = "desativado";
          tv.debug("Reconhecido, mas FIRE_TV_ENABLED=false (nada executado)", {
            acao: decision.action,
          });
          reply = "Comando reconhecido. Fire TV desativado.";
        }

        const reaction = { emotion: "HAPPY", action: decision.action, reply };
        meta.reacao = reaction;
        send({ type: "reaction", ...reaction });
        face("HAPPY", REACTION_DURATION);
        return;
      }

      // 4. Conversa: expressao pela IA ---------------------------------------
      face("THINKING");

      const { reaction, source } = await react(decision.command, ulog.child("IA"));

      meta.reacao = { ...reaction, fonte: source };

      ulog.child("IA").debug("Reacao", {
        emocao: reaction.emotion,
        resposta: reaction.reply,
        fonte: source,
      });

      if (ws.readyState !== WebSocket.OPEN) return;

      if (reaction.emotion === "IDLE") {
        face("IDLE");
        return;
      }

      send({ type: "reaction", ...reaction });
      face(reaction.emotion, REACTION_DURATION);
    } catch (error) {
      ulog.error("Falha no processamento", { etapa: decision ? "reacao" : "transcricao", erro: error });
      meta.erro = error instanceof Error ? error.message : String(error);

      // Falhas de audio nao geram expressoes aleatorias.
      if (authorized || !isAwake()) face("IDLE");
    } finally {
      const total = Math.round(performance.now() - started);
      meta.tempoTotalMs = total;

      summarize(ulog, item, transcription, decision, meta, total);

      if (!isAwake()) clearTimeout(wakeTimer);

      if (!isText) await saveUtterance(item.id, transcription?.audio, meta);
    }
  }

  // -------------------------------------------------------------------------
  // VAD
  // -------------------------------------------------------------------------

  const vadLog = logger("VAD");
  const warnedAt = new Map<string, number>();
  const once = (key: string, everyMs = 5 * 60_000) => {
    const last = warnedAt.get(key) ?? 0;
    if (Date.now() - last < everyMs) return false;
    warnedAt.set(key, Date.now());
    return true;
  };
  let activatedAtCapture = false;
  let calibrationLogged = false;

  const vad = new Vad(
    {
      ...VAD_DISTANCE_PRESETS[env.VAD_DISTANCE](env.VAD_THRESHOLD),
      silenceMs: env.VAD_SILENCE_MS,
      pauseMs: 240,
    },

    (info) => {
      speculative = undefined;
      warmUp();
      activatedAtCapture = isAwake();
      speechStartAt = Date.now();
      speechStartFrames = totalFrames;
      vadLog.debug("Fala comecou", {
        nivel: info.level,
        limiar: info.start,
        ruido: info.noise,
        ouvindo: activatedAtCapture,
      });
    },

    (pcm, info) => {
      // Quanto audio chegou desde o inicio da fala, comparado ao tempo
      // real. Se o firmware/rede perde frames, a fala chega picotada.
      const wallMs = Date.now() - speechStartAt;
      const receivedMs = (totalFrames - speechStartFrames) * 20;
      const lossPct =
        wallMs >= 1000 ? Math.max(0, Math.min(100, Math.round(100 * (1 - receivedMs / wallMs)))) : 0;

      // Mesmo audio da pausa: aproveita a transcricao que ja comecou.
      const early = speculative && speculative.length === pcm.length ? speculative.promise : undefined;
      speculative = undefined;

      const id = enqueue(pcm, activatedAtCapture, { ...info, lossPct }, early);
      logger(`#${id} VAD`).debug("Frase capturada", {
        duracaoMs: info.durationMs,
        audioPerdido: lossPct >= 10 ? `${lossPct}%` : undefined,
        falaMs: info.speechMs,
        nivelMedio: info.avgSpeechLevel,
        nivelMax: info.maxLevel,
        ruido: info.noise,
        fim: info.reason,
      });

      // Avisos de qualidade: no maximo um de cada a cada 5 min (o resumo
      // de cada frase ja mostra perdido=% e voz=baixa).
      if (lossPct >= 20 && once("perda")) {
        vadLog.error(
          `Fala chegou picotada: ${lossPct}% do audio nao chegou ao servidor (o Whisper vai ouvir outra coisa)`,
          {
            tempoRealMs: wallMs,
            audioRecebidoMs: receivedMs,
            verificar:
              "grave o firmware ivone-3 (envio em lotes); veja no Serial 'Lidos/s' (I2S) e 'enviados/s' (rede)",
          },
        );
      }

      if (info.avgSpeechLevel < 800 && once("voz-baixa")) {
        vadLog.warn(
          "Voz chegando baixa: aproxime-se do microfone ou aumente o ganho no firmware",
          { nivelMedio: info.avgSpeechLevel, recomendado: ">= 1000" },
        );
      }
      if (info.reason === "limite") {
        vadLog.warn("Frase cortada no limite de duracao: ruido alto pode estar segurando o VAD", {
          ruido: info.noise,
          limiarFim: info.end,
        });
      }

      activatedAtCapture = false;
    },

    (reason, info) => {
      vadLog.debug("Som descartado", { motivo: reason, duracaoMs: info.durationMs, nivelMax: info.maxLevel });
      activatedAtCapture = false;
    },
  );

  // Transcricao antecipada: na pausa de 300 ms ja manda ao Whisper. Se a
  // pessoa nao voltar a falar, a frase termina 400 ms depois com o
  // resultado pronto (ou quase).
  let speculative: { length: number; promise: Promise<Transcription> } | undefined;
  vad.onPause = (pcm) => {
    // Perto do limite por minuto da Groq: guarda os pedidos para as frases.
    if (!sttHasRoom()) return;
    const promise = transcribe(pcm, logger("STT").child("antecipada"));
    promise.catch(() => {});
    speculative = { length: pcm.length, promise };
    // Nome ouvido: o rosto "ouvindo" aparece ja, antes do fim da frase.
    promise
      .then((r) => {
        if (!isAwake() && !busy && r.text && findWakeWord(r.text)) face("LISTENING");
      })
      .catch(() => {});
  };

  // Log periodico: o firmware esta mandando audio? Em que nivel?
  const meterTimer = setInterval(() => {
    const frames = framesInWindow;
    framesInWindow = 0;
    // Desligado pelo toque: sem audio de proposito, nada a diagnosticar.
    if (!robotOn) {
      vad.meter();
      return;
    }

    const m = vad.meter();
    const sinceConnect = Date.now() - connectedAt;

    if (!calibrationLogged && vad.isCalibrated) {
      calibrationLogged = true;
      vadLog.info("Ruido do ambiente calibrado", {
        ruido: m.noise,
        limiarInicio: m.start,
        limiarFim: m.end,
      });
      if (m.noise > 800) {
        vadLog.warn("Ruido muito alto: TV, ventilador ou microfone saturado?", { ruido: m.noise });
      }
    }

    if (sinceConnect > METER_INTERVAL * 1.5) {
      if (frames === 0) {
        wsLog.warn("Nenhum audio recebido nos ultimos 5 s (firmware parou de enviar?)", {
          ultimoFrameHaMs: lastFrameAt ? Date.now() - lastFrameAt : "nunca",
        });
      }
      // Taxa fora de 50 frames/s e reportada pelo diagnostico do microfone (FRAMES).
    }

    // Problemas fisicos do microfone: loga so quando aparecem/somem.
    const fps = sinceConnect > METER_INTERVAL * 1.5 ? Math.round(frames / (METER_INTERVAL / 1000)) : undefined;
    mic.noteJoins(joiner.takeJoins(), METER_INTERVAL / 1000);
    const report = micIssues.update(mic.evaluate(fps));

    for (const issue of [...report.added, ...report.reminded]) {
      const fn = issue.severity === "falha" ? micLog.error : micLog.warn;
      fn(`${issue.code}: ${issue.message}`, { ...issue.data, verificar: issue.fix });
    }
    for (const issue of report.resolved) {
      micLog.info(`${issue.code} resolvido`, { problema: issue.message });
    }

    micState = {
      status: micIssues.status(),
      issues: micIssues.current(),
      at: new Date().toISOString(),
    };

    if (invalidFrames) {
      wsLog.warn("Frames de audio com tamanho errado descartados", {
        quantidade: invalidFrames,
        esperado: `multiplo de ${FRAME} bytes (ate ${MAX_FRAMES_PER_MESSAGE} frames)`,
      });
      invalidFrames = 0;
    }

    if (enabled("debug") && frames) {
      vadLog.debug("Nivel do microfone", {
        ruido: m.noise,
        medio: m.avgLevel,
        max: m.maxLevel,
        limiarInicio: m.start,
        limiarFim: m.end,
        falando: m.speaking,
        fps: Math.round(frames / (METER_INTERVAL / 1000)),
      });
    }
  }, METER_INTERVAL);

  // -------------------------------------------------------------------------
  // WebSocket
  // -------------------------------------------------------------------------

  ws.on("pong", () => {
    alive = true;
  });

  const heartbeat = setInterval(() => {
    if (!alive) {
      wsLog.warn("Robo nao respondeu ao ping: encerrando conexao");
      ws.terminate();
      return;
    }

    alive = false;
    ws.ping();
  }, 15000);

  ws.on("message", (data, binary) => {
    const now = Date.now();

    if (now - windowStart >= 1000) {
      windowStart = now;
      budget = 0;
    }

    if (++budget > 100) {
      wsLog.warn("Mais de 100 mensagens/s: conexao encerrada (rate limit)");
      ws.close(1008, "Rate limit");
      return;
    }

    try {
      if (binary) {
        const frames = splitFrames(Buffer.from(data as Buffer));

        if (!frames) {
          invalidFrames++;
          return;
        }

        lastFrameAt = now;

        if (!robotOn) return;

        for (const b of frames) {
          framesInWindow++;
          totalFrames++;
          mic.push(b);

          // Sempre escuta, mesmo processando: o robo nao tem voz
          // (sem TTS), entao nao ha risco de ouvir a si mesmo.
          vad.push(joiner.process(b));
        }

        return;
      }

      const e = event.parse(JSON.parse(data.toString()));

      if (e.type === "status" || e.type === "hello") {
        const st = firmwareStatus.parse(e) as FirmwareStatus & { firmware?: string; micShift?: number };

        if (e.type === "hello") {
          mic.firmwareHello(st);
          const on = (e as { on?: unknown }).on;
          if (typeof on === "boolean") setPower(on);
          micLog.info("Firmware conectado", {
            versao: st.firmware,
            ultimoReinicio: st.reset,
            micIniciado: st.micReady,
            micShift: st.micShift,
            wifi: st.rssi !== undefined ? `${st.rssi} dBm` : undefined,
          });
        } else {
          mic.firmwareStatus(st);
          micLog.debug("Status do firmware", { ...st });
        }
        return;
      }

      if (e.type === "power") {
        setPower(e.on);
        return;
      }

      if (e.type === "touch") {
        wsLog.info(`Toque: ${e.gesture === "double" ? "2 toques" : e.gesture === "long" ? "carinho" : "toque"}`, { cara: e.face });
        // Firmware antigo (sem gestos): so uma reacao.
        if (!e.gesture && e.pressed && !busy && !isAwake()) face("HAPPY", 1800);
        return;
      }

      if (now - lastText >= 1000) {
        lastText = now;
        enqueue(e.text, isAwake());
      } else {
        wsLog.warn("Texto ignorado: mais de 1 por segundo");
      }
    } catch (error) {
      wsLog.warn("Mensagem invalida", {
        erro: error instanceof Error ? error.message.slice(0, 200) : String(error),
        conteudo: binary ? undefined : data.toString().slice(0, 120),
      });
    }
  });

  ws.on("error", (error) => {
    wsLog.error("Erro na conexao", { erro: error });
    ws.terminate();
  });

  ws.on("close", (code, reason) => {
    wsLog.info(`${WAKE_NAME} desconectado`, {
      codigo: code,
      motivo: reason.toString() || undefined,
      conectadoS: Math.round((Date.now() - connectedAt) / 1000),
    });

    clearInterval(heartbeat);
    clearInterval(meterTimer);
    clearTimeout(faceTimer);
    clearTimeout(wakeTimer);

    vad.reset();
    queue.length = 0;
    micState = { status: "desconectado", issues: [] };

    if (robot === ws) {
      robot = undefined;
    }
  });

  face("IDLE");
});

server.listen(env.PORT, env.HOST, () => {
  log.info(`KYSONA online na porta ${env.PORT}`, {
    nome: WAKE_NAME,
    promptWhisper: sttPrompt(),
    segundaTentativa: fallbackModel() || "desligada",
    logs: process.env.LOG_LEVEL || "info",
    gravacoes: debugEnabled() ? "debug/" : "desligadas",
  });
  startFireTvMonitor();
});
