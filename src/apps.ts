// Catalogo de apps/servicos da Fire TV: como as pessoas falam o nome e
// quais pacotes podem estar instalados (o primeiro instalado e aberto).
//
// Apps fora desta lista tambem abrem: o nome falado e comparado com os
// pacotes instalados na TV (ver firestick.ts, findInstalledByName).

export type AppEntry = {
  key: string;
  /** Nome para respostas e logs. */
  label: string;
  packages: string[];
  /** Formas faladas (sem acento, minusculas). */
  aliases: string[];
  /** Nome curto/ambiguo: so vale com verbo ("abre o Max"). */
  needsVerb?: boolean;
  /** Intent especial em vez de pacote. */
  intent?: string;
};

export const APPS: AppEntry[] = [
  {
    key: "NETFLIX",
    label: "Netflix",
    packages: ["com.netflix.ninja", "com.netflix.mediaclient"],
    aliases: ["netflix", "net flix", "netiflix", "netflics", "netflex", "neflix", "netfliques"],
  },
  {
    key: "YOUTUBE",
    label: "YouTube",
    packages: ["com.amazon.firetv.youtube", "com.google.android.youtube.tv", "com.amazon.firetv.youtube.tv"],
    aliases: ["youtube", "you tube", "yutube", "iutube", "iutubi", "youtubi", "yu tube", "iu tube"],
  },
  {
    key: "YOUTUBE_KIDS",
    label: "YouTube Kids",
    packages: ["com.amazon.firetv.youtube.kids", "com.google.android.youtube.tvkids"],
    aliases: ["youtube kids", "you tube kids", "iutubi kids", "youtube infantil"],
  },
  {
    key: "PRIME_VIDEO",
    label: "Prime Video",
    packages: ["com.amazon.avod", "com.amazon.avod.thirdpartyclient", "com.amazon.firebat"],
    aliases: ["prime video", "amazon prime", "prime", "amazon video", "praime", "praime video"],
    needsVerb: true,
  },
  {
    key: "DISNEY",
    label: "Disney+",
    packages: ["com.disney.disneyplus", "com.disney.starplus"],
    aliases: ["disney plus", "disney", "disnei", "disney mais", "star plus", "star mais"],
  },
  {
    key: "MAX",
    label: "Max",
    packages: ["com.wbd.stream", "com.hbo.hbonow", "com.hbo.max"],
    aliases: ["hbo max", "hbo", "max", "agaboumax", "agabeo"],
    needsVerb: true,
  },
  {
    key: "GLOBOPLAY",
    label: "Globoplay",
    packages: ["com.globo.globotv", "com.globo.globoplay"],
    aliases: ["globoplay", "globo play", "globo", "globoplei"],
  },
  {
    key: "PARAMOUNT",
    label: "Paramount+",
    packages: ["com.cbs.ott", "com.cbs.app", "com.paramountplus.android"],
    aliases: ["paramount plus", "paramount", "paramaunt"],
  },
  {
    key: "APPLE_TV",
    label: "Apple TV",
    packages: ["com.apple.atve.amazon.appletv", "com.apple.atve.androidtv.appletv"],
    aliases: ["apple tv", "apple", "eple tv"],
    needsVerb: true,
  },
  {
    key: "SPOTIFY",
    label: "Spotify",
    packages: ["com.spotify.tv.android", "com.spotify.music"],
    aliases: ["spotify", "spotfy", "espotifai", "spotifai"],
  },
  {
    key: "DEEZER",
    label: "Deezer",
    packages: ["deezer.android.tv", "deezer.android.app"],
    aliases: ["deezer", "dizer"],
    needsVerb: true,
  },
  {
    key: "AMAZON_MUSIC",
    label: "Amazon Music",
    packages: ["com.amazon.bueller.music", "com.amazon.music.tv", "com.amazon.mp3"],
    aliases: ["amazon music", "musica da amazon"],
  },
  {
    key: "TWITCH",
    label: "Twitch",
    packages: ["tv.twitch.android.app", "tv.twitch.android.viewer"],
    aliases: ["twitch", "tuitch", "twich"],
  },
  {
    key: "PLUTO",
    label: "Pluto TV",
    packages: ["tv.pluto.android"],
    aliases: ["pluto tv", "pluto"],
  },
  {
    key: "CRUNCHYROLL",
    label: "Crunchyroll",
    packages: ["com.crunchyroll.crunchyroid"],
    aliases: ["crunchyroll", "crunchy", "cranchiroll", "crunchiroll"],
  },
  {
    key: "TUBI",
    label: "Tubi",
    packages: ["com.tubitv"],
    aliases: ["tubi"],
    needsVerb: true,
  },
  {
    key: "PLEX",
    label: "Plex",
    packages: ["com.plexapp.android"],
    aliases: ["plex"],
    needsVerb: true,
  },
  {
    key: "KODI",
    label: "Kodi",
    packages: ["org.xbmc.kodi"],
    aliases: ["kodi", "codi"],
    needsVerb: true,
  },
  {
    key: "VLC",
    label: "VLC",
    packages: ["org.videolan.vlc"],
    aliases: ["vlc", "ve le ce"],
    needsVerb: true,
  },
  {
    key: "MUBI",
    label: "Mubi",
    packages: ["com.mubi"],
    aliases: ["mubi"],
    needsVerb: true,
  },
  {
    key: "CLARO_TV",
    label: "Claro TV+",
    packages: ["br.com.claro.now.androidtv", "com.claro.claronow", "br.com.claro.tvmais"],
    aliases: ["claro tv", "claro tv mais", "claro"],
    needsVerb: true,
  },
  {
    key: "TELECINE",
    label: "Telecine",
    packages: ["com.telecine.android.tv", "br.com.telecineplay.android"],
    aliases: ["telecine"],
  },
  {
    key: "BROWSER",
    label: "Navegador",
    packages: ["com.amazon.cloud9", "org.mozilla.tv.firefox"],
    aliases: ["navegador", "silk", "internet", "browser"],
    needsVerb: true,
  },
  {
    key: "APPSTORE",
    label: "Loja de apps",
    packages: ["com.amazon.venezia"],
    aliases: ["loja", "loja de apps", "loja de aplicativos", "app store", "appstore"],
    needsVerb: true,
  },
  {
    key: "SETTINGS",
    label: "Configuracoes",
    packages: ["com.amazon.tv.settings.v2", "com.amazon.tv.settings"],
    aliases: ["configuracoes", "configuracao", "ajustes", "configs"],
    needsVerb: true,
    intent: "android.settings.SETTINGS",
  },
];

export function appByKey(key: string): AppEntry | undefined {
  return APPS.find((a) => a.key === key);
}

/**
 * Procura um app do catalogo no texto (ja normalizado, so letras/numeros).
 * Prefere o alias mais longo ("youtube kids" antes de "youtube").
 */
export function findAppInText(t: string, hasVerb: boolean): AppEntry | null {
  let best: { app: AppEntry; len: number } | null = null;
  for (const app of APPS) {
    for (const alias of app.aliases) {
      if (!new RegExp(`\\b${alias}\\b`).test(t)) continue;
      if (app.needsVerb && !hasVerb) continue;
      if (!best || alias.length > best.len) best = { app, len: alias.length };
    }
  }
  return best?.app ?? null;
}
