// Gravacoes de depuracao (DEBUG_AUDIO=true).
//
// Guarda so as ultimas DEBUG_AUDIO_KEEP frases (padrao 10). Cada uma vira
// dois arquivos em debug/:
//   20261213-192201-12.wav   audio exatamente como foi ao Whisper
//   20261213-192201-12.json  nivel do VAD, transcricao, decisao e tempos
//
// Esses arquivos podem ser reavaliados offline com `npm run replay -- debug`
// e copiados para tests/audio para virarem casos de teste.

import { mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { logger } from "./log.js";

const DIR = "debug";
function keep(): number {
  const n = Number(process.env.DEBUG_AUDIO_KEEP ?? 10);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 10;
}

const log = logger("DEBUG");

export function debugEnabled(): boolean {
  return process.env.DEBUG_AUDIO === "true";
}

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(
    d.getMinutes(),
  )}${p(d.getSeconds())}`;
}

export async function saveUtterance(
  id: number,
  audio: Buffer | undefined,
  meta: Record<string, unknown>,
): Promise<void> {
  if (!debugEnabled()) return;

  try {
    await mkdir(DIR, { recursive: true });

    const base = join(DIR, `${stamp()}-${id}`);

    if (audio) {
      await writeFile(`${base}.wav`, audio);
      // Copia da ultima frase, no lugar de sempre.
      await writeFile("debug-audio.wav", audio);
    }

    await writeFile(
      `${base}.json`,
      JSON.stringify(meta, (_k, v) => (Buffer.isBuffer(v) ? undefined : v), 2),
    );

    log.debug("Frase salva", { arquivo: `${base}.${audio ? "wav/json" : "json"}` });

    await prune();
  } catch (error) {
    log.warn("Nao foi possivel salvar a gravacao de depuracao", { erro: error });
  }
}

async function prune() {
  const files = (await readdir(DIR)).filter((f) => /^\d{8}-\d{6}-\d+\.(wav|json)$/.test(f)).sort();
  const bases = [...new Set(files.map((f) => f.replace(/\.(wav|json)$/, "")))];

  for (const base of bases.slice(0, Math.max(0, bases.length - keep()))) {
    for (const ext of ["wav", "json"]) {
      await unlink(join(DIR, `${base}.${ext}`)).catch(() => {});
    }
  }
}
