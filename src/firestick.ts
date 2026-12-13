// Controle da Fire TV pelo ADB (Wi-Fi).
//
// Antes: cada comando chamava `adb -s IP shell ...` sem nunca fazer
// `adb connect`, entao so funcionava se alguem tivesse conectado na mao;
// erros como "device offline" ou app que nao abriu passavam em silencio.
//
// Agora:
// - conecta sozinho (e reconecta se a TV reiniciar ou o Wi-Fi cair);
// - traduz os erros do ADB em causa + como resolver;
// - abre apps procurando o pacote instalado e a categoria certa da Fire TV
//   (LEANBACK_LAUNCHER), acorda a TV antes e confere se o app abriu;
// - comandos em fila (um por vez), com nova tentativa apos reconectar.

import { execFile } from "node:child_process";
import { env } from "./config.js";
import { logger } from "./log.js";
import type { Reaction } from "./personality.js";

const log = logger("FIRE TV");

export type TvAction = Exclude<Reaction["action"], "NONE">;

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
  POWER_ON: 224, // KEYCODE_WAKEUP: liga a TV pelo HDMI-CEC
  POWER_OFF: 223, // KEYCODE_SLEEP
};

/** Pacotes conhecidos de cada app (o primeiro instalado e usado). */
const APPS: Record<"NETFLIX" | "YOUTUBE", string[]> = {
  NETFLIX: ["com.netflix.ninja", "com.netflix.mediaclient"],
  YOUTUBE: [
    "com.amazon.firetv.youtube",
    "com.google.android.youtube.tv",
    "com.amazon.firetv.youtube.tv",
    "com.google.android.youtube.tvkids",
  ],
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

/** Roda um comando na TV, reconectando e tentando de novo uma vez. */
async function shell(args: string[], timeout = 8000, tolerant = false): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const address = await ensureConnected(attempt > 0);
    try {
      const { stdout, stderr } = await adbRaw(["-s", address, "shell", ...args], timeout);
      return `${stdout}${stderr}`;
    } catch (error) {
      const err = explainAdbError(error, address);
      // Comando rodou na TV mas saiu com erro (ex.: monkey sem activity):
      // devolve a saida para quem chamou decidir.
      if (tolerant && err.code === "ERRO") {
        const e = error as Partial<AdbResult>;
        return `${e.stdout ?? ""}${e.stderr ?? ""}` || "error";
      }
      connectedAt = 0;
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

export async function findApp(app: "NETFLIX" | "YOUTUBE"): Promise<string | null> {
  const list = await installedPackages();
  return APPS[app].find((p) => list.has(p)) ?? null;
}

async function launch(app: "NETFLIX" | "YOUTUBE"): Promise<string> {
  const pkg = await findApp(app);
  if (!pkg) {
    throw new FireTvError(
      `${app === "NETFLIX" ? "Netflix" : "YouTube"} nao esta instalado na Fire TV`,
      `Instale o app na Fire TV. Pacotes procurados: ${APPS[app].join(", ")}`,
      "SEM_APP",
    );
  }

  // Na Fire TV os apps declaram LEANBACK_LAUNCHER; o antigo "-c LAUNCHER"
  // podia responder "No activities found" sem abrir nada.
  for (const category of ["android.intent.category.LEANBACK_LAUNCHER", "android.intent.category.LAUNCHER"]) {
    const out = await shell(["monkey", "-p", pkg, "-c", category, "1"], 8000, true);
    if (!/no activities found|monkey aborted|error/i.test(out)) return pkg;
    log.debug("monkey nao abriu", { pacote: pkg, categoria: category, saida: out.trim().slice(0, 120) });
  }

  // Ultimo recurso: descobrir a activity e abrir com "am start".
  const resolved = (
    await shell(["cmd", "package", "resolve-activity", "--brief", pkg], 8000, true).catch(() => "")
  )
    .trim()
    .split(/\r?\n/)
    .pop();
  if (resolved && resolved.includes("/")) {
    const out = await shell(["am", "start", "-n", resolved], 8000, true);
    if (!/error/i.test(out)) return pkg;
  }

  throw new FireTvError(
    `A Fire TV nao abriu o app ${pkg}`,
    "Abra o app uma vez pelo controle (pode haver tela de perfil/atualizacao) e tente de novo.",
    "APP_NAO_ABRIU",
  );
}

/** Confere se o app ficou em primeiro plano (so para o log). */
async function foreground(): Promise<string> {
  const out = await shell(["dumpsys", "window"], 6000).catch(() => "");
  const line = out.split(/\r?\n/).find((l) => /mCurrentFocus|mFocusedApp/.test(l)) ?? "";
  return line.trim();
}

// ---------------------------------------------------------------------------
// Execucao
// ---------------------------------------------------------------------------

let chain: Promise<unknown> = Promise.resolve();

/** Um comando por vez: a TV nao recebe teclas fora de ordem. */
function queued<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.then(fn, fn);
  chain = next.catch(() => {});
  return next;
}

export type ExecuteResult = { detail?: string; verified?: boolean };

export function execute(action: Reaction["action"]): Promise<ExecuteResult> {
  if (action === "NONE") return Promise.resolve({});

  return queued(async () => {
    if (action === "NETFLIX" || action === "YOUTUBE") {
      // Acorda a TV (HDMI-CEC) antes de abrir o app.
      await shell(["input", "keyevent", String(KEYS.POWER_ON)]);
      const pkg = await launch(action);

      await new Promise((r) => setTimeout(r, 1500));
      const focus = await foreground();
      const verified = focus ? focus.includes(pkg) : undefined;
      if (verified === false) {
        log.warn("App pedido mas outra tela esta na frente", { pacote: pkg, frente: focus.slice(0, 160) });
      }
      return { detail: pkg, verified };
    }

    const key = KEYS[action];
    if (key === undefined) throw new FireTvError(`Acao desconhecida: ${action}`, "", "ERRO");
    await shell(["input", "keyevent", String(key)]);
    return {};
  });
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
  at: string;
};

export async function checkFireTv(): Promise<FireTvStatus> {
  const base = { enabled: fireTvEnabled(), address: env.FIRE_TV_ADDRESS, at: new Date().toISOString() };
  try {
    await adbRaw(["version"], 5000).catch((e) => {
      throw explainAdbError(e);
    });
    await ensureConnected(true);
    const apps = {
      NETFLIX: await findApp("NETFLIX"),
      YOUTUBE: await findApp("YOUTUBE"),
    };
    return { ...base, ok: true, message: "Fire TV conectada", apps };
  } catch (error) {
    const e = explainAdbError(error);
    return { ...base, ok: false, message: e.message, fix: e.fix, code: e.code };
  }
}

let monitorStatus: FireTvStatus | undefined;

export function fireTvStatus(): FireTvStatus | undefined {
  return monitorStatus;
}

/** Conecta ao iniciar e confere a cada minuto. Loga so mudancas. */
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
      const missing = Object.entries(s.apps ?? {})
        .filter(([, p]) => !p)
        .map(([a]) => a);
      log.info("Fire TV conectada", {
        endereco: s.address,
        netflix: s.apps?.NETFLIX ?? "NAO INSTALADO",
        youtube: s.apps?.YOUTUBE ?? "NAO INSTALADO",
      });
      if (missing.length) log.warn("Apps nao encontrados na Fire TV", { apps: missing.join(", ") });
    } else {
      log.error(s.message, { verificar: s.fix });
    }
  };

  void tick();
  setInterval(() => void tick(), intervalMs).unref();
}
