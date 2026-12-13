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

export const WAKE_NAME = "Ivone";

// Variacoes que o Whisper costuma produzir para "Ivone":
// Ivone, Yvone, Ivonne, Yvonne, Ivoni, "I vone", Evone.
// Nomes maiores como "Ivonete" nao disparam (\b exige o fim da palavra).
const NAME = String.raw`(?:[iy]|e)\s?vonn?(?:e|i|y)?`;

// Interjeicoes que podem vir antes do nome: "Oi, Ivone", "Ô Ivone",
// "E aí, Ivone", "Ei Ivone".
const PREFIX = String.raw`(?:(?:oi|ola|ei|ey|hey|o|oh|ah|eh|e ai|alo|psiu)[\s,!.:;\-]+){0,2}`;

const LEAD = String.raw`^[\s"'\-.,]*`;

const WAKE_START = new RegExp(`${LEAD}${PREFIX}${NAME}\\b[\\s,.!?:;\\-]*`, "i");

// Nome no final: "Abre o Netflix, Ivone."
const WAKE_END = new RegExp(`[\\s,.!?:;\\-]+${NAME}[\\s.!?]*$`, "i");

function prepared(text: string) {
  const original = text.normalize("NFC");
  const n = normalize(original);

  // normalize() remove apenas acentos combinantes, entao em NFC o
  // comprimento e o mesmo e os indices valem para o texto original.
  return { n, source: n.length === original.length ? original : n };
}

export function named(text: string): boolean {
  const n = normalize(text);
  return WAKE_START.test(n) || WAKE_END.test(n);
}

export function removeWakeWord(text: string): string {
  const { n, source } = prepared(text);

  const start = n.match(WAKE_START);

  if (start) {
    return source.slice(start[0].length).trim();
  }

  const end = n.match(WAKE_END);

  if (end && end.index !== undefined) {
    return source.slice(0, end.index).trim();
  }

  return text.trim();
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
