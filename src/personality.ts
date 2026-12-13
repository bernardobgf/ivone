import { z } from "zod";

export const emotions = [
  "IDLE",
  "HAPPY",
  "SAD",
  "SHY",
  "SURPRISED",
  "ANGRY",
  "CURIOUS",
  "SLEEPY",
  "LOVE",
  "LISTENING",
  "THINKING",
  "ERROR",
] as const;

export const actions = [
  "NONE",
  "HOME",
  "BACK",
  "PLAY_PAUSE",
  "UP",
  "DOWN",
  "LEFT",
  "RIGHT",
  "OK",
  "YOUTUBE",
  "NETFLIX",
] as const;

export const reactionSchema = z.object({
  emotion: z.enum(emotions),
  action: z.enum(actions),
  reply: z.string().max(240),
});

export type Reaction = z.infer<typeof reactionSchema>;

export const idleReaction: Reaction = {
  emotion: "IDLE",
  action: "NONE",
  reply: "",
};

export function normalize(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

// Variacoes que o Whisper pode reconhecer.
// Evitamos palavras comuns como "casa".

const WAKE_WORD =
  /^(?:(?:oi|ola|ei)\s*[,!:\-]?\s+)?(?:ivone|yvone|ivoni|ivonne)\b[\s,.!?:;\-]*/i;

export function named(text: string): boolean {
  return WAKE_WORD.test(normalize(text));
}

export function removeWakeWord(text: string): string {
  const match = normalize(text).match(WAKE_WORD);

  if (!match) return text.trim();

  return text.slice(match[0].length).trim();
}

export function resolveAction(text: string): Reaction["action"] {
  const t = normalize(removeWakeWord(text));

  if (/\b(abre|abra|abrir|inicia|iniciar)\b/.test(t)) {
    if (/\byoutube\b/.test(t)) return "YOUTUBE";
    if (/\bnetflix\b/.test(t)) return "NETFLIX";
  }

  if (/\b(pausa|pause|pausar|continua|continue|retoma|retome)\b/.test(t)) {
    return "PLAY_PAUSE";
  }

  if (/\b(volta|volte|voltar)\b/.test(t)) {
    return "BACK";
  }

  if (/\b(inicio|home|tela inicial)\b/.test(t)) {
    return "HOME";
  }

  if (/^(para )?cima$/.test(t)) return "UP";
  if (/^(para )?baixo$/.test(t)) return "DOWN";
  if (/^(para )?esquerda$/.test(t)) return "LEFT";
  if (/^(para )?direita$/.test(t)) return "RIGHT";
  if (/^(ok|seleciona|selecionar)$/.test(t)) {
    return "OK";
  }

  return "NONE";
}

export function localReaction(text: string): Reaction {
  const t = normalize(removeWakeWord(text));

  let emotion: Reaction["emotion"] = "IDLE";
  let reply = "";

  if (/te amo|amo voce|gosto de voce/.test(t)) {
    emotion = "LOVE";
    reply = "Tambem gosto de voce!";
  } else if (/bonit|lind|fof/.test(t)) {
    emotion = "SHY";
    reply = "Obrigado!";
  } else if (/boa noite|vai dormir/.test(t)) {
    emotion = "SLEEPY";
    reply = "Boa noite!";
  } else if (/chato|feio|odeio/.test(t)) {
    emotion = "SAD";
  } else if (/parabens|obrigad|bom dia|boa tarde|legal/.test(t)) {
    emotion = "HAPPY";
    reply = "Obrigado!";
  } else if (/novidade|surpresa/.test(t)) {
    emotion = "SURPRISED";
  } else if (/^(oi|ola|tudo bem|al[oô])/.test(t)) {
    emotion = "HAPPY";
    reply = "Ola!";
  }

  const action = named(text) ? resolveAction(text) : "NONE";

  if (action !== "NONE") {
    emotion = "HAPPY";
  }

  return {
    emotion,
    action,
    reply,
  };
}
