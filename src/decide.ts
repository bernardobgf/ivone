// Decide o que fazer com uma frase transcrita. Funcao pura: usada pelo
// servidor, pela ferramenta de replay e pelos testes.

import {
  findWakeWord,
  removeWakeWord,
  matchAction,
  type WakeMatch,
  type Reaction,
} from "./personality.js";
import type { Confidence } from "./ai.js";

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
};

export function decide({ text, confidence, awake, rejected }: DecideInput): Decision {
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

  const { action, rule } = matchAction(command);

  // Acoes sao reais (Fire TV): exigem mais seguranca do que conversa.
  if (action !== "NONE") {
    const unsure =
      confidence === "baixa" ||
      (wake?.method === "aproximado" && confidence !== "alta");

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

    return { kind: "acao", command, action, rule, wake };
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
