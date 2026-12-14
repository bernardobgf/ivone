// Decide o que fazer com uma frase transcrita. Funcao pura: usada pelo
// servidor, pela ferramenta de replay e pelos testes.

import {
  findWakeWord,
  removeWakeWord,
  matchAction,
  findWakeAlias,
  type WakeMatch,
  type Reaction,
} from "./personality.js";
import type { Confidence } from "./ai.js";
import type { VadSegment } from "./audio.js";

export type ActionParams = { app?: string; count?: number; query?: string; play?: boolean; minutes?: number };

/** Fala clara e completa: nivel bem acima do ruido e quase sem audio perdido. */
export function clearSpeech(v?: VadSegment & { lossPct?: number }): boolean {
  if (!v) return false;
  return v.speechMs >= 250 && v.avgSpeechLevel >= v.noise * 3 && (v.lossPct ?? 0) < 30;
}

export type Decision =
  | { kind: "ignorar"; reason: string; wake?: WakeMatch | null }
  /** So o nome: fica ouvindo o proximo comando. */
  | { kind: "acordar"; wake: WakeMatch }
  /** Entendeu algo, mas sem seguranca: pede para repetir. */
  | {
      kind: "repetir";
      reason: string;
      command: string;
      action: Reaction["action"];
      wake: WakeMatch | null;
    }
  /** Comando para a Fire TV. */
  | {
      kind: "acao";
      command: string;
      action: Exclude<Reaction["action"], "NONE">;
      rule: string;
      wake: WakeMatch | null;
      params?: ActionParams;
    }
  /** Conversa: a IA escolhe a expressao. */
  | { kind: "conversa"; command: string; wake: WakeMatch | null };

export type DecideInput = {
  text: string;
  /** Confianca do Whisper; texto digitado conta como "alta". */
  confidence: Confidence;
  /** O robo ja estava ouvindo (disseram "Ivone" antes)? */
  awake: boolean;
  /** Motivo do descarte da transcricao, se houver. */
  rejected?: string;
  /** Texto bruto do Whisper (antes do descarte). */
  raw?: string;
  /** O VAD ouviu fala clara e completa (nao ruido nem audio picotado). */
  clearSpeech?: boolean;
};

export function decide(input: DecideInput): Decision {
  const { text, awake, clearSpeech } = input;

  // "Ivone" ouvido como "E ai": so vale com fala clara, sem o robo ja estar
  // ouvindo e sem o nome de verdade no texto.
  const usable = !input.rejected || input.rejected === "frase tipica de ruido";
  if (!awake && clearSpeech && usable && !findWakeWord(text)) {
    const alias = findWakeAlias(input.raw || text);
    if (alias) {
      const wake: WakeMatch = {
        heard: alias.heard,
        method: "aproximado",
        distance: 2,
        position: "inicio",
        start: 0,
        end: 0,
        firstToken: 0,
        lastToken: 0,
      };

      if (!alias.rest) return { kind: "acordar", wake };

      // "E ai, abre o Netflix": provavel "Ivone, abre o Netflix", mas sem
      // certeza do nome. Pede para repetir e fica ouvindo.
      const { action } = matchAction(alias.rest);
      if (action !== "NONE") {
        return {
          kind: "repetir",
          reason: `nome incerto ("${alias.heard}") antes de ${action}`,
          command: alias.rest,
          action,
          wake,
        };
      }
    }
  }

  return decideText(input);
}

function decideText({ text, confidence, awake, rejected }: DecideInput): Decision {
  if (!text.trim()) {
    return { kind: "ignorar", reason: rejected ?? "sem texto" };
  }

  const wake = findWakeWord(text);

  if (!wake && !awake) {
    return { kind: "ignorar", reason: "nome nao detectado", wake };
  }

  // Ouvindo sem o nome e o Whisper inseguro: provavelmente TV ou ruido.
  if (!wake && confidence === "baixa") {
    return { kind: "ignorar", reason: "sem nome e com confianca baixa", wake };
  }

  const command = wake ? removeWakeWord(text, wake) : text.trim();

  if (wake && !command) {
    return { kind: "acordar", wake };
  }

  if (!command) {
    return { kind: "ignorar", reason: "comando vazio", wake };
  }

  const match = matchAction(command);
  const { action, rule } = match;
  const params = { app: match.app, count: match.count, query: match.query, play: match.play, minutes: match.minutes };

  // Acoes sao reais (Fire TV): exigem mais seguranca do que conversa.
  if (action !== "NONE") {
    // Acoes de TV sao reversiveis: so pede para repetir com confianca baixa,
    // ou nome aproximado E confianca media sem o robo estar ouvindo.
    const unsure =
      confidence === "baixa" ||
      (wake?.method === "aproximado" && confidence === "media" && wake.position !== "inicio");

    if (unsure) {
      return {
        kind: "repetir",
        reason: `acao ${action} com confianca ${confidence}${
          wake?.method === "aproximado" ? " e nome aproximado" : ""
        }`,
        command,
        action,
        wake,
      };
    }

    return { kind: "acao", command, action, rule, wake, params };
  }

  if (confidence === "baixa") {
    return {
      kind: "repetir",
      reason: "conversa com confianca baixa",
      command,
      action,
      wake,
    };
  }

  return { kind: "conversa", command, wake };
}
