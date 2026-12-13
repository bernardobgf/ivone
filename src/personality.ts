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
  "POWER_ON",
  "POWER_OFF",
  "VOLUME_UP",
  "VOLUME_DOWN",
  "MUTE",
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

// ---------------------------------------------------------------------------
// Palavra de ativacao
// ---------------------------------------------------------------------------

export const WAKE_NAME = "Ivone";

/** Chave fonetica do nome, apos phonetic(). */
const WAKE_KEY = "ivone";

/**
 * Grafias que o Whisper produziu para "Ivone" em testes com o microfone
 * do robo (tests/audio): Ivone, Ivonne, Yvonne, Iwone, Fivone, Vone,
 * "I vone", "E vone". Todas viram "ivone"/"vone"/"fivone" em phonetic().
 */
const EXACT_KEYS = new Set(["ivone", "ivoni", "ivon", "vone", "fivone"]);

/** Segunda parte de nomes que o Whisper separa em duas palavras. */
const SPLIT_TAILS = new Set(["vone", "voni", "von"]);
/** Separacoes menos certas ("Abre o YouTube e voe"): contam como aproximadas. */
const SPLIT_TAILS_FUZZY = new Set(["voe"]);
const SPLIT_HEADS = new Set(["i", "e", "hi", "ei", "y"]);

/** Palavras reais a distancia 1 de "ivone" que nao podem ativar. */
const BLOCKED_KEYS = new Set(["icone", "ione"]);

/** Interjeicoes que podem vir antes do nome e nao fazem parte do comando. */
const INTERJECTIONS = new Set([
  "oi", "ola", "ei", "ey", "hey", "o", "oh", "ah", "eh", "e", "ai", "alo",
  "psiu", "opa", "hum", "hm", "entao", "bom",
]);

/** Quantas palavras no inicio (ou no fim) podem conter o nome. */
const START_WINDOW = 4;
const END_WINDOW = 2;

export function normalize(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

/** Aproxima como a palavra soa: y->i, w->v, sem h, sem letras dobradas. */
export function phonetic(word: string): string {
  let k = normalize(word).replace(/[^a-z]/g, "");
  k = k.replace(/ph/g, "f").replace(/y/g, "i").replace(/w/g, "v").replace(/h/g, "");
  k = k.replace(/(.)\1+/g, "$1");
  // "Evone"/"Evonne" soam como "Ivone".
  if (k.length >= 4 && k.startsWith("e")) k = "i" + k.slice(1);
  return k;
}

export function levenshtein(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);

  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;

    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j];
      row[j] = Math.min(
        row[j] + 1,
        row[j - 1] + 1,
        prev + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      prev = tmp;
    }
  }

  return row[b.length];
}

type Token = { text: string; norm: string; start: number; end: number };

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];

  for (const m of text.matchAll(/[\p{L}\p{N}]+(?:['’-][\p{L}]+)*/gu)) {
    tokens.push({
      text: m[0],
      norm: normalize(m[0]),
      start: m.index!,
      end: m.index! + m[0].length,
    });
  }

  return tokens;
}

export type WakeMatch = {
  /** Como o nome apareceu no texto. */
  heard: string;
  /** exato: grafia conhecida; aproximado: parecido (distancia 1). */
  method: "exato" | "aproximado";
  distance: number;
  position: "inicio" | "meio" | "fim";
  /** Indices no texto (NFC) do trecho com o nome. */
  start: number;
  end: number;
  /** Primeira e ultima palavra (indice) que formam o nome. */
  firstToken: number;
  lastToken: number;
};

function scoreKey(key: string): { method: WakeMatch["method"]; distance: number } | null {
  if (key.length < 3 || BLOCKED_KEYS.has(key)) return null;
  if (EXACT_KEYS.has(key)) return { method: "exato", distance: 0 };

  const d = levenshtein(key, WAKE_KEY);
  if (d <= 1 && key.length >= 4) return { method: "aproximado", distance: d };

  return null;
}

/** Procura o nome nas primeiras ou ultimas palavras da frase. */
export function findWakeWord(input: string): WakeMatch | null {
  const text = input.normalize("NFC");
  const tokens = tokenize(text);
  const n = tokens.length;

  let best: WakeMatch | null = null;

  const consider = (first: number, last: number, key: string, forceFuzzy = false) => {
    let score = scoreKey(key);
    if (score && forceFuzzy) score = { method: "aproximado", distance: 1 };
    if (!score) return;

    const inStart = first < START_WINDOW;
    const inEnd = last >= n - END_WINDOW;
    if (!inStart && !inEnd) return;

    // Todas as palavras antes do nome sao interjeicoes?
    const onlyInterjections = tokens
      .slice(0, first)
      .every((t) => INTERJECTIONS.has(t.norm));

    const position: WakeMatch["position"] =
      onlyInterjections ? "inicio" : inEnd && last === n - 1 ? "fim" : "meio";

    const match: WakeMatch = {
      heard: text.slice(tokens[first].start, tokens[last].end),
      method: score.method,
      distance: score.distance,
      position,
      start: tokens[first].start,
      end: tokens[last].end,
      firstToken: first,
      lastToken: last,
    };

    if (!best || match.distance < best.distance) best = match;
  };

  for (let i = 0; i < n; i++) {
    consider(i, i, phonetic(tokens[i].text));

    // "I vone", "E vone", "Hi Vonne"
    if (i + 1 < n && SPLIT_HEADS.has(tokens[i].norm)) {
      const tail = phonetic(tokens[i + 1].text);
      if (SPLIT_TAILS.has(tail)) consider(i, i + 1, "ivone");
      else if (SPLIT_TAILS_FUZZY.has(tail)) consider(i, i + 1, "ivone", true);
    }
  }

  return best;
}

export function named(text: string): boolean {
  return findWakeWord(text) !== null;
}

/** Remove o nome (e interjeicoes antes dele) e devolve o comando. */
export function removeWakeWord(input: string, match = findWakeWord(input)): string {
  const text = input.normalize("NFC");
  if (!match) return text.trim();

  const before =
    match.position === "inicio" ? "" : text.slice(0, match.start);
  const after = text.slice(match.end);

  return (before + " " + after)
    .replace(/^[\s,.!?;:\-–—"']+/, "")
    .replace(/[\s,;:\-–—]+$/, "")
    .replace(/\s+([,.!?;:])/g, "$1")
    .replace(/,\s*([.!?])/g, "$1")
    .replace(/([,;:])(\s*[,;:])+/g, "$1")
    .replace(/\s+/g, " ")
    .replace(/^[,.!?;:]+$/, "")
    .trim();
}

// ---------------------------------------------------------------------------
// Comandos para a Fire TV
// ---------------------------------------------------------------------------

/** Palavras do comando, sem acentos e pontuacao. */
function words(text: string): string {
  return normalize(text)
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const OPEN_VERBS =
  /\b(abre|abra|abrir|abri|abriu|liga|ligue|ligar|coloca|coloque|colocar|coloquei|bota|bote|botar|poe|por|inicia|inicie|iniciar|entra|entre|entrar|vai|va|vamos|ir|quero|queria|mostra|mostre|mostrar|toca|toque|passa|bota|assistir|assisti|ver|acessa|acesse|acessar|pode|poderia|chama)\b/;

const YOUTUBE = /\b(you ?tube|youtub|yutube|iutube|iu tube|iutubi|youtubi|yu tube)\b/;
const NETFLIX = /\b(net ?flix|netiflix|netflics|netflex|neflix|netfliques)\b/;

const NEGATION = /\b(nao|nunca|jamais)\b/;

// Grafias que o Whisper inventa para os apps ("Metflix", "Iutubi", "you
// tub"): comparacao fonetica palavra a palavra (e pares de palavras).
const APP_KEYS = { YOUTUBE: phonetic("youtube"), NETFLIX: phonetic("netflix") } as const;

function fuzzyApp(t: string): "YOUTUBE" | "NETFLIX" | null {
  const ws = t.split(" ");
  const candidates = [...ws, ...ws.slice(1).map((w, i) => ws[i] + w)];
  let found: "YOUTUBE" | "NETFLIX" | null = null;
  for (const c of candidates) {
    const k = phonetic(c);
    if (k.length < 5) continue;
    for (const app of ["YOUTUBE", "NETFLIX"] as const) {
      if (levenshtein(k, APP_KEYS[app]) <= 2) {
        if (found && found !== app) return null;
        found = app;
      }
    }
  }
  return found;
}

/**
 * Como o Whisper costuma escrever "Ivone" quando o audio chega ruim.
 * Valem so como a frase inteira ("E ai.") ou no comeco de um comando de TV
 * ("E ai, abre o Netflix"), e nunca executam acao direto: ver decide.ts.
 * Configuravel em WAKE_ALIASES (separado por virgula; vazio desliga).
 */
export function wakeAliases(): string[] {
  const raw = process.env.WAKE_ALIASES ?? "e ai,e vou,e vo,evo,ei vo,e voni";
  return raw
    .split(",")
    .map((a) => words(a))
    .filter(Boolean);
}

export type AliasMatch = { heard: string; rest: string };

export function findWakeAlias(text: string): AliasMatch | null {
  const t = words(text);
  if (!t) return null;
  for (const alias of wakeAliases()) {
    if (t === alias) return { heard: alias, rest: "" };
    if (t.startsWith(alias + " ")) return { heard: alias, rest: t.slice(alias.length + 1) };
  }
  return null;
}

export type ActionMatch = {
  action: Reaction["action"];
  /** Regra que reconheceu, para os logs. */
  rule: string;
};

export function matchAction(text: string): ActionMatch {
  const t = words(removeWakeWord(text));
  const count = t ? t.split(" ").length : 0;
  const none = (rule: string): ActionMatch => ({ action: "NONE", rule });

  if (!t) return none("vazio");

  // "Nao abre o Netflix" nao pode abrir o Netflix.
  if (NEGATION.test(t)) return none("negacao");

  let youtube = YOUTUBE.test(t);
  let netflix = NETFLIX.test(t);

  if (!youtube && !netflix) {
    const fuzzy = fuzzyApp(t);
    youtube = fuzzy === "YOUTUBE";
    netflix = fuzzy === "NETFLIX";
  }

  if (youtube !== netflix) {
    // Com verbo ("coloca o YouTube") ou so o nome ("YouTube", "o Netflix").
    if (OPEN_VERBS.test(t) || count <= 2) {
      return {
        action: youtube ? "YOUTUBE" : "NETFLIX",
        rule: OPEN_VERBS.test(t) ? "verbo+app" : "so-app",
      };
    }
    return none("app sem verbo");
  }

  // TV e volume: antes das direcoes ("sobe o volume" nao e "pra cima").
  if (count <= 7) {
    const tv = /\b(tv|teve|tevê|televisao|televisor|tela)\b/.test(t);

    if (/\b(desliga|desligue|desligar|apaga|apague|apagar)\b/.test(t) && (tv || count <= 2)) {
      return { action: "POWER_OFF", rule: "desligar tv" };
    }
    if (/\b(liga|ligue|ligar|acende|acenda|acender)\b/.test(t) && (tv || count <= 2)) {
      return { action: "POWER_ON", rule: "ligar tv" };
    }

    if (/\b(muta|mute|mutar|silencia|silencie|silenciar|mudo)\b|\b(tira|tire|corta|corte) o (som|audio|volume)\b|\bsem som\b/.test(t)) {
      return { action: "MUTE", rule: "mudo" };
    }

    const volume = /\b(volume|som|audio)\b/.test(t);
    if (
      (volume && /\b(aumenta|aumente|aumentar|sobe|suba|subir|mais|cima|alto|maior)\b/.test(t)) ||
      /\bmais alto\b/.test(t)
    ) {
      return { action: "VOLUME_UP", rule: "volume +" };
    }
    if (
      (volume && /\b(abaixa|abaixe|abaixar|diminui|diminua|diminuir|baixa|baixe|baixar|desce|desca|reduz|reduza|menos|baixo|menor)\b/.test(t)) ||
      /\bmais baixo\b/.test(t)
    ) {
      return { action: "VOLUME_DOWN", rule: "volume -" };
    }
  }

  if (
    /\b(pausa|pause|pausar|pausa ai|despausa|despausar|continua|continue|continuar|retoma|retome|retomar|play|plei|solta|resume)\b/.test(t) ||
    /\b(da|de|aperta) (o )?(play|pause)\b/.test(t) ||
    /\b(para|pare|parar) (o|a|esse|essa|este|esta) (video|filme|serie|musica|episodio)\b/.test(t)
  ) {
    return { action: "PLAY_PAUSE", rule: "play/pause" };
  }

  if (/\b(inicio|home|tela inicial|menu inicial|menu principal|pagina inicial|tela principal)\b/.test(t)) {
    return { action: "HOME", rule: "inicio" };
  }

  // Direcoes e OK so em frases curtas ("Ivone, pra cima").
  if (count <= 5) {
    if (/\b(cima|sobe|suba|subir)\b/.test(t)) return { action: "UP", rule: "cima" };
    if (/\b(baixo|desce|desca|descer)\b/.test(t)) return { action: "DOWN", rule: "baixo" };
    if (/\besquerda\b/.test(t)) return { action: "LEFT", rule: "esquerda" };
    if (/\bdireita\b/.test(t)) return { action: "RIGHT", rule: "direita" };
  }

  if (/\b(volta|volte|voltar|retorna|retorne|retornar|anterior)\b|\b(pra|para) tras\b/.test(t)) {
    return { action: "BACK", rule: "voltar" };
  }

  if (
    count <= 4 &&
    /\b(ok|okay|oquei|seleciona|selecione|selecionar|confirma|confirme|confirmar|clica|clique|clicar|aperta|aperte|enter|escolhe|escolha)\b/.test(t)
  ) {
    return { action: "OK", rule: "ok" };
  }

  return none("sem comando");
}

export function resolveAction(text: string): Reaction["action"] {
  return matchAction(text).action;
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
