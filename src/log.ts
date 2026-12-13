// Logger simples, sem dependencias.
//
// Formato:  19:22:01.123 INFO  [#12 STT] Transcrito  texto="Ivone, boa noite." conf=alta
//
// Nivel por LOG_LEVEL=debug|info|warn|error (padrao: info, ou debug quando
// DEBUG_AUDIO=true). Lido a cada chamada, pois o .env pode ser carregado
// depois deste modulo.

export type Level = "debug" | "info" | "warn" | "error";

const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const LABEL: Record<Level, string> = {
  debug: "DEBUG",
  info: "INFO ",
  warn: "WARN ",
  error: "ERRO ",
};

const COLOR: Record<Level, string> = {
  debug: "\x1b[90m",
  info: "",
  warn: "\x1b[33m",
  error: "\x1b[31m",
};

function minLevel(): number {
  const wanted = (process.env.LOG_LEVEL ?? "").toLowerCase() as Level;

  if (wanted in ORDER) return ORDER[wanted];

  return process.env.DEBUG_AUDIO === "true" ? ORDER.debug : ORDER.info;
}

export function enabled(level: Level): boolean {
  return ORDER[level] >= minLevel();
}

function time(): string {
  const d = new Date();
  return (
    d.toTimeString().slice(0, 8) + "." + String(d.getMilliseconds()).padStart(3, "0")
  );
}

function value(v: unknown): string {
  if (v instanceof Error) return JSON.stringify(v.message);
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : v.toFixed(2);
  if (typeof v === "string") return /^[\w.:/@+-]+$/.test(v) ? v : JSON.stringify(v);
  if (v === undefined) return "-";
  return JSON.stringify(v);
}

export type Data = Record<string, unknown>;

export function write(level: Level, tag: string, message: string, data?: Data) {
  if (!enabled(level)) return;

  const fields = data
    ? Object.entries(data)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}=${value(v)}`)
        .join(" ")
    : "";

  const color = process.stdout.isTTY ? COLOR[level] : "";
  const reset = color ? "\x1b[0m" : "";

  const line = `${color}${time()} ${LABEL[level]} [${tag}] ${message}${
    fields ? "  " + fields : ""
  }${reset}`;

  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);

  // Em debug, mostra a pilha de erros inesperados.
  if (level === "error" && data && enabled("debug")) {
    for (const v of Object.values(data)) {
      if (v instanceof Error && v.stack) console.error(v.stack);
    }
  }
}

export type Logger = {
  debug: (message: string, data?: Data) => void;
  info: (message: string, data?: Data) => void;
  warn: (message: string, data?: Data) => void;
  error: (message: string, data?: Data) => void;
  child: (tag: string) => Logger;
};

export function logger(tag: string): Logger {
  return {
    debug: (m, d) => write("debug", tag, m, d),
    info: (m, d) => write("info", tag, m, d),
    warn: (m, d) => write("warn", tag, m, d),
    error: (m, d) => write("error", tag, m, d),
    child: (sub) => logger(`${tag} ${sub}`),
  };
}
