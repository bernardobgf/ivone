// Controle da Fire TV pelo ADB (Wi-Fi), como um controle remoto.
//
// - Conecta sozinho e reconecta se a TV reiniciar ou o Wi-Fi cair.
// - Um "adb shell" fica aberto: cada tecla e enviada direto por ele, sem
//   abrir um processo novo (bem mais rapido que um adb por comando).
// - Abre qualquer app do catalogo (src/apps.ts) ou instalado, pela
//   activity certa da Fire TV (resolvida uma vez e guardada).
// - Liga/desliga a TV pelo HDMI-CEC (o mesmo caminho do controle da Fire TV).
// - Erros viram causa + solucao.

import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { env } from "./config.js";
import { logger } from "./log.js";
import { APPS as CATALOG, appByKey, type AppEntry } from "./apps.js";
import { findVideo } from "./youtube.js";
import { normalize, levenshtein, type Reaction } from "./personality.js";

const log = logger("FIRE TV");

export type TvAction = Exclude<Reaction["action"], "NONE">;

export type ActionParams = { app?: string; count?: number; query?: string; play?: boolean; minutes?: number };

const KEYS: Record<string, number> = {
  HOME: 3,
  BACK: 4,
  PLAY_PAUSE: 85,
  UP: 19,
  DOWN: 20,
  LEFT: 21,
  RIGHT: 22,
  OK: 23,
  VOLUME_UP: 24,
  VOLUME_DOWN: 25,
  MUTE: 164,
  MENU: 82,
  SEARCH: 84,
  NEXT: 87,
  PREVIOUS: 88,
  REWIND: 89,
  FAST_FORWARD: 90,
  CHANNEL_UP: 166,
  CHANNEL_DOWN: 167,
  CAPTIONS: 175,
  POWER_ON: 224, // KEYCODE_WAKEUP: acorda a Fire TV e liga a TV (HDMI-CEC)
  POWER_OFF: 223, // KEYCODE_SLEEP: Fire TV dorme e desliga a TV (HDMI-CEC)
};

export function fireTvEnabled(): boolean {
  return process.env.FIRE_TV_ENABLED === "true";
}

export class FireTvError extends Error {
  constructor(
    message: string,
    readonly fix: string,
    readonly code: string,
  ) {
    super(message);
  }
}

type AdbResult = { stdout: string; stderr: string };

type AdbRunner = (args: string[], timeout?: number) => Promise<AdbResult>;

let runner: AdbRunner = adbExec;

/** So para testes: troca o executor do ADB e limpa o estado. */
export function _setAdbRunner(fn?: AdbRunner): void {
  runner = fn ?? adbExec;
  connectedAt = 0;
  packagesCache = undefined;
  components.clear();
  persistent?.close();
  persistent = undefined;
}

function adbRaw(args: string[], timeout = 8000): Promise<AdbResult> {
  return runner(args, timeout);
}

function adbExec(args: string[], timeout = 8000): Promise<AdbResult> {
  return new Promise((resolve, reject) => {
    execFile(env.ADB_PATH, args, { timeout, windowsHide: true }, (error, stdout, stderr) => {
      const out = { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
      if (error) {
        reject(Object.assign(error, out));
        return;
      }
      resolve(out);
    });
  });
}

/** Converte qualquer falha do ADB em causa + solucao. */
export function explainAdbError(error: unknown, address = env.FIRE_TV_ADDRESS): FireTvError {
  if (error instanceof FireTvError) return error;

  const e = error as NodeJS.ErrnoException & Partial<AdbResult> & { killed?: boolean };
  const text = `${e?.message ?? ""} ${e?.stdout ?? ""} ${e?.stderr ?? ""}`.toLowerCase();

  if (e?.code === "ENOENT") {
    return new FireTvError(
      `ADB nao encontrado em "${env.ADB_PATH}"`,
      "Instale o Android SDK Platform-Tools (developer.android.com/tools/releases/platform-tools), " +
        "extraia em C:\\platform-tools e use ADB_PATH=C:/platform-tools/adb.exe no .env.",
      "SEM_ADB",
    );
  }
  if (/unauthorized|failed to authenticate|not authorized/.test(text)) {
    return new FireTvError(
      "A Fire TV recusou o computador (nao autorizado)",
      "Olhe a tela da TV: aceite 'Permitir depuracao' e marque 'Sempre permitir deste computador'.",
      "NAO_AUTORIZADO",
    );
  }
  if (/offline/.test(text)) {
    return new FireTvError(
      "Fire TV offline para o ADB",
      "A TV pode ter dormido ou reiniciado. Vou reconectar; se persistir, desligue e ligue a Depuracao ADB na Fire TV.",
      "OFFLINE",
    );
  }
  if (/cannot connect|unable to connect|no connection could be made|connection refused|10061|10060|timed out|no route|failed to connect/.test(text) || e?.killed) {
    return new FireTvError(
      `Fire TV nao respondeu em ${address}`,
      "Confira se a Fire TV esta ligada, na mesma rede, se o IP mudou (Configuracoes > Minha Fire TV > " +
        "Sobre > Rede) e se 'Depuracao ADB' esta ativada (Configuracoes > Minha Fire TV > Opcoes do desenvolvedor).",
      "SEM_RESPOSTA",
    );
  }
  if (/not found|no devices|device .* not found/.test(text)) {
    return new FireTvError(
      "Fire TV nao esta conectada ao ADB",
      "Vou tentar conectar de novo automaticamente.",
      "DESCONECTADA",
    );
  }
  return new FireTvError(
    `Erro do ADB: ${(e?.stderr || e?.stdout || e?.message || String(error)).trim().slice(0, 200)}`,
    "Rode `npm run tv -- status` para um diagnostico completo.",
    "ERRO",
  );
}

// ---------------------------------------------------------------------------
// Conexao
// ---------------------------------------------------------------------------

let connectedAt = 0;
const CONNECTION_TTL = 30_000;

function validAddress(): string {
  const address = env.FIRE_TV_ADDRESS;
  if (!address) {
    throw new FireTvError(
      "FIRE_TV_ADDRESS vazio",
      "Coloque no .env o IP da Fire TV com a porta, ex.: FIRE_TV_ADDRESS=192.168.0.50:5555",
      "SEM_ENDERECO",
    );
  }
  if (!/^[\w.:-]+$/.test(address)) {
    throw new FireTvError("FIRE_TV_ADDRESS invalido", "Use o formato IP:5555", "SEM_ENDERECO");
  }
  return address.includes(":") ? address : `${address}:5555`;
}

async function state(address: string): Promise<string> {
  try {
    const { stdout } = await adbRaw(["-s", address, "get-state"], 4000);
    return stdout.trim();
  } catch (error) {
    const e = error as Partial<AdbResult> & NodeJS.ErrnoException;
    if (e.code === "ENOENT") throw explainAdbError(error);
    const text = `${e.stdout ?? ""} ${e.stderr ?? ""}`.toLowerCase();
    if (text.includes("unauthorized")) return "unauthorized";
    if (text.includes("offline")) return "offline";
    return "desconectada";
  }
}

/** Garante a conexao ADB. Reconecta se preciso. */
export async function ensureConnected(force = false): Promise<string> {
  const address = validAddress();

  if (!force && Date.now() - connectedAt < CONNECTION_TTL) return address;

  let s = await state(address);

  if (s !== "device") {
    if (s === "offline") await adbRaw(["disconnect", address], 4000).catch(() => {});

    let out: AdbResult;
    try {
      out = await adbRaw(["connect", address], 8000);
    } catch (error) {
      throw explainAdbError(error, address);
    }

    // "adb connect" sai com codigo 0 mesmo quando falha: ler o texto.
    const text = `${out.stdout} ${out.stderr}`;
    if (!/connected to|already connected/i.test(text)) throw explainAdbError({ stdout: text }, address);

    // A autorizacao na TV pode levar um instante.
    for (let i = 0; i < 6; i++) {
      s = await state(address);
      if (s === "device") break;
      await new Promise((r) => setTimeout(r, 500));
    }

    if (s === "unauthorized") throw explainAdbError({ stdout: "unauthorized" }, address);
    if (s !== "device") throw explainAdbError({ stdout: s || "offline" }, address);
  }

  connectedAt = Date.now();
  return address;
}

// ---------------------------------------------------------------------------
// Shell persistente
// ---------------------------------------------------------------------------

type ShellResult = { out: string; code: number };

/** Um "adb shell" aberto; comandos em fila, fim marcado por um eco. */
class PersistentShell {
  private proc?: ChildProcessWithoutNullStreams;
  private buf = "";
  private seq = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private waiting?: {
    tag: string;
    resolve: (r: ShellResult) => void;
    reject: (e: Error) => void;
    timer: NodeJS.Timeout;
  };

  constructor(readonly address: string) {}

  private fail(error: Error) {
    const w = this.waiting;
    this.waiting = undefined;
    if (w) {
      clearTimeout(w.timer);
      w.reject(Object.assign(error, { stdout: this.buf }));
    }
    this.buf = "";
  }

  private start() {
    const p = spawn(env.ADB_PATH, ["-s", this.address, "shell"], { windowsHide: true });
    p.stdout.setEncoding("utf8");
    p.stderr.setEncoding("utf8");
    const onData = (d: string) => {
      this.buf += d;
      this.check();
    };
    p.stdout.on("data", onData);
    p.stderr.on("data", onData);
    p.on("error", (e) => {
      this.proc = undefined;
      this.fail(e);
    });
    p.on("exit", () => {
      this.proc = undefined;
      this.fail(new Error(`adb shell encerrado: ${this.buf.trim().slice(0, 200)}`));
    });
    this.proc = p;
  }

  private check() {
    const w = this.waiting;
    if (!w) return;
    const i = this.buf.indexOf(w.tag);
    if (i < 0) return;
    const m = this.buf.slice(i + w.tag.length).match(/^ (\d+)\r?\n/);
    if (!m) return;
    const out = this.buf.slice(0, i);
    this.buf = this.buf.slice(i + w.tag.length + m[0].length);
    this.waiting = undefined;
    clearTimeout(w.timer);
    w.resolve({ out, code: Number(m[1]) });
  }

  run(cmd: string, timeout: number): Promise<ShellResult> {
    const next = this.chain.then(
      () =>
        new Promise<ShellResult>((resolve, reject) => {
          if (!this.proc || this.proc.exitCode !== null) this.start();
          const tag = `__IVONE_${++this.seq}__`;
          const timer = setTimeout(() => {
            this.waiting = undefined;
            this.proc?.kill();
            reject(Object.assign(new Error(`timed out: ${cmd}`), { killed: true }));
          }, timeout);
          this.waiting = { tag, resolve, reject, timer };
          this.buf = "";
          this.proc!.stdin.write(`${cmd} 2>&1; echo "${tag} $?"\n`);
        }),
    );
    this.chain = next.catch(() => {});
    return next;
  }

  close() {
    this.proc?.kill();
    this.proc = undefined;
  }
}

let persistent: PersistentShell | undefined;

/** Aspas simples para o sh da TV. */
function quote(arg: string): string {
  return /^[\w.:/=,@%+-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * Roda um comando na TV, reconectando e tentando de novo uma vez.
 * tolerant: um comando que rodou mas saiu com erro devolve a saida.
 */
async function shell(args: string[], timeout = 8000, tolerant = false): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const address = await ensureConnected(attempt > 0);
    try {
      if (runner === adbExec) {
        if (!persistent || persistent.address !== address) {
          persistent?.close();
          persistent = new PersistentShell(address);
        }
        const r = await persistent.run(args.map(quote).join(" "), timeout);
        if (r.code !== 0 && !tolerant) {
          throw Object.assign(new Error(`exit ${r.code}`), { stdout: r.out, stderr: "" });
        }
        return r.out;
      }
      const { stdout, stderr } = await adbRaw(["-s", address, "shell", ...args], timeout);
      return `${stdout}${stderr}`;
    } catch (error) {
      const err = explainAdbError(error, address);
      if (tolerant && err.code === "ERRO") {
        const e = error as Partial<AdbResult>;
        return `${e.stdout ?? ""}${e.stderr ?? ""}` || "error";
      }
      connectedAt = 0;
      persistent?.close();
      if (attempt === 0 && ["DESCONECTADA", "OFFLINE", "SEM_RESPOSTA", "ERRO"].includes(err.code)) {
        log.debug("Comando falhou, reconectando", { motivo: err.message });
        continue;
      }
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// Apps
// ---------------------------------------------------------------------------

let packagesCache: { at: number; list: Set<string> } | undefined;
const components = new Map<string, string>();

async function installedPackages(): Promise<Set<string>> {
  if (packagesCache && Date.now() - packagesCache.at < 10 * 60_000) return packagesCache.list;
  const out = await shell(["pm", "list", "packages"], 10000);
  const list = new Set(
    out
      .split(/\r?\n/)
      .map((l) => l.replace(/^package:/, "").trim())
      .filter(Boolean),
  );
  packagesCache = { at: Date.now(), list };
  return list;
}

export async function findApp(key: string): Promise<string | null> {
  const app = appByKey(key);
  if (!app) return null;
  const list = await installedPackages();
  return app.packages.find((p) => list.has(p)) ?? null;
}

/** Apps do catalogo instalados na TV. */
export async function installedCatalog(): Promise<{ app: AppEntry; pkg: string }[]> {
  const list = await installedPackages();
  return CATALOG.flatMap((app) => {
    const pkg = app.packages.find((p) => list.has(p));
    return pkg ? [{ app, pkg }] : [];
  });
}

/** App fora do catalogo: compara o nome falado com os pacotes instalados. */
export async function findInstalledByName(name: string): Promise<string | null> {
  const spoken = normalize(name).replace(/[^a-z0-9]/g, "");
  if (spoken.length < 3) return null;
  const list = await installedPackages();
  let best: { pkg: string; score: number } | null = null;
  for (const pkg of list) {
    if (/^(android|com\.android|com\.google\.android\.(gms|gsf)|com\.amazon\.(device|tv\.(?!settings)|platform|ods|kso|dcp|logan))/.test(pkg)) continue;
    for (const part of pkg.split(".").slice(1)) {
      const p = part.toLowerCase();
      const score = p === spoken ? 0 : p.includes(spoken) || spoken.includes(p) && p.length >= 4 ? 1 : levenshtein(p, spoken);
      if (score <= Math.max(1, Math.floor(spoken.length / 4)) && (!best || score < best.score)) {
        best = { pkg, score };
      }
    }
  }
  return best?.pkg ?? null;
}

async function component(pkg: string): Promise<string | null> {
  const cached = components.get(pkg);
  if (cached) return cached;
  for (const category of ["android.intent.category.LEANBACK_LAUNCHER", "android.intent.category.LAUNCHER"]) {
    const out = await shell(
      ["cmd", "package", "resolve-activity", "--brief", "-a", "android.intent.action.MAIN", "-c", category, pkg],
      8000,
      true,
    );
    const line = out.trim().split(/\r?\n/).pop() ?? "";
    if (/^[\w.]+\/[\w.$]+$/.test(line)) {
      components.set(pkg, line);
      return line;
    }
  }
  return null;
}

/** Abre um pacote: activity resolvida (rapido) ou monkey (reserva). */
async function launchPackage(pkg: string): Promise<void> {
  const comp = await component(pkg);
  if (comp) {
    const out = await shell(["am", "start", "-n", comp], 8000, true);
    if (!/error|exception|does not exist/i.test(out)) return;
    components.delete(pkg);
  }

  // Na Fire TV os apps declaram LEANBACK_LAUNCHER; "-c LAUNCHER" sozinho
  // podia responder "No activities found" sem abrir nada.
  for (const category of ["android.intent.category.LEANBACK_LAUNCHER", "android.intent.category.LAUNCHER"]) {
    const out = await shell(["monkey", "-p", pkg, "-c", category, "1"], 8000, true);
    if (!/no activities found|monkey aborted|error/i.test(out)) return;
  }

  throw new FireTvError(
    `A Fire TV nao abriu o app ${pkg}`,
    "Abra o app uma vez pelo controle (pode haver tela de perfil/atualizacao) e tente de novo.",
    "APP_NAO_ABRIU",
  );
}

async function openApp(keyOrName: string): Promise<string> {
  const entry = appByKey(keyOrName);

  if (entry?.intent) {
    await shell(["am", "start", "-a", entry.intent], 8000, true);
    return entry.label;
  }

  const pkg = entry ? await findApp(entry.key) : await findInstalledByName(keyOrName);
  if (!pkg) {
    throw new FireTvError(
      `${entry?.label ?? `"${keyOrName}"`} nao esta instalado na Fire TV`,
      entry
        ? `Instale o app na Fire TV (pacotes procurados: ${entry.packages.join(", ")}).`
        : "Veja os apps instalados com `npm run tv -- apps`.",
      "SEM_APP",
    );
  }

  await launchPackage(pkg);
  verifyLater(pkg);
  return entry?.label ?? pkg;
}

/** Confere em segundo plano se o app ficou na tela (so para o log). */
function verifyLater(pkg: string) {
  setTimeout(() => {
    void shell(["dumpsys", "window"], 6000, true)
      .then((out) => {
        const focus = out.split(/\r?\n/).find((l) => /mCurrentFocus|mFocusedApp/.test(l))?.trim() ?? "";
        if (focus && !focus.includes(pkg)) {
          log.warn("App pedido, mas outra tela esta na frente", { pacote: pkg, frente: focus.slice(0, 160) });
        }
      })
      .catch(() => {});
  }, 2000).unref();
}

// ---------------------------------------------------------------------------
// Execucao
// ---------------------------------------------------------------------------

export type ExecuteResult = { detail?: string };

async function keys(code: number, times = 1): Promise<void> {
  const n = Math.min(20, Math.max(1, times));
  await shell(["input", "keyevent", ...Array<string>(n).fill(String(code))]);
}

// ---------------------------------------------------------------------------
// Desligar a TV (nao so a Fire TV)
// ---------------------------------------------------------------------------
//
// KEYCODE_SLEEP so faz a Fire TV dormir; muitas TVs ignoram o aviso de
// HDMI-CEC que vem junto. KEYCODE_TV_POWER pede pelo HDMI-CEC que a TV
// desligue (Fire OS 8 / Android 11+). TV_POWER_OFF no .env escolhe o
// metodo; "npm run tv -- testar-desligar" mostra qual funciona na sua TV.

export const POWER_OFF_METHODS = {
  sleep: [223], // KEYCODE_SLEEP: so a Fire TV (a TV desliga se aceitar o CEC)
  tv_power: [177], // KEYCODE_TV_POWER: pede a TV para desligar pelo HDMI-CEC
  tv_power_sleep: [177, 223], // os dois
  power: [26], // KEYCODE_POWER
} as const;
export type PowerOffMethod = keyof typeof POWER_OFF_METHODS | "auto";

/** A Fire TV esta acordada? undefined se nao der para saber. */
export async function fireTvAwake(): Promise<boolean | undefined> {
  const out = await shell(["dumpsys", "power"], 6000, true).catch(() => "");
  const m = out.match(/mWakefulness=(\w+)/);
  return m ? m[1] === "Awake" : undefined;
}

export async function powerOff(method: PowerOffMethod = (process.env.TV_POWER_OFF as PowerOffMethod) || "auto"): Promise<string> {
  if (method !== "auto" && method in POWER_OFF_METHODS) {
    for (const code of POWER_OFF_METHODS[method]) {
      await keys(code);
      await new Promise((r) => setTimeout(r, 800));
    }
    return method;
  }
  // auto: pede a TV para desligar pelo HDMI-CEC; se a Fire TV continuar
  // acordada, faz ela dormir tambem. TV_POWER alterna: so e enviado com a
  // Fire TV acordada (a TV deve estar ligada).
  if ((await fireTvAwake()) !== false) await keys(POWER_OFF_METHODS.tv_power[0]);
  await new Promise((r) => setTimeout(r, 1500));
  if ((await fireTvAwake()) !== false) await keys(KEYS.POWER_OFF);
  return "auto";
}

/** Informacoes da Fire TV que dizem se ela consegue desligar a TV. */
export async function powerInfo(): Promise<Record<string, string>> {
  const get = async (args: string[]) => (await shell(args, 6000, true).catch(() => "")).trim().split(/\r?\n/)[0] ?? "";
  return {
    android: await get(["getprop", "ro.build.version.release"]),
    fireOs: await get(["getprop", "ro.build.version.name"]),
    hdmiCec: await get(["settings", "get", "global", "hdmi_control_enabled"]),
    desligarTvJunto: await get(["getprop", "persist.sys.hdmi.send_standby_on_sleep"]),
    cecCmd: (await shell(["cmd", "hdmi_control", "help"], 6000, true).catch(() => "")).includes("onetouchplay") ? "sim" : "nao",
  };
}

export async function execute(action: Reaction["action"], params: ActionParams = {}): Promise<ExecuteResult> {
  switch (action) {
    case "NONE":
      return {};

    case "NETFLIX":
    case "YOUTUBE":
    case "OPEN_APP": {
      const target = action === "OPEN_APP" ? params.app : action;
      if (!target) throw new FireTvError("Qual app?", "", "ERRO");
      await keys(KEYS.POWER_ON); // acorda a TV antes
      return { detail: await openApp(target) };
    }

    case "YOUTUBE_SEARCH": {
      const pkg = await findApp("YOUTUBE");
      if (!pkg) throw new FireTvError("YouTube nao esta instalado na Fire TV", "Instale o YouTube.", "SEM_APP");
      await keys(KEYS.POWER_ON);
      // "toca o video X": com YOUTUBE_API_KEY abre o primeiro video direto.
      const video = params.play ? await findVideo(params.query ?? "") : null;
      const url = video
        ? `https://www.youtube.com/watch?v=${video.id}`
        : `https://www.youtube.com/results?search_query=${encodeURIComponent(params.query ?? "")}`;
      const out = await shell(["am", "start", "-a", "android.intent.action.VIEW", "-d", url, pkg], 8000, true);
      if (/error|exception/i.test(out)) await launchPackage(pkg);
      return { detail: video ? video.title : `busca "${params.query}"` };
    }

    case "POWER_OFF":
      return { detail: await powerOff() };

    case "POWER_ON":
      await keys(KEYS.POWER_ON);
      // Android 11+: pede para a TV ligar e mudar para a entrada da Fire TV.
      await shell(["cmd", "hdmi_control", "onetouchplay"], 5000, true).catch(() => "");
      return {};

    default: {
      const code = KEYS[action];
      if (code === undefined) throw new FireTvError(`Acao desconhecida: ${action}`, "", "ERRO");
      await keys(code, params.count ?? 1);
      return {};
    }
  }
}

// ---------------------------------------------------------------------------
// Diagnostico e monitor
// ---------------------------------------------------------------------------

export type FireTvStatus = {
  enabled: boolean;
  ok: boolean;
  address: string;
  message: string;
  fix?: string;
  code?: string;
  apps?: Record<string, string | null>;
  /** HDMI-CEC ligado na Fire TV (necessario para ligar/desligar a TV). */
  cec?: boolean;
  at: string;
};

export async function checkFireTv(): Promise<FireTvStatus> {
  const base = { enabled: fireTvEnabled(), address: env.FIRE_TV_ADDRESS, at: new Date().toISOString() };
  try {
    await adbRaw(["version"], 5000).catch((e) => {
      throw explainAdbError(e);
    });
    await ensureConnected(true);
    const installed = await installedCatalog();
    const apps = Object.fromEntries(installed.map(({ app, pkg }) => [app.label, pkg]));
    const cecOut = (await shell(["settings", "get", "global", "hdmi_control_enabled"], 5000, true)).trim();
    const cec = cecOut === "1" ? true : cecOut === "0" ? false : undefined;
    return { ...base, ok: true, message: "Fire TV conectada", apps, cec };
  } catch (error) {
    const e = explainAdbError(error);
    return { ...base, ok: false, message: e.message, fix: e.fix, code: e.code };
  }
}

let monitorStatus: FireTvStatus | undefined;

export function fireTvStatus(): FireTvStatus | undefined {
  return monitorStatus;
}

/**
 * Conecta ao iniciar, confere a cada minuto e mantem a conexao "quente"
 * (um eco a cada 20 s) para o primeiro comando nao esperar reconexao.
 */
export function startFireTvMonitor(intervalMs = 60_000): void {
  if (!fireTvEnabled()) {
    log.warn(
      "Fire TV DESATIVADA (FIRE_TV_ENABLED=false): comandos como 'abre o Netflix' sao reconhecidos mas NADA e enviado a TV",
      { ativar: "FIRE_TV_ENABLED=true no .env", testar: "npm run tv -- status" },
    );
    return;
  }

  const tick = async () => {
    const s = await checkFireTv();
    const changed = !monitorStatus || monitorStatus.ok !== s.ok || monitorStatus.code !== s.code;
    monitorStatus = s;
    if (!changed) return;

    if (s.ok) {
      log.info("Fire TV conectada", {
        endereco: s.address,
        apps: Object.keys(s.apps ?? {}).join(", ") || "nenhum do catalogo",
        hdmiCec: s.cec === undefined ? "?" : s.cec ? "ligado" : "DESLIGADO",
      });
      if (s.cec === false) {
        log.warn("HDMI-CEC desligado: o robo nao consegue ligar/desligar a TV, so a Fire TV", {
          ativar: "Fire TV: Configuracoes > Tela e sons > Controle de dispositivos HDMI CEC = Ligado",
        });
      }
    } else {
      log.error(s.message, { verificar: s.fix });
    }
  };

  void tick();
  setInterval(() => void tick(), intervalMs).unref();
  setInterval(() => {
    if (monitorStatus?.ok) void shell(["echo", "ok"], 4000).catch(() => {});
  }, 20_000).unref();
}
