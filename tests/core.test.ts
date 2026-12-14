import { test } from "node:test";
import assert from "node:assert/strict";

import { readFileSync, readdirSync } from "node:fs";

import { VAD_DISTANCE_PRESETS, wav, Vad, FRAME, HighPass, rms, prepareForStt, readWav } from "../src/audio.js";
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
    // Padrao do servidor: modo "longe", 600 ms de silencio.
    const v = new Vad({ ...VAD_DISTANCE_PRESETS.longe(150), silenceMs: 600 }, () => {}, (p) => found.push(p));
    const early: Buffer[] = [];
    v.onPause = (p) => early.push(p);
    for (let i = 0; i + FRAME <= pcm.length; i += FRAME) v.push(pcm.subarray(i, i + FRAME));
    for (let i = 0; i < 60; i++) v.push(Buffer.alloc(FRAME));

    assert.equal(found.length, f.startsWith("neg-ruido") ? 0 : 1, f);
    // A transcricao antecipada usa exatamente o audio final.
    if (found.length) assert.equal(early.at(-1)?.length, found[0].length, `${f} antecipada`);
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

// --- Pipocos: emendas entre frames -----------------------------------------------

import { FrameJoiner } from "../src/audio.js";

function sineFrames(count: number, freq = 220, amp = 3000, skip: number[] = []): Buffer[] {
  const out: Buffer[] = [];
  for (let f = 0; f < count; f++) {
    if (skip.includes(f)) continue; // frame perdido
    const b = Buffer.alloc(FRAME);
    for (let i = 0; i < FRAME / 2; i++) {
      const n = f * (FRAME / 2) + i;
      b.writeInt16LE(Math.round(amp * Math.sin((2 * Math.PI * freq * n) / 16000)), i * 2);
    }
    out.push(b);
  }
  return out;
}

test("frame joiner leaves continuous audio untouched", () => {
  const j = new FrameJoiner();
  for (const f of sineFrames(100)) assert.equal(j.process(f), f);
  assert.equal(j.takeJoins(), 0);
});

test("frame joiner smooths the click left by a lost frame", () => {
  const j = new FrameJoiner();
  // 223 Hz: cada frame perdido deixa um degrau grande na emenda.
  const frames = sineFrames(40, 223, 8000, [10, 20, 21, 30]);
  const out = frames.map((f) => j.process(f));
  assert.ok(j.takeJoins() >= 3);

  const jump = (a: Buffer, b: Buffer) => Math.abs(b.readInt16LE(0) - a.readInt16LE(FRAME - 2));
  const worstBefore = Math.max(...frames.slice(1).map((f, i) => jump(frames[i], f)));
  const worstAfter = Math.max(...out.slice(1).map((f, i) => jump(out[i], f)));
  assert.ok(worstBefore > 3000, `antes ${worstBefore}`);
  assert.ok(worstAfter < 1000, `depois ${worstAfter}`);
});

test("mic: frequent pops are reported", () => {
  const h = new MicHealth();
  for (const f of repeat(50, () => noiseFrame(80))) h.push(f);
  h.noteJoins(20, 5);
  assert.ok(h.evaluate(50).some((i) => i.code === "PIPOCOS"));
  h.noteJoins(0, 5);
  assert.ok(!h.evaluate(50).some((i) => i.code === "PIPOCOS"));
});

// --- Comandos de TV ---------------------------------------------------------------

test("TV power, volume and mute commands", () => {
  for (const [t, a] of [
    ["Ivone, liga a TV", "POWER_ON"],
    ["Ivone, liga a televisão", "POWER_ON"],
    ["Ivone, liga", "POWER_ON"],
    ["Ivone, desliga a TV", "POWER_OFF"],
    ["Ivone, desliga", "POWER_OFF"],
    ["Ivone, aumenta o volume", "VOLUME_UP"],
    ["Ivone, sobe o volume", "VOLUME_UP"],
    ["Ivone, mais alto", "VOLUME_UP"],
    ["Ivone, abaixa o volume", "VOLUME_DOWN"],
    ["Ivone, diminui o som", "VOLUME_DOWN"],
    ["Ivone, volume pra baixo", "VOLUME_DOWN"],
    ["Ivone, tira o som", "MUTE"],
    ["Ivone, silencia", "MUTE"],
    ["Ivone, liga o Netflix", "NETFLIX"],
    ["Ivone, sobe", "UP"],
  ] as const) {
    assert.equal(matchAction(t).action, a, t);
  }
  for (const t of [
    "Ivone, não desliga a TV",
    "Ivone, liga pra minha mãe depois",
    "Ivone, apaga a luz do quarto",
    "Ivone, acorda",
  ]) {
    assert.equal(matchAction(t).action, "NONE", t);
  }
});

test("adb errors become a cause and a fix", async () => {
  const { explainAdbError } = await import("../src/firestick.js");
  assert.equal(explainAdbError(Object.assign(new Error("spawn adb ENOENT"), { code: "ENOENT" })).code, "SEM_ADB");
  assert.equal(explainAdbError({ stdout: "failed to authenticate to 192.168.0.5:5555" }).code, "NAO_AUTORIZADO");
  assert.equal(
    explainAdbError({ stdout: "cannot connect to 192.168.0.5:5555: No connection could be made (10061)" }).code,
    "SEM_RESPOSTA",
  );
  assert.equal(explainAdbError({ stderr: "error: device offline" }).code, "OFFLINE");
  assert.equal(explainAdbError({ stderr: "error: device '192.168.0.5:5555' not found" }).code, "DESCONECTADA");
});

// --- Fire TV com ADB simulado ------------------------------------------------------

test("fire tv: connects, opens Netflix with the Fire TV launcher and reconnects when offline", async () => {
  const ft = await import("../src/firestick.js");
  process.env.FIRE_TV_ADDRESS ??= "";
  const { env } = await import("../src/config.js");
  (env as { FIRE_TV_ADDRESS: string }).FIRE_TV_ADDRESS = "192.168.0.5:5555";

  let connected = false;
  let offlineOnce = true;
  const calls: string[] = [];
  const fail = (stderr: string) => Promise.reject(Object.assign(new Error("adb failed"), { stdout: "", stderr }));

  ft._setAdbRunner(async (args) => {
    const cmd = args.join(" ");
    calls.push(cmd);
    if (args[0] === "connect") {
      connected = true;
      return { stdout: "connected to 192.168.0.5:5555", stderr: "" };
    }
    if (args[0] === "disconnect") return { stdout: "", stderr: "" };
    if (args.includes("get-state")) return connected ? { stdout: "device", stderr: "" } : fail("error: device not found");
    if (args.includes("shell")) {
      if (!connected) return fail("error: device '192.168.0.5:5555' not found");
      if (cmd.includes("keyevent 224") && offlineOnce) {
        offlineOnce = false;
        connected = false;
        return fail("error: device offline");
      }
      if (cmd.includes("pm list packages")) return { stdout: "package:com.netflix.ninja\npackage:com.amazon.tv.launcher\npackage:com.globo.globotv\n", stderr: "" };
      if (cmd.includes("resolve-activity") && cmd.includes("com.globo.globotv") && cmd.includes("LEANBACK")) {
        return { stdout: "priority=0 preferredOrder=0\ncom.globo.globotv/.tv.MainActivity\n", stderr: "" };
      }
      // Como numa Fire TV real: so a categoria LEANBACK abre o app.
      if (cmd.includes("monkey") && cmd.includes(".LAUNCHER")) return fail("** No activities found to run, monkey aborted.");
      if (cmd.includes("monkey")) return { stdout: "Events injected: 1", stderr: "" };
      if (cmd.includes("dumpsys window")) return { stdout: "  mCurrentFocus=Window{1 u0 com.netflix.ninja/.MainActivity}", stderr: "" };
      return { stdout: "", stderr: "" };
    }
    return { stdout: "", stderr: "" };
  });

  try {
    const r = await ft.execute("NETFLIX");
    assert.equal(r.detail, "Netflix");
    assert.ok(calls.some((c) => c.startsWith("connect")), "conectou sozinho");
    assert.ok(calls.filter((c) => c.startsWith("connect")).length >= 2, "reconectou apos offline");
    assert.ok(calls.some((c) => c.includes("LEANBACK_LAUNCHER")));

    await ft.execute("VOLUME_UP", { count: 3 });
    assert.ok(calls.at(-1)!.endsWith("input keyevent 24 24 24"));

    // App do catalogo pela activity resolvida (sem monkey).
    const g = await ft.execute("OPEN_APP", { app: "GLOBOPLAY" });
    assert.equal(g.detail, "Globoplay");
    assert.ok(calls.some((c) => c.includes("am start -n com.globo.globotv/.tv.MainActivity")));

    // App fora do catalogo, pelo nome falado.
    await ft.execute("OPEN_APP", { app: "globotv" });

    await assert.rejects(ft.execute("OPEN_APP", { app: "DISNEY" }), (e: Error & { code?: string }) => e.code === "SEM_APP");

    await assert.rejects(ft.execute("YOUTUBE"), (e: Error & { code?: string }) => e.code === "SEM_APP");
  } finally {
    ft._setAdbRunner();
  }
});

test("fire tv: unauthorized TV gives a clear fix", async () => {
  const ft = await import("../src/firestick.js");
  ft._setAdbRunner(async (args) => {
    if (args[0] === "connect") return { stdout: "failed to authenticate to 192.168.0.5:5555", stderr: "" };
    if (args[0] === "version") return { stdout: "Android Debug Bridge version 1.0.41", stderr: "" };
    return Promise.reject(Object.assign(new Error("x"), { stdout: "", stderr: "error: device unauthorized." }));
  });
  try {
    const s = await ft.checkFireTv();
    assert.equal(s.ok, false);
    assert.equal(s.code, "NAO_AUTORIZADO");
    assert.match(s.fix ?? "", /Permitir/);
  } finally {
    ft._setAdbRunner();
  }
});


// --- Mais comandos -------------------------------------------------------------------

test("apps, counts, YouTube search and media commands", () => {
  const cases: [string, string, Partial<{ app: string; count: number; query: string }>?][] = [
    ["Ivone, abre o Globoplay", "OPEN_APP", { app: "GLOBOPLAY" }],
    ["Ivone, coloca a Disney", "OPEN_APP", { app: "DISNEY" }],
    ["Ivone, abre o Prime Video", "OPEN_APP", { app: "PRIME_VIDEO" }],
    ["Ivone, abre o Max", "OPEN_APP", { app: "MAX" }],
    ["Ivone, Spotify", "OPEN_APP", { app: "SPOTIFY" }],
    ["Ivone, abre o YouTube Kids", "OPEN_APP", { app: "YOUTUBE_KIDS" }],
    ["Ivone, abre as configurações", "OPEN_APP", { app: "SETTINGS" }],
    ["Ivone, abre o app do Telecine", "OPEN_APP", { app: "TELECINE" }],
    ["Ivone, abre o aplicativo zapping", "OPEN_APP", { app: "zapping" }],
    ["Ivone, aumenta o volume 3 vezes", "VOLUME_UP", { count: 3 }],
    ["Ivone, abaixa o volume cinco vezes", "VOLUME_DOWN", { count: 5 }],
    ["Ivone, tá muito alto", "VOLUME_DOWN"],
    ["Ivone, desce três vezes", "DOWN", { count: 3 }],
    ["Ivone, procura receita de bolo no YouTube", "YOUTUBE_SEARCH", { query: "receita de bolo" }],
    ["Ivone, coloca música do Queen no YouTube", "YOUTUBE_SEARCH", { query: "musica do queen" }],
    ["Ivone, próximo episódio", "NEXT"],
    ["Ivone, avança", "FAST_FORWARD"],
    ["Ivone, volta um pouco", "REWIND"],
    ["Ivone, liga a legenda", "CAPTIONS"],
    ["Ivone, abre o menu", "MENU"],
    ["Ivone, fecha isso", "BACK"],
    ["Ivone, abre o Netflix, não, o YouTube", "YOUTUBE"],
  ];
  for (const [t, action, params] of cases) {
    const m = matchAction(t);
    assert.equal(m.action, action, t);
    for (const [k, v] of Object.entries(params ?? {})) assert.equal((m as Record<string, unknown>)[k], v, `${t} ${k}`);
  }
  for (const t of ["Ivone, não abre o Netflix", "Ivone, o Max chegou", "Ivone, a Globo falou disso ontem na novela das nove"]) {
    assert.equal(matchAction(t).action, "NONE", t);
  }
});

test("follow-up and approximate name with medium confidence still act", () => {
  const d = decide({ text: "Ivoni, aumenta o volume", confidence: "media", awake: false });
  assert.equal(d.kind, "acao");
  assert.equal(decide({ text: "Ivoni, aumenta o volume", confidence: "baixa", awake: false }).kind, "repetir");
});

// --- Acoes especificas ------------------------------------------------------------

test("specific actions: videos, seconds, timer, repeat, time", () => {
  const cases: [string, string, Record<string, unknown>?][] = [
    ["Ivone, toca o vídeo do gato caindo", "YOUTUBE_SEARCH", { play: true, query: "gato caindo" }],
    ["Ivone, coloca a música Evidências", "YOUTUBE_SEARCH", { play: true, query: "musica evidencias" }],
    ["Ivone, coloca Evidências no YouTube", "YOUTUBE_SEARCH", { play: true, query: "evidencias" }],
    ["Ivone, procura receita de bolo no YouTube", "YOUTUBE_SEARCH", { play: false }],
    ["Ivone, volta 30 segundos", "REWIND", { count: 3 }],
    ["Ivone, avança 2 minutos", "FAST_FORWARD", { count: 12 }],
    ["Ivone, desliga a TV em 30 minutos", "SLEEP_TIMER", { minutes: 30 }],
    ["Ivone, desliga a TV daqui a meia hora", "SLEEP_TIMER", { minutes: 30 }],
    ["Ivone, desliga a TV daqui a uma hora e meia", "SLEEP_TIMER", { minutes: 90 }],
    ["Ivone, cancela o timer", "CANCEL_TIMER"],
    ["Ivone, não desliga mais a TV", "CANCEL_TIMER"],
    ["de novo", "REPEAT"],
    ["Ivone, mais", "REPEAT"],
    ["Ivone, que horas são?", "TIME"],
    ["Ivone, que dia é hoje?", "DATE"],
    ["Ivone, desliga a TV", "POWER_OFF"],
  ];
  for (const [t, action, params] of cases) {
    const m = matchAction(t);
    assert.equal(m.action, action, t);
    for (const [k, v] of Object.entries(params ?? {})) assert.equal((m as Record<string, unknown>)[k], v, `${t} ${k}`);
  }
});

test("STT switches model when the daily Groq quota is exhausted", async () => {
  const { transcribe } = await import("../src/ai.js");
  const realFetch = globalThis.fetch;
  const models: string[] = [];
  globalThis.fetch = (async (_url: string, init: { body: FormData }) => {
    const model = String(init.body.get("model"));
    models.push(model);
    if (model === "whisper-large-v3") {
      return new Response("Rate limit reached ... requests per day (RPD)", { status: 429, headers: { "retry-after": "3600" } });
    }
    return Response.json({ text: "Ivone, pausa", segments: [{ text: "Ivone, pausa", avg_logprob: -0.2, no_speech_prob: 0.01, compression_ratio: 1 }] });
  }) as typeof fetch;
  try {
    const pcm = Buffer.alloc(32000);
    for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(Math.round(3000 * Math.sin(i / 10)), i);
    const r1 = await transcribe(pcm, undefined, "whisper-large-v3");
    assert.equal(r1.model, "whisper-large-v3-turbo");
    const r2 = await transcribe(pcm, undefined, "whisper-large-v3");
    assert.equal(r2.model, "whisper-large-v3-turbo");
    // O modelo esgotado foi tentado uma vez so (sem novas tentativas).
    assert.equal(models.filter((m) => m === "whisper-large-v3").length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("fire tv: 'desliga a TV' asks the TV to power off over HDMI-CEC, then sleeps", async () => {
  const ft = await import("../src/firestick.js");
  const keys: string[] = [];
  let awake = true;
  ft._setAdbRunner(async (args) => {
    const cmd = args.join(" ");
    if (args[0] === "connect") return { stdout: "connected to 192.168.0.5:5555", stderr: "" };
    if (args.includes("get-state")) return { stdout: "device", stderr: "" };
    if (cmd.includes("dumpsys power")) return { stdout: `mWakefulness=${awake ? "Awake" : "Asleep"}\n`, stderr: "" };
    const k = cmd.match(/keyevent ([\d ]+)/);
    if (k) {
      keys.push(k[1].trim());
      if (k[1].includes("223")) awake = false;
    }
    return { stdout: "", stderr: "" };
  });
  const before = process.env.TV_POWER_OFF;
  try {
    delete process.env.TV_POWER_OFF;
    await ft.execute("POWER_OFF");
    assert.deepEqual(keys, ["177", "223"]);

    keys.length = 0;
    process.env.TV_POWER_OFF = "sleep";
    await ft.execute("POWER_OFF");
    assert.deepEqual(keys, ["223"]);
  } finally {
    if (before === undefined) delete process.env.TV_POWER_OFF;
    else process.env.TV_POWER_OFF = before;
    ft._setAdbRunner();
  }
});

test("common Whisper mishearings of short commands are corrected", () => {
  const cases: [string, string][] = [
    ["Ivone. Ivone. Causa o vídeo.", "PLAY_PAUSE"],
    ["Ivone, sob.", "UP"],
    ["Ivone, desse.", "DOWN"],
    ["Ivone, okay.", "OK"],
    ["Ivone, abre o net flix", "NETFLIX"],
    ["Ivone, sobre o filme", "NONE"],
    ["Ivone, disse que sim", "NONE"],
    ["Ivone, o que é isso?", "NONE"],
  ];
  for (const [t, a] of cases) assert.equal(matchAction(t).action, a, t);
});

test("short unknown command after the name gets a second, hinted transcription", async () => {
  const { wantsCommandHint, COMMAND_HINT_PROMPT, rejectTranscript } = await import("../src/ai.js");
  assert.equal(wantsCommandHint("Ivone, Flávia.", "conversa", 1500), true);
  assert.equal(wantsCommandHint("Ivone, sua avó.", "repetir", 1500), true);
  assert.equal(wantsCommandHint("Ivone, você está muito bonita hoje.", "conversa", 2500), false);
  assert.equal(wantsCommandHint("Ivone.", "acordar", 800), false);
  assert.equal(wantsCommandHint("Flávia chegou", "ignorar", 1500), false);
  assert.equal(wantsCommandHint("Ivone, Flávia.", "conversa", 4000), false);
  // Na tentativa com dica, "Ivone, sobe." parece eco do prompt: so passa com o eco liberado.
  assert.notEqual(rejectTranscript("Ivone, sobe.", COMMAND_HINT_PROMPT), null);
  assert.equal(rejectTranscript("Ivone, sobe.", ""), null);
});
