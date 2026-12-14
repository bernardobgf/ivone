// Reavalia gravacoes pelo mesmo pipeline do robo, sem robo e sem Fire TV:
//   VAD -> ganho -> Whisper -> nome -> comando -> decisao
//
// Uso:
//   npm run replay -- tests/audio/mic              (pasta)
//   npm run replay -- debug                        (gravacoes do servidor)
//   npm run replay -- arquivo.wav --verbose        (com logs de debug)
//   npm run replay -- tests/audio/mic --filtro=@r0 --sem-stt
//   npm run diagnose -- gravacao.wav               (so diagnostico do microfone)
//
// Opcoes:
//   --sem-stt     so roda o VAD (nao chama a Groq)
//   --direto      nao roda o VAD: manda o arquivo inteiro ao Whisper
//                 (automatico para gravacoes de debug/, que ja sao a frase)
//   --filtro=TXT  so arquivos cujo nome contem TXT
//   --pausa=MS    pausa entre chamadas ao Whisper (padrao 3100, limite da Groq)
//   --verbose     logs detalhados
//
// Resultado esperado: tests/audio/phrases.tsv (nome<TAB>frase falada).
// Arquivos "neg-*" sem frase esperam ser ignorados.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string) =>
  args.find((a) => a.startsWith(`--${name}=`))?.split("=").slice(1).join("=");

process.env.LOG_LEVEL ??= flag("verbose") ? "debug" : "warn";
// Replay nunca grava em debug/.
process.env.DEBUG_AUDIO = "false";

const { Vad, VAD_DISTANCE_PRESETS, readWav, FRAME } = await import("./audio.js");
const { transcribeWithFallback, wantsCommandHint, transcribeCommandHint } = await import("./ai.js");
const { MicHealth } = await import("./mic-health.js");
type VadSegment = import("./audio.js").VadSegment;
const { decide, clearSpeech } = await import("./decide.js");
const { env } = await import("./config.js");

type Expectation = { phrase?: string; kind: string; action: string };

function loadPhrases(): Map<string, string> {
  const map = new Map<string, string>();
  const file = "tests/audio/phrases.tsv";
  if (!existsSync(file)) return map;

  for (const line of readFileSync(file, "utf8").replace(/^﻿/, "").split(/\r?\n/)) {
    const [key, phrase] = line.split("\t");
    if (key && phrase) map.set(key.trim(), phrase.trim());
  }
  return map;
}

const phrases = loadPhrases();

function expectationFor(file: string): Expectation | undefined {
  const key = basename(file).replace(/\.wav$/i, "").replace(/@.*$/, "");
  const phrase = phrases.get(key);

  if (phrase) {
    const d = decide({ text: phrase, confidence: "alta", awake: false });
    return { phrase, kind: d.kind, action: "action" in d ? d.action : "NONE" };
  }

  if (key.startsWith("neg-")) return { kind: "ignorar", action: "NONE" };
  return undefined;
}

function collect(paths: string[]): string[] {
  const out: string[] = [];
  for (const p of paths) {
    if (!existsSync(p)) {
      console.error(`Nao encontrado: ${p}`);
      continue;
    }
    if (statSync(p).isDirectory()) {
      for (const f of readdirSync(p).sort()) {
        if (f.toLowerCase().endsWith(".wav")) out.push(join(p, f));
      }
    } else {
      out.push(p);
    }
  }
  const filter = option("filtro");
  return filter ? out.filter((f) => basename(f).includes(filter)) : out;
}

type Capture = { pcm: Buffer; info: string; vad?: VadSegment };

function captures(pcm: Buffer): Capture[] {
  const found: Capture[] = [];
  const vad = new Vad(
    { ...VAD_DISTANCE_PRESETS[env.VAD_DISTANCE](env.VAD_THRESHOLD), silenceMs: env.VAD_SILENCE_MS },
    () => {},
    (p, i) =>
      found.push({
        pcm: p,
        info: `${(i.durationMs / 1000).toFixed(1)}s nivel=${i.avgSpeechLevel} ruido=${i.noise}`,
        vad: i,
      }),
  );

  const silence = Buffer.alloc(FRAME);
  for (let i = 0; i + FRAME <= pcm.length; i += FRAME) vad.push(pcm.subarray(i, i + FRAME));
  for (let i = 0; i < 60; i++) vad.push(silence);

  return found;
}

const files = collect(args.filter((a) => !a.startsWith("--")));

if (!files.length) {
  console.log("Uso: npm run replay -- <arquivos.wav ou pastas> [--sem-stt] [--direto] [--verbose]");
  process.exit(1);
}

const noStt = flag("sem-stt");
const pause = Number(option("pausa") ?? 3100);

if (!noStt && !env.GROQ_API_KEY) {
  console.error("GROQ_API_KEY ausente: use --sem-stt para testar so o VAD.");
  process.exit(1);
}

let ok = 0;
let partial = 0;
let wrong = 0;
let unknown = 0;
let calls = 0;

const color = (c: string, s: string) => (process.stdout.isTTY ? `\x1b[${c}m${s}\x1b[0m` : s);

for (const file of files) {
  const name = basename(file);
  let pcm: Buffer;

  try {
    pcm = readWav(readFileSync(file));
  } catch (error) {
    console.log(`${name}: ${color("31", "ERRO")} ${(error as Error).message}`);
    continue;
  }

  const fromDebug = existsSync(join(dirname(file), name.replace(/\.wav$/i, ".json")));
  const direct = flag("direto") || fromDebug;
  const caps: Capture[] = direct ? [{ pcm, info: "arquivo inteiro" }] : captures(pcm);
  const expected = expectationFor(file);

  console.log(`\n${color("1", name)}${expected?.phrase ? `  (falado: "${expected.phrase}")` : ""}`);

  // Diagnostico fisico do microfone (gravacoes de debug/ ja vem com ganho,
  // entao nivel/saturacao delas nao refletem o microfone).
  if (!fromDebug) {
    const health = new MicHealth();
    for (let i = 0; i + FRAME <= pcm.length; i += FRAME) health.push(pcm.subarray(i, i + FRAME));
    const issues = health.evaluate();
    console.log(
      `  Microfone: ${
        issues.length
          ? issues
              .map((i) => color(i.severity === "falha" ? "31" : "33", `${i.code} (${i.message})`))
              .join("; ")
          : color("32", "sem problemas detectados")
      }`,
    );
    if (flag("verbose")) for (const i of issues) console.log(`    -> ${i.fix}`, i.data ?? "");
  }

  if (!caps.length) {
    console.log("  VAD: nenhuma fala detectada");
  }

  let finalKind = "ignorar";
  let finalAction = "NONE";
  let awake = false;

  for (const [i, cap] of caps.entries()) {
    const prefix = caps.length > 1 ? `  [${i + 1}/${caps.length}]` : " ";

    if (noStt) {
      console.log(`${prefix} VAD: ${cap.info}`);
      continue;
    }

    if (calls++ > 0) await new Promise((r) => setTimeout(r, pause));

    try {
      const { result: t, first } = await transcribeWithFallback(cap.pcm, {
        vad: cap.vad,
        awake,
        cooldownMs: 0,
      });
      if (t.fallback) calls++;
      let d = decide({
        text: t.text,
        confidence: t.confidence,
        awake,
        rejected: t.rejected,
        raw: first.raw,
        clearSpeech: cap.vad ? clearSpeech(cap.vad) : true,
      });
      let hintNote = "";
      if (wantsCommandHint(t.text, d.kind, cap.vad?.durationMs ?? cap.pcm.length / 32)) {
        calls++;
        const hint = await transcribeCommandHint(cap.pcm);
        hintNote = `    dica de comando: ${hint ? JSON.stringify(hint.text) : "nada"}\n`;
        if (hint) {
          d = decide({
            text: hint.text,
            confidence: hint.confidence === "baixa" ? "media" : hint.confidence,
            awake,
            raw: hint.raw,
            clearSpeech: cap.vad ? clearSpeech(cap.vad) : true,
          });
        }
      }
      const action = "action" in d ? d.action : "NONE";
      const wake = "wake" in d && d.wake ? ` nome=${d.wake.method}:"${d.wake.heard}"` : "";

      console.log(
        `${prefix} VAD: ${cap.info}\n` +
          `    Whisper: ${JSON.stringify(first.raw)} conf=${first.confidence} logprob=${first.minLogprob.toFixed(
            2,
          )}${first.rejected ? ` descartado="${first.rejected}"` : ""}\n` +
          (t.fallback ? `    2a tentativa (${t.model}): ${JSON.stringify(t.raw)} -> so o nome vale\n` : "") +
          hintNote +
          `    Decisao: ${d.kind}${action !== "NONE" ? ` acao=${action}` : ""}${wake}${
            "reason" in d ? ` motivo="${d.reason}"` : ""
          }`,
      );

      if (d.kind === "acordar" || d.kind === "repetir") awake = true;
      // A frase "mais importante" do arquivo define o resultado.
      if (d.kind !== "ignorar" || finalKind === "ignorar") {
        finalKind = d.kind;
        finalAction = action;
      }
    } catch (error) {
      console.log(`${prefix} ${color("31", "ERRO")} ${(error as Error).message}`);
      finalKind = "erro";
    }
  }

  if (noStt) continue;

  if (!expected) {
    unknown++;
    console.log(`  Resultado: ${finalKind} (sem frase esperada para comparar)`);
    continue;
  }

  const same = finalKind === expected.kind && finalAction === expected.action;
  const asked = finalKind === "repetir" && expected.kind !== "ignorar";

  if (same) ok++;
  else if (asked) partial++;
  else wrong++;

  console.log(
    `  Resultado: ${
      same ? color("32", "OK") : asked ? color("33", "PEDIU PARA REPETIR") : color("31", "ERRADO")
    }  esperado=${expected.kind}${expected.action !== "NONE" ? `/${expected.action}` : ""} obtido=${finalKind}${
      finalAction !== "NONE" ? `/${finalAction}` : ""
    }`,
  );
}

if (!noStt) {
  const total = ok + partial + wrong;
  console.log(
    `\nResumo: ${ok}/${total} certos, ${partial} pediram para repetir, ${wrong} errados` +
      (unknown ? `, ${unknown} sem frase esperada` : ""),
  );
}
