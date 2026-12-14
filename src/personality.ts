import { z } from "zod";
import { findAppInText } from "./apps.js";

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
  "OPEN_APP",
  "YOUTUBE_SEARCH",
  "MENU",
  "SEARCH",
  "REWIND",
  "FAST_FORWARD",
  "NEXT",
  "PREVIOUS",
  "CAPTIONS",
  "CHANNEL_UP",
  "CHANNEL_DOWN",
  "SLEEP_TIMER",
  "CANCEL_TIMER",
  "REPEAT",
  "TIME",
  "DATE",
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
  /** App do catalogo (OPEN_APP) ou nome falado de um app desconhecido. */
  app?: string;
  /** Quantas vezes repetir (volume, setas, voltar...). */
  count?: number;
  /** Texto de busca (YOUTUBE_SEARCH). */
  query?: string;
  /** Tocar o primeiro video em vez de so mostrar a busca. */
  play?: boolean;
  /** Minutos (SLEEP_TIMER). */
  minutes?: number;
};

const TENS: Record<string, number> = {
  dez: 10, quinze: 15, vinte: 20, trinta: 30, quarenta: 40, cinquenta: 50, sessenta: 60, noventa: 90,
};

/** "30 minutos", "meia hora", "uma hora e meia", "duas horas" -> minutos. */
export function parseMinutes(t: string): number | undefined {
  if (/\bmeia hora\b/.test(t)) return 30;
  const m = t.match(/\b(\d{1,3}|um|uma|dois|duas|tres|quatro|cinco|seis|dez|quinze|vinte|trinta|quarenta|cinquenta|sessenta|noventa)(?: e (\d{1,2}|cinco|dez|quinze|vinte|trinta))? (minutos?|min|horas?|h)\b( e meia)?/);
  if (!m) return undefined;
  const n = (w: string) => Number(w) || TENS[w] || NUMBERS[w] || 0;
  let v = n(m[1]) + (m[2] ? n(m[2]) : 0);
  if (/^h/.test(m[3])) v = v * 60 + (m[4] ? 30 : 0);
  return v > 0 && v <= 600 ? v : undefined;
}

/** "volta 30 segundos", "avanca 2 minutos" -> toques de 10 s. */
function seekPresses(t: string): number | undefined {
  const m = t.match(/\b(\d{1,3}|dez|quinze|vinte|trinta|quarenta|cinquenta|sessenta|um|uma|dois|duas|tres|cinco) (segundos?|seg|minutos?|min)\b/);
  if (!m) return undefined;
  const v = Number(m[1]) || TENS[m[1]] || NUMBERS[m[1]] || 0;
  const seconds = /^m/.test(m[2]) ? v * 60 : v;
  return Math.min(20, Math.max(1, Math.round(seconds / 10)));
}

const NUMBERS: Record<string, number> = {
  um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7,
  oito: 8, nove: 9, dez: 10, onze: 11, doze: 12, quinze: 15, vinte: 20,
};

/** "3 vezes", "tres vezes", "um pouco", "bastante" -> quantas repeticoes. */
export function parseCount(t: string): number | undefined {
  const m = t.match(/\b(\d{1,2}|um|uma|dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez|onze|doze|quinze|vinte) (vezes|vez|x|pontos?|niveis?|nivel|casas?)\b/);
  if (m) return Math.min(20, Math.max(1, Number(m[1]) || NUMBERS[m[1]] || 1));
  if (/\b(bastante|muito|bem mais|varias vezes|um monte)\b/.test(t)) return 5;
  if (/\b(um pouco|um pouquinho|pouquinho|um tiquinho)\b/.test(t)) return 2;
  return undefined;
}

const SEARCH_VERBS =
  "procura|procure|procurar|pesquisa|pesquise|pesquisar|busca|busque|buscar|toca|toque|tocar|coloca|coloque|bota|bote|poe|passa|mostra|mostre|acha|ache";

/** "procura receita de bolo no YouTube" -> "receita de bolo". */
function youtubeQuery(t: string): string | undefined {
  const m =
    t.match(new RegExp(`\\b(?:${SEARCH_VERBS}) (?:(?:o|a|um|uma) )?(?:video (?:de |do |da |dos |das )?)?(.+?) no (?:you ?tube|iutubi|yutube)\\b`)) ??
    t.match(/\bno (?:you ?tube|iutubi|yutube) (?:procura|pesquisa|busca|procure|pesquise|busque) (?:por )?(.+)$/);
  const q = m?.[1]?.trim();
  if (!q || /^(o|a)$/.test(q) || q.split(" ").length > 10) return undefined;
  return q;
}

// Confusoes comuns do Whisper com comandos curtos (vistas em tests/audio
// e nos logs): corrigidas so em contexto de comando.
const MISHEARD: [RegExp, string][] = [
  [/^((ivone|vone|yvonne|ivoni) )+/, ""], // nome repetido ("Ivone. Ivone. Pausa")
  [/^(causa|posa|pousa|pause|pauso) (o |a |esse |essa )?(video|filme|serie|musica|episodio)$/, "pausa o $3"],
  [/^(causa|posa|pousa|pause|pauso)$/, "pausa"],
  [/^(sob|sobre|sobi|soube)$/, "sobe"],
  [/^(desse|dece|disse)$/, "desce"],
  [/^(volte|voltar|volto)$/, "volta"],
  [/^(okay|oque|o que|oca)$/, "ok"],
  [/\b(net ?flix|netflis|netflex|net flicks|nefliques|netiflix)\b/g, "netflix"],
  [/\b(you ?tube|iutubi|iutube|yutube|you tubi)\b/g, "youtube"],
];

function fixMisheard(t: string): string {
  return MISHEARD.reduce((acc, [r, to]) => acc.replace(r, to), t).replace(/\s+/g, " ").trim();
}

export function matchAction(text: string): ActionMatch {
  const t = fixMisheard(words(removeWakeWord(text)));
  const count = t ? t.split(" ").length : 0;
  const none = (rule: string): ActionMatch => ({ action: "NONE", rule });

  if (!t) return none("vazio");

  // Antes da negacao: "nao desliga mais a TV" cancela o timer.
  if (/\b(cancela|cancele|cancelar|desativa|desative|tira|tire)\b.*\b(timer|desligamento|temporizador|programacao)\b|\bnao (desliga|desligue) mais\b/.test(t)) {
    return { action: "CANCEL_TIMER", rule: "cancelar timer" };
  }
  const minutes = parseMinutes(t);
  if (minutes && /\b(desliga|desligue|desligar|apaga|timer|temporizador|dormir)\b/.test(t) && /\b(em|daqui|depois|de|por)\b/.test(t)) {
    return { action: "SLEEP_TIMER", rule: "timer", minutes };
  }

  if (/^(de novo|denovo|repete|repita|repetir|outra vez|mais uma vez|mais|mais um pouco|again)$/.test(t)) {
    return { action: "REPEAT", rule: "repetir" };
  }
  if (/\b(que horas|que hora e|que hora sao|horario agora|me diz a hora)\b/.test(t)) return { action: "TIME", rule: "hora" };
  if (/\b(que dia e hoje|que dia hoje|qual a data|que data e hoje|dia de hoje)\b/.test(t)) return { action: "DATE", rule: "data" };

  // "Nao abre o Netflix" nao pode abrir o Netflix. So a negacao no comeco
  // conta: "abre o Netflix, nao, o YouTube" e uma correcao.
  if (/\b(nao|nunca|jamais) (precisa )?(abre|abra|abrir|liga|ligue|ligar|desliga|desligue|desligar|coloca|coloque|bota|aumenta|aumente|abaixa|abaixe|pausa|pause|volta|volte|muda|mude)\b/.test(t)) {
    return none("negacao");
  }

  const times = parseCount(t);
  const verb = OPEN_VERBS.test(t);

  // Busca no YouTube ("procura receita de bolo no YouTube").
  const query = youtubeQuery(t);
  if (query) {
    const play = !/\b(procura|procure|procurar|pesquisa|pesquise|pesquisar|busca|busque|buscar)\b/.test(t);
    return { action: "YOUTUBE_SEARCH", rule: play ? "tocar video" : "busca youtube", query, app: "YOUTUBE", play };
  }
  // "toca o video do gato caindo", "coloca a musica Evidencias" (sem "no YouTube").
  const video = t.match(/\b(?:toca|toque|tocar|coloca|coloque|bota|bote|poe|passa|abre|abra|mostra|mostre) (?:o |a |um |uma )?(video|clipe|musica|cancao) (?:de |do |da |dos |das )?(.{3,60})$/);
  if (video) {
    return { action: "YOUTUBE_SEARCH", rule: "tocar video", query: `${video[1] === "video" ? "" : video[1] + " "}${video[2]}`.trim(), app: "YOUTUBE", play: true };
  }

  // Apps e servicos.
  let youtube = YOUTUBE.test(t);
  let netflix = NETFLIX.test(t);
  if (!youtube && !netflix) {
    const fuzzy = fuzzyApp(t);
    youtube = fuzzy === "YOUTUBE";
    netflix = fuzzy === "NETFLIX";
  }

  // Correcao no meio da frase: "abre o Netflix, nao, o YouTube" vale o ultimo.
  if (youtube && netflix && /\bnao\b/.test(t)) {
    const lastYoutube = Math.max(t.lastIndexOf("you"), t.lastIndexOf("iutub"), t.lastIndexOf("yutub"));
    const lastNetflix = Math.max(t.lastIndexOf("net"), t.lastIndexOf("nefl"));
    youtube = lastYoutube > lastNetflix;
    netflix = !youtube;
  }

  let app = findAppInText(t, verb);
  // "you tubi" e YouTube, nao o app Tubi; so "YouTube Kids" e mais especifico.
  if (app && youtube !== netflix && app.key !== "YOUTUBE_KIDS") app = null;
  if (app && app.key !== "NETFLIX" && app.key !== "YOUTUBE") {
    if (verb || count <= 3) return { action: "OPEN_APP", rule: verb ? "verbo+app" : "so-app", app: app.key };
  } else if (youtube !== netflix) {
    // Com verbo ("coloca o YouTube") ou so o nome ("YouTube", "o Netflix").
    if (verb || count <= 3) {
      return { action: youtube ? "YOUTUBE" : "NETFLIX", rule: verb ? "verbo+app" : "so-app" };
    }
    return none("app sem verbo");
  }

  // TV e volume: antes das direcoes ("sobe o volume" nao e "pra cima").
  if (count <= 9) {
    const tv = /\b(tv|teve|televisao|televisor|tela|aparelho|fire stick|fire tv|firestick)\b/.test(t);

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
      /\b(mais alto|ta baixo|esta baixo|nao (to|estou) (ouvindo|escutando)|nao da pra (ouvir|escutar))\b/.test(t)
    ) {
      return { action: "VOLUME_UP", rule: "volume +", count: times ?? 2 };
    }
    if (
      (volume && /\b(abaixa|abaixe|abaixar|diminui|diminua|diminuir|baixa|baixe|baixar|desce|desca|reduz|reduza|menos|baixo|menor)\b/.test(t)) ||
      /\b(mais baixo|ta alto|esta alto|muito alto|ta muito alto)\b/.test(t)
    ) {
      return { action: "VOLUME_DOWN", rule: "volume -", count: times ?? 2 };
    }

    if (/\b(legenda|legendas|closed caption)\b/.test(t)) return { action: "CAPTIONS", rule: "legendas" };
    if (/\b(proximo canal|canal (pra cima|acima|seguinte|mais))\b/.test(t)) return { action: "CHANNEL_UP", rule: "canal +" };
    if (/\b(canal anterior|canal (pra baixo|abaixo|menos))\b/.test(t)) return { action: "CHANNEL_DOWN", rule: "canal -" };
  }

  // Midia.
  if (/\b(proximo|proxima|pula|pule|pular|avanca pro proximo|seguinte)\b.*\b(episodio|video|musica|faixa|capitulo)\b|\bproximo episodio\b/.test(t)) {
    return { action: "NEXT", rule: "proximo" };
  }
  if (/\b(episodio|video|musica|faixa) anterior\b|\bvolta (o|a|pro|pra) (episodio|video|musica|faixa) anterior\b/.test(t)) {
    return { action: "PREVIOUS", rule: "anterior" };
  }
  if (/\b(adianta|adiante|adiantar|avanca|avance|avancar|acelera|pra frente)\b/.test(t) && !/\b(menu|tela)\b/.test(t)) {
    return { action: "FAST_FORWARD", rule: "avancar", count: seekPresses(t) ?? times };
  }
  if (/\b(retrocede|retroceda|retroceder|rebobina|volta um pouco|volta uns|volta alguns|atrasa)\b|\b(volta|volte) \S+ (segundos?|minutos?)\b/.test(t)) {
    return { action: "REWIND", rule: "retroceder", count: seekPresses(t) ?? times };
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
  if (/\b(menu|opcoes)\b/.test(t)) return { action: "MENU", rule: "menu" };
  if (/\b(pesquisa|pesquisar|busca|buscar|procurar)\b/.test(t) && count <= 3) return { action: "SEARCH", rule: "busca" };
  if (/\b(configuracoes|configuracao|ajustes)\b/.test(t)) return { action: "OPEN_APP", rule: "configuracoes", app: "SETTINGS" };

  // Direcoes e OK em frases curtas ("Ivone, pra cima", "desce tres vezes").
  if (count <= 7) {
    if (/\b(cima|sobe|suba|subir)\b/.test(t)) return { action: "UP", rule: "cima", count: times };
    if (/\b(baixo|desce|desca|descer)\b/.test(t)) return { action: "DOWN", rule: "baixo", count: times };
    if (/\besquerda\b/.test(t)) return { action: "LEFT", rule: "esquerda", count: times };
    if (/\bdireita\b/.test(t)) return { action: "RIGHT", rule: "direita", count: times };
  }

  if (/\b(volta|volte|voltar|retorna|retorne|retornar|anterior|sai|sair|fecha|feche|fechar)\b|\b(pra|para) tras\b/.test(t)) {
    return { action: "BACK", rule: "voltar", count: times };
  }

  if (
    count <= 5 &&
    /\b(ok|okay|oquei|seleciona|selecione|selecionar|confirma|confirme|confirmar|clica|clique|clicar|aperta|aperte|enter|escolhe|escolha|entra|entrar|abre esse|abre essa)\b/.test(t)
  ) {
    return { action: "OK", rule: "ok" };
  }

  // "abre o app <nome>": procura o app instalado na TV pelo nome.
  const open = t.match(/\b(?:abre|abra|abrir|liga|coloca|coloque|bota|entra|inicia|vai) (?:no |na |o |a )?(?:app|aplicativo) (?:do |da |de )?([a-z0-9 ]{3,30})$/);
  if (open && count <= 6) return { action: "OPEN_APP", rule: "app por nome", app: open[1].trim() };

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
