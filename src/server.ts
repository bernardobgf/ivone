import express from "express";

import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";

import { env } from "./config.js";
import { Vad, FRAME } from "./audio.js";
import { react, transcribe } from "./ai.js";
import { named, removeWakeWord, WAKE_NAME } from "./personality.js";
import { execute } from "./firestick.js";

const app = express();

app.disable("x-powered-by");

const server = createServer(app);

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 4096,
});

let robot: WebSocket | undefined;

const WAKE_TIMEOUT = 8000;
const REACTION_DURATION = 3500;

// Ativar somente apos configurar o Fire Stick.
const FIRE_TV_ENABLED = process.env.FIRE_TV_ENABLED === "true";

app.get("/health", (_req, res) => {
  res.json({
    status: "online",

    robotConnected: robot?.readyState === WebSocket.OPEN,

    aiConfigured: !!env.GROQ_API_KEY,

    wakeWord: WAKE_NAME,

    fireTvEnabled: FIRE_TV_ENABLED,
  });
});

server.on("upgrade", (req, socket, head) => {
  const supplied = Buffer.from(req.headers.authorization ?? "");

  const expected = Buffer.from("Bearer " + env.ROBOT_TOKEN);

  if (
    req.url !== "/robot" ||
    supplied.length !== expected.length ||
    !timingSafeEqual(supplied, expected) ||
    robot
  ) {
    socket.end("HTTP/1.1 403 Forbidden\r\n" + "Connection: close\r\n\r\n");

    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    robot = ws;
    wss.emit("connection", ws);
  });
});

const event = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("touch"),
    pressed: z.boolean(),
  }),

  z.object({
    type: z.literal("text"),
    text: z.string().trim().min(1).max(2000),
  }),
]);

wss.on("connection", (ws) => {
  console.log("[WS] KYSONA conectado");

  let busy = false;
  let alive = true;

  let awakeUntil = 0;
  let lastText = 0;

  let budget = 0;
  let windowStart = Date.now();

  let faceTimer: ReturnType<typeof setTimeout> | undefined;

  let wakeTimer: ReturnType<typeof setTimeout> | undefined;

  const send = (data: object) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(data));
    }
  };

  const face = (emotion: string, durationMs = 0) => {
    clearTimeout(faceTimer);

    send({
      type: "face",
      emotion,
      durationMs,
    });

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

  function wake(): void {
    clearTimeout(wakeTimer);

    awakeUntil = Date.now() + WAKE_TIMEOUT;

    console.log("[WAKE] Kysona ativado");

    face("LISTENING");

    wakeTimer = setTimeout(() => {
      sleep();

      console.log("[WAKE] Tempo encerrado");

      if (!busy) {
        face("IDLE");
      }
    }, WAKE_TIMEOUT);
  }

  // Frases capturadas enquanto outra esta sendo processada entram na
  // fila (antes eram descartadas, perdendo o comando dito logo apos o
  // nome). Limite pequeno para nao responder a coisas antigas.
  type Utterance = { input: string | Buffer; awake: boolean; at: number };
  const queue: Utterance[] = [];
  const MAX_QUEUE = 3;
  const MAX_AGE = 15000;

  function enqueue(input: string | Buffer, awake = false) {
    queue.push({ input, awake, at: Date.now() });

    while (queue.length > MAX_QUEUE) queue.shift();

    void drain();
  }

  async function drain() {
    if (busy) return;

    busy = true;

    try {
      while (queue.length && ws.readyState === WebSocket.OPEN) {
        const item = queue.shift()!;

        if (Date.now() - item.at > MAX_AGE) continue;

        await processSpeech(item.input, item.awake);
      }
    } finally {
      busy = false;
    }
  }

  async function processSpeech(
    input: string | Buffer,
    activatedAtCapture = false,
  ) {
    const wasAwake = activatedAtCapture || isAwake();

    let authorized = false;

    try {
      // Nao altera a expressao durante
      // a verificacao inicial do audio.

      const transcriptionStart = performance.now();

      const text = typeof input === "string" ? input : await transcribe(input);

      console.log(
        `[PERFORMANCE] Whisper: ${(
          performance.now() - transcriptionStart
        ).toFixed(0)} ms`,
      );

      if (ws.readyState !== WebSocket.OPEN) {
        return;
      }

      if (!text) {
        if (!isAwake()) {
          face("IDLE");
        }

        return;
      }

      const hasWakeWord = named(text);

      if (!hasWakeWord && !wasAwake) {
        console.log("[WAKE] Ignorado: nome nao detectado");

        return;
      }

      authorized = true;

      const command = hasWakeWord ? removeWakeWord(text) : text.trim();

      // Usuario falou somente "Kysona".
      if (hasWakeWord && !command) {
        wake();
        return;
      }

      if (!command) return;

      // Cada ativacao aceita um comando.
      sleep();

      console.log("[COMANDO]", command);

      face("THINKING");

      const reactionStart = performance.now();

      const result = await react(`${WAKE_NAME}, ${command}`);

      console.log(
        `[PERFORMANCE] Interpretacao: ${(
          performance.now() - reactionStart
        ).toFixed(0)} ms`,
      );

      if (ws.readyState !== WebSocket.OPEN) {
        return;
      }

      if (result.action !== "NONE") {
        if (FIRE_TV_ENABLED) {
          await execute(result.action);
        } else {
          console.log("[FIRE TV] Comando reconhecido:", result.action);

          result.reply = "Comando reconhecido. Fire TV desativado.";
        }
      }

      if (result.emotion === "IDLE") {
        face("IDLE");
        return;
      }

      send({
        type: "reaction",
        ...result,
      });

      face(result.emotion, REACTION_DURATION);
    } catch (error) {
      console.error(
        "[PROCESSAMENTO]",
        error instanceof Error ? error.message : error,
      );

      // Falhas de audio nao geram
      // expressoes aleatorias.

      if (authorized || !isAwake()) {
        face("IDLE");
      }
    } finally {
      if (!isAwake()) {
        clearTimeout(wakeTimer);
      }
    }
  }

  let activatedAtCapture = false;

  const vad = new Vad(
    {
      threshold: env.VAD_THRESHOLD,
      silenceMs: env.VAD_SILENCE_MS,
    },

    () => {
      activatedAtCapture = isAwake();

      // Nao exibe LISTENING aqui.
      // Somente apos reconhecer o nome.
    },

    (pcm) => {
      enqueue(pcm, activatedAtCapture);

      activatedAtCapture = false;
    },
  );

  ws.on("pong", () => {
    alive = true;
  });

  const heartbeat = setInterval(() => {
    if (!alive) {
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
      ws.close(1008, "Rate limit");
      return;
    }

    try {
      if (binary) {
        const b = Buffer.from(data as Buffer);

        if (b.length !== FRAME) {
          throw new Error("Invalid audio frame");
        }

        // Sempre escuta, mesmo processando: o robo nao tem voz
        // (sem TTS), entao nao ha risco de ouvir a si mesmo.
        vad.push(b);

        return;
      }

      const e = event.parse(JSON.parse(data.toString()));

      if (e.type === "touch") {
        if (e.pressed && !busy && !isAwake()) {
          face("HAPPY", 1800);
        }

        return;
      }

      if (now - lastText >= 1000) {
        lastText = now;

        enqueue(e.text);
      }
    } catch (error) {
      console.warn("[WS] Mensagem invalida", error);
    }
  });

  ws.on("error", (error) => {
    console.error("[WS]", error.message);
    ws.terminate();
  });

  ws.on("close", (code, reason) => {
    console.log("[WS] KYSONA desconectado", code, reason.toString());

    clearInterval(heartbeat);
    clearTimeout(faceTimer);
    clearTimeout(wakeTimer);

    vad.reset();
    queue.length = 0;

    if (robot === ws) {
      robot = undefined;
    }
  });

  face("IDLE");
});

server.listen(env.PORT, env.HOST, () => {
  console.log(`KYSONA online :${env.PORT}`);

  console.log(`[WAKE] Aguardando a palavra ${WAKE_NAME}`);
});
