import { test } from "node:test";
import assert from "node:assert/strict";

import { readFileSync, readdirSync } from "node:fs";

import { wav, Vad, FRAME, HighPass, rms, prepareForStt, readWav } from "../src/audio.js";
import {
  localReaction,
  named,
  findWakeWord,
  removeWakeWord,
  matchAction,
  resolveAction,
} from "../src/personality.js";
import { cleanTranscript, validTranscript, rejectTranscript, confidenceOf } from "../src/ai.js";
import { decide } from "../src/decide.js";

// Gerador deterministico para ruido reproduzivel.
function rng(seed = 1) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

const rand = rng();

function noiseFrame(amp: number, dc = 0): Buffer {
  const b = Buffer.alloc(FRAME);
  for (let i = 0; i < FRAME; i += 2) {
    b.writeInt16LE(Math.round(dc + (rand() * 2 - 1) * amp), i);
  }
  return b;
}

let phase = 0;
function voiceFrame(amp: number, dc = 0): Buffer {
  const b = Buffer.alloc(FRAME);
  for (let i = 0; i < FRAME; i += 2) {
    phase += (2 * Math.PI * 220) / 16000;
    const v = Math.sin(phase) * amp + Math.sin(phase * 3.1) * amp * 0.4;
    b.writeInt16LE(Math.round(dc + v + (rand() * 2 - 1) * 60), i);
  }
  return b;
}

function run(frames: Buffer[], threshold = 150) {
  const out: Buffer[] = [];
  let starts = 0;
  const v = new Vad(threshold, () => starts++, (p) => out.push(p));
  for (const f of frames) v.push(f);
  return { out, starts };
}

const repeat = (n: number, f: () => Buffer) => Array.from({ length: n }, f);

test("WAV header", () => {
  const b = wav(Buffer.alloc(640));
  assert.equal(b.readUInt32LE(24), 16000);
  assert.equal(b.readUInt32LE(40), 640);
});

test("high-pass removes DC offset", () => {
  const f = new HighPass();
  let last = Buffer.alloc(0);
  for (let i = 0; i < 100; i++) last = f.process(noiseFrame(0, 3000));
  assert.ok(rms(last) < 30, `residual ${rms(last)}`);
});

test("VAD detects one utterance in noise and ends it", () => {
  const { out, starts } = run([
    ...repeat(60, () => noiseFrame(150)),
    ...repeat(60, () => voiceFrame(1500)),
    ...repeat(60, () => noiseFrame(150)),
  ]);
  assert.equal(starts, 1);
  assert.equal(out.length, 1);
  const seconds = out[0].length / 32000;
  assert.ok(seconds > 1.2 && seconds < 2.2, `captured ${seconds}s`);
});

test("VAD ignores isolated clicks", () => {
  const frames = repeat(200, () => noiseFrame(120));
  for (let i = 40; i < 200; i += 15) frames[i] = noiseFrame(8000);
  const { out, starts } = run(frames);
  assert.equal(starts, 0);
  assert.equal(out.length, 0);
});

test("VAD still ends speech when noise has clicks", () => {
  const tail = repeat(80, () => noiseFrame(120));
  for (let i = 0; i < tail.length; i += 7) tail[i] = noiseFrame(1500);
  const { out } = run([
    ...repeat(60, () => noiseFrame(120)),
    ...repeat(50, () => voiceFrame(1500)),
    ...tail,
  ]);
  assert.equal(out.length, 1);
});

test("VAD works with DC offset from the microphone", () => {
  const { out } = run([
    ...repeat(60, () => noiseFrame(100, 4000)),
    ...repeat(50, () => voiceFrame(1200, 4000)),
    ...repeat(60, () => noiseFrame(100, 4000)),
  ]);
  assert.equal(out.length, 1);
});

test("VAD keeps a fast second phrase", () => {
  const { out } = run([
    ...repeat(60, () => noiseFrame(120)),
    ...repeat(30, () => voiceFrame(1500)),
    ...repeat(40, () => noiseFrame(120)),
    ...repeat(40, () => voiceFrame(1500)),
    ...repeat(60, () => noiseFrame(120)),
  ]);
  assert.equal(out.length, 2);
});

test("STT preparation amplifies quiet speech without clipping", () => {
  const quiet = Buffer.concat(repeat(50, () => voiceFrame(400)));
  const loudClick = Buffer.concat([quiet, noiseFrame(32000)]);
  const out = prepareForStt(loudClick).subarray(6400, 6400 + quiet.length);
  assert.ok(rms(out) > rms(quiet) * 4, "gain applied");
  let peak = 0;
  for (let i = 0; i < out.length; i += 2) peak = Math.max(peak, Math.abs(out.readInt16LE(i)));
  assert.ok(peak < 32767);
});

test("VAD calibration survives a click when the robot connects", () => {
  const frames = [
    ...repeat(8, () => noiseFrame(120)),
    ...repeat(4, () => noiseFrame(15000)),
    ...repeat(60, () => noiseFrame(120)),
    ...repeat(50, () => voiceFrame(700)),
    ...repeat(60, () => noiseFrame(120)),
  ];
  const { out } = run(frames);
  assert.equal(out.length, 1);
});

// --- Corpus de audio (tests/audio/mic): VAD sem rede --------------------

const MIC = "tests/audio/mic";

test("VAD finds exactly one phrase in every recorded test phrase", () => {
  const files = readdirSync(MIC).filter((f) => f.endsWith(".wav"));
  assert.ok(files.length >= 40, "corpus de audio presente");

  for (const f of files) {
    const pcm = readWav(readFileSync(`${MIC}/${f}`));
    const found: Buffer[] = [];
    const v = new Vad(150, () => {}, (p) => found.push(p));
    for (let i = 0; i + FRAME <= pcm.length; i += FRAME) v.push(pcm.subarray(i, i + FRAME));
    for (let i = 0; i < 60; i++) v.push(Buffer.alloc(FRAME));

    assert.equal(found.length, f.startsWith("neg-ruido") ? 0 : 1, f);
  }
});

test("readWav accepts WAV files with extra header chunks", () => {
  const dir = "tests/audio/clean";
  const f = readdirSync(dir).find((x) => x.endsWith(".wav"))!;
  const pcm = readWav(readFileSync(`${dir}/${f}`));
  assert.ok(pcm.length > 16000);
  assert.throws(() => readWav(Buffer.from("not a wav file at all....")));
});

// --- Nome -------------------------------------------------------------------

test("wake word: spellings Whisper produced in tests/audio", () => {
  for (const t of [
    "Ivone, abre o Netflix",
    "Ivone abriu Netflix.",
    "Yvonne, tudo bem?",
    "Iwone coloca no YouTube.",
    "Fivone, pausa o vídeo.",
    "Vone, pausa o vídeo.",
    "Oi, Vone. Tudo bem?",
    "E aí, Vone? Quero ver Netflix.",
    "E a Vone abre o Netflix.",
    "Ô Ivone, boa noite",
    "- Ivone.",
    "Abre o YouTube, Ivone.",
    "Abre o Youtube, Fivone.",
    "Abre o YouTube e voe.",
    "I vone, boa noite",
    "Ivoni, sobe",
    "Ivonne, volta",
  ]) {
    assert.ok(named(t), t);
  }
});

test("wake word: phrases that must NOT wake the robot", () => {
  for (const t of [
    "A Ivonette chegou em casa.",
    "Ivonete, vem aqui",
    "abre o Netflix",
    "NETFLIX, Youtube, Fire Stick.",
    "Hoje o dia está muito bonito.",
    "E você, tudo bem?",
    "E vou comprar pão",
    "Clica no ícone do app",
    "Eu quero que voe alto",
    "O fone está sem bateria",
    "Ivo, vem cá",
  ]) {
    assert.ok(!named(t), t);
  }
});

test("wake word removal keeps accents and drops greetings", () => {
  assert.equal(removeWakeWord("Ivone, você está bonita"), "você está bonita");
  assert.equal(removeWakeWord("Oi Ivone"), "");
  assert.equal(removeWakeWord("E aí, Vone? Quero ver Netflix."), "Quero ver Netflix.");
  assert.equal(removeWakeWord("Abre o YouTube, Ivone."), "Abre o YouTube.");
  assert.equal(removeWakeWord("Netflix, Ivone, abre aí"), "Netflix, abre aí");
  assert.equal(findWakeWord("Abre o YouTube e voe.")?.method, "aproximado");
  assert.equal(findWakeWord("Ivone, sobe")?.method, "exato");
});

// --- Comandos ---------------------------------------------------------------

test("commands: many ways of saying the same thing", () => {
  const cases: [string, string][] = [
    ["abre o Netflix", "NETFLIX"],
    ["abriu Netflix", "NETFLIX"],
    ["coloca no YouTube", "YOUTUBE"],
    ["bota o youtube aí", "YOUTUBE"],
    ["quero ver Netflix", "NETFLIX"],
    ["vamos assistir Netflix", "NETFLIX"],
    ["pode abrir o YouTube?", "YOUTUBE"],
    ["YouTube", "YOUTUBE"],
    ["o Netflix", "NETFLIX"],
    ["pausa o vídeo", "PLAY_PAUSE"],
    ["pausa", "PLAY_PAUSE"],
    ["dá play", "PLAY_PAUSE"],
    ["continua", "PLAY_PAUSE"],
    ["para o filme", "PLAY_PAUSE"],
    ["volta", "BACK"],
    ["volte", "BACK"],
    ["volta pro início", "HOME"],
    ["vai pra tela inicial", "HOME"],
    ["sobe", "UP"],
    ["pra cima", "UP"],
    ["desce", "DOWN"],
    ["vai pra direita", "RIGHT"],
    ["esquerda", "LEFT"],
    ["ok", "OK"],
    ["seleciona", "OK"],
    ["confirma", "OK"],
  ];
  for (const [t, a] of cases) assert.equal(resolveAction(t), a, t);
});

test("commands: things that must NOT trigger an action", () => {
  for (const t of [
    "não abre o Netflix",
    "você gosta de Netflix?",
    "boa noite",
    "você está bonita hoje",
    "eu te amo",
    "para com isso",
    "tudo bem?",
  ]) {
    assert.equal(resolveAction(t), "NONE", t);
  }
});

test("compliment and command guard", () => {
  assert.equal(localReaction("Você está bonito hoje").emotion, "SHY");
  assert.equal(localReaction("abre Netflix").action, "NONE");
  assert.equal(localReaction("Ivone abre Netflix").action, "NETFLIX");
});

// --- Transcricao ------------------------------------------------------------

test("whisper hallucinations are removed", () => {
  assert.ok(!validTranscript(cleanTranscript("Legendas pela comunidade Amara.org")));
  assert.ok(!validTranscript(cleanTranscript("Obrigado por assistir!")));
  assert.equal(
    cleanTranscript("Ivone, boa noite. Legendas pela comunidade Amara.org"),
    "ivone, boa noite.",
  );
  assert.equal(cleanTranscript("Ivone, você é linda"), "Ivone, você é linda");
});

test("noise-like transcripts and prompt echo are rejected", () => {
  // Ruido real virou estes textos nos testes.
  assert.ok(rejectTranscript("E aí"));
  assert.ok(rejectTranscript("."));
  assert.ok(rejectTranscript("Obrigado."));
  // O bug relatado: o Whisper devolveu o proprio prompt antigo.
  const oldPrompt = "Ivone. Português do Brasil. Netflix, YouTube, Fire Stick.";
  assert.equal(rejectTranscript("NETFLIX, Youtube, Fire Stick.", oldPrompt), "eco do prompt do Whisper");
  // Com o prompt atual ("Ivone."), dizer so o nome continua valendo.
  assert.equal(rejectTranscript("Ivone.", "Ivone."), null);
  assert.equal(rejectTranscript("Ivone, boa noite.", "Ivone."), null);
});

test("confidence levels", () => {
  assert.equal(confidenceOf(-0.3, 0.01), "alta");
  assert.equal(confidenceOf(-0.7, 0.1), "media");
  assert.equal(confidenceOf(-1.1, 0.1), "baixa");
  assert.equal(confidenceOf(-0.3, 0.8), "baixa");
});

// --- Decisao ----------------------------------------------------------------

test("decide: real actions need confidence", () => {
  assert.equal(decide({ text: "Ivone, abre o Netflix", confidence: "alta", awake: false }).kind, "acao");
  assert.equal(decide({ text: "Ivone, abre o Netflix", confidence: "media", awake: false }).kind, "acao");
  assert.equal(decide({ text: "Ivone, abre o Netflix", confidence: "baixa", awake: false }).kind, "repetir");
  // Nome aproximado + confianca media: pede para repetir.
  assert.equal(decide({ text: "Abre o YouTube e voe.", confidence: "media", awake: false }).kind, "repetir");
  assert.equal(decide({ text: "Abre o YouTube e voe.", confidence: "alta", awake: false }).kind, "acao");
});

test("decide: wake, listening window and ignored speech", () => {
  assert.equal(decide({ text: "Ivone.", confidence: "alta", awake: false }).kind, "acordar");
  assert.equal(decide({ text: "pausa", confidence: "alta", awake: false }).kind, "ignorar");
  assert.equal(decide({ text: "pausa", confidence: "alta", awake: true }).kind, "acao");
  // Ouvindo, mas o Whisper inseguro e sem nome: provavelmente a TV.
  assert.equal(decide({ text: "pausa", confidence: "baixa", awake: true }).kind, "ignorar");
  assert.equal(decide({ text: "", confidence: "baixa", awake: true, rejected: "x" }).kind, "ignorar");
  assert.equal(decide({ text: "NETFLIX, Youtube, Fire Stick.", confidence: "alta", awake: false }).kind, "ignorar");
  assert.equal(decide({ text: "Ivone, boa noite", confidence: "alta", awake: false }).kind, "conversa");
  assert.equal(decide({ text: "Ivone, sua avó", confidence: "baixa", awake: false }).kind, "repetir");
});

// --- Diagnostico fisico do microfone ----------------------------------------

import { MicHealth, IssueTracker } from "../src/mic-health.js";

function healthOf(frames: Buffer[], fps?: number) {
  const h = new MicHealth();
  for (const f of frames) h.push(f);
  return h.evaluate(fps).map((i) => i.code);
}

function constantFrame(v: number): Buffer {
  const b = Buffer.alloc(FRAME);
  for (let i = 0; i < FRAME; i += 2) b.writeInt16LE(v, i);
  return b;
}

test("mic: no power / disconnected SD -> SEM_SINAL", () => {
  assert.deepEqual(healthOf(repeat(100, () => Buffer.alloc(FRAME))), ["SEM_SINAL"]);
});

test("mic: stuck value (no clock) -> TRAVADO", () => {
  assert.deepEqual(healthOf(repeat(100, () => constantFrame(-1))), ["TRAVADO"]);
});

test("mic: everything at the limit -> SATURADO falha", () => {
  const codes = healthOf(repeat(100, () => {
    const b = Buffer.alloc(FRAME);
    for (let i = 0; i < FRAME; i += 2) b.writeInt16LE(rand() < 0.5 ? 32767 : -32768, i);
    return b;
  }));
  assert.ok(codes.includes("SATURADO"), codes.join());
});

test("mic: almost no signal (weak power) -> MUDO", () => {
  assert.ok(healthOf(repeat(100, () => noiseFrame(1.5))).includes("MUDO"));
});

test("mic: holes of exact zeros (bad contact) -> QUEDAS", () => {
  const frames = repeat(100, () => noiseFrame(300));
  for (let i = 0; i < 100; i += 10) frames[i].fill(0, 100, 300);
  assert.ok(healthOf(frames).includes("QUEDAS"));
});

test("mic: repeated buffers -> REPETIDO", () => {
  const f = noiseFrame(300);
  const frames = repeat(100, () => noiseFrame(300));
  for (let i = 0; i < 100; i += 3) frames[i] = f;
  for (let i = 1; i < 100; i += 3) frames[i] = f;
  assert.ok(healthOf(frames).includes("REPETIDO"));
});

test("mic: periodic electrical clicks -> INTERFERENCIA", () => {
  const frames = repeat(300, () => noiseFrame(80));
  // estalo de 5 ms a cada 60 ms (3 frames), como na gravacao real
  for (let i = 0; i < 300; i += 3) {
    for (let j = 0; j < 80; j++) frames[i].writeInt16LE(Math.round((rand() * 2 - 1) * 400), j * 2);
  }
  const h = new MicHealth();
  for (const f of frames) h.push(f);
  const p = h.periodicInterference();
  assert.ok(p && p.periodMs % 60 === 0, JSON.stringify(p));
});

test("mic: normal background noise and speech -> no problems", () => {
  assert.deepEqual(
    healthOf([...repeat(150, () => noiseFrame(80)), ...repeat(50, () => voiceFrame(1500)), ...repeat(100, () => noiseFrame(80))], 50),
    [],
  );
});

test("mic: frame rate and firmware status problems", () => {
  assert.ok(healthOf(repeat(50, () => noiseFrame(80)), 30).includes("FRAMES"));

  const h = new MicHealth();
  for (const f of repeat(50, () => noiseFrame(80))) h.push(f);
  h.firmwareHello({ reset: "brownout" });
  h.firmwareStatus({ rawZero: 1, rssi: -82, loopMaxMs: 150 });
  const codes = h.evaluate(50).map((i) => i.code);
  for (const c of ["BROWNOUT", "SEM_SINAL", "WIFI_FRACO", "LOOP_LENTO"]) assert.ok(codes.includes(c), c);
});

test("mic: real robot recording shows the 60 ms interference", () => {
  const pcm = readWav(readFileSync("tests/audio/mic/real-gravacao-robo.wav"));
  const h = new MicHealth();
  for (let i = 0; i + FRAME <= pcm.length; i += FRAME) h.push(pcm.subarray(i, i + FRAME));
  const p = h.periodicInterference();
  assert.ok(p && p.periodMs % 60 === 0, JSON.stringify(p));
});

test("issue tracker logs only changes", () => {
  const t = new IssueTracker(60000);
  const issue = { code: "X", severity: "alerta" as const, message: "m", fix: "f" };
  assert.equal(t.update([issue], 0).added.length, 1);
  assert.equal(t.update([issue], 1000).added.length, 0);
  assert.equal(t.update([issue], 61000).reminded.length, 1);
  assert.equal(t.status(), "alerta");
  assert.equal(t.update([], 62000).resolved.length, 1);
  assert.equal(t.status(), "ok");
});

// --- Envio em lotes e perda de audio -----------------------------------------

import { splitFrames } from "../src/audio.js";

test("batched messages are split into 640-byte frames", () => {
  assert.equal(splitFrames(Buffer.alloc(640))?.length, 1);
  assert.equal(splitFrames(Buffer.alloc(6400))?.length, 10);
  assert.equal(splitFrames(Buffer.alloc(641)), null);
  assert.equal(splitFrames(Buffer.alloc(0)), null);
  assert.equal(splitFrames(Buffer.alloc(640 * 26)), null);
});

test("mic: tells network loss apart from microphone (I2S) loss", () => {
  const run = (status: object, serverFps: number) => {
    const h = new MicHealth();
    for (const f of repeat(50, () => noiseFrame(80))) h.push(f);
    h.firmwareStatus(status);
    return h.evaluate(serverFps).map((i) => i.code);
  };
  // O ESP32 captura 50/s mas so 8 chegam: rede (caso do log real).
  assert.ok(run({ fps: 50, sentFps: 8 }, 8).includes("REDE"));
  // O proprio I2S entrega pouco.
  assert.ok(run({ fps: 20 }, 20).includes("I2S_LENTO"));
  // Fila cheia no ESP32.
  assert.ok(run({ fps: 50, dropped: 40, queueMax: 50 }, 50).includes("AUDIO_DESCARTADO"));
  // Tudo certo.
  assert.deepEqual(run({ fps: 50, sentFps: 50, dropped: 0 }, 50), []);
});

// --- "Ivone" ouvido como "E ai" e apps mal escritos ---------------------------

test("'E ai' wakes the robot only with clear speech and never runs an action", () => {
  const base = { confidence: "alta" as const, awake: false };
  // Frase inteira "E ai." (descartada como ruido pelo STT) com fala clara: acorda.
  assert.equal(
    decide({ ...base, text: "", raw: "E aí.", rejected: "frase tipica de ruido", clearSpeech: true }).kind,
    "acordar",
  );
  // Mesmo texto vindo de ruido/audio picotado: ignora.
  assert.equal(
    decide({ ...base, text: "", raw: "E aí.", rejected: "frase tipica de ruido", clearSpeech: false }).kind,
    "ignorar",
  );
  // Trecho descartado por nao parecer fala: ignora.
  assert.equal(
    decide({ ...base, text: "", raw: "E aí.", rejected: "todos os trechos descartados (x)", clearSpeech: true }).kind,
    "ignorar",
  );
  // "E ai, abre o Netflix": pede para repetir (nunca executa).
  const d = decide({ ...base, text: "E aí, abre o Netflix.", clearSpeech: true });
  assert.equal(d.kind, "repetir");
  // "E ai, tudo bem?" (conversa entre pessoas): ignora.
  assert.equal(decide({ ...base, text: "E aí, tudo bem?", clearSpeech: true }).kind, "ignorar");
  // Ja ouvindo: a frase segue o fluxo normal.
  assert.notEqual(decide({ ...base, awake: true, text: "E aí, abre o Netflix.", clearSpeech: true }).kind, "acordar");
});

test("misheard app names still match", () => {
  for (const [t, a] of [
    ["Ivone, abre o Metflix", "NETFLIX"],
    ["Ivone, coloca o Netflics", "NETFLIX"],
    ["Ivone, abre o Iutubi", "YOUTUBE"],
    ["Ivone, abre o you tubi", "YOUTUBE"],
    ["Ivone, abre o Youtub", "YOUTUBE"],
  ] as const) {
    assert.equal(matchAction(t).action, a, t);
  }
  for (const t of ["Ivone, abre a janela", "Ivone, net de casa", "Ivone, abre o notebook"]) {
    assert.equal(matchAction(t).action, "NONE", t);
  }
});
