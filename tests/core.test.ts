import { test } from "node:test";
import assert from "node:assert/strict";

import { wav, Vad, FRAME, HighPass, rms, prepareForStt } from "../src/audio.js";
import {
  localReaction,
  named,
  removeWakeWord,
  resolveAction,
} from "../src/personality.js";
import { cleanTranscript, validTranscript } from "../src/ai.js";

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

test("wake word variants", () => {
  for (const t of [
    "Ivone, abre o Netflix",
    "Ivone abre o Netflix",
    "Yvonne, tudo bem?",
    "Oi, Ivone!",
    "Ô Ivone, boa noite",
    "E aí, Ivone, tudo bem?",
    "- Ivone.",
    "Abre o YouTube, Ivone.",
    "I vone, boa noite",
  ]) {
    assert.ok(named(t), t);
  }

  for (const t of ["Ivonete, vem aqui", "abre o Netflix", "Eu vi o novo filme"]) {
    assert.ok(!named(t), t);
  }
});

test("wake word removal keeps accents", () => {
  assert.equal(removeWakeWord("Ivone, você está bonita"), "você está bonita");
  assert.equal(removeWakeWord("Oi Ivone"), "");
  assert.equal(removeWakeWord("Abre o YouTube, Ivone."), "Abre o YouTube");
  assert.equal(resolveAction("Abre o YouTube, Ivone."), "YOUTUBE");
});

test("compliment and command guard", () => {
  assert.equal(localReaction("Você está bonito hoje").emotion, "SHY");
  assert.equal(localReaction("abre Netflix").action, "NONE");
  assert.equal(localReaction("Ivone abre Netflix").action, "NETFLIX");
});

test("whisper hallucinations are removed", () => {
  assert.ok(!validTranscript(cleanTranscript("Legendas pela comunidade Amara.org")));
  assert.ok(!validTranscript(cleanTranscript("Obrigado por assistir!")));
  assert.equal(
    cleanTranscript("Ivone, boa noite. Legendas pela comunidade Amara.org"),
    "ivone, boa noite.",
  );
  assert.equal(cleanTranscript("Ivone, você é linda"), "Ivone, você é linda");
});
