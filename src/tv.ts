// Testa a Fire TV sem precisar falar com o robo.
//
//   npm run tv -- status              diagnostico (ADB, conexao, apps, HDMI-CEC)
//   npm run tv -- apps                apps do catalogo instalados na TV
//   npm run tv -- netflix             uma acao (power_on, power_off, volume_up,
//                                     mute, home, back, play_pause, menu...)
//   npm run tv -- volume_up 3         acao repetida
//   npm run tv -- app globoplay       abre um app (chave do catalogo ou nome)
//   npm run tv -- busca receita bolo  busca no YouTube
//   npm run tv -- frase "abre o disney"  testa o entendimento + execucao
//   npm run tv -- todas               testa teclas seguras e apps

import "dotenv/config";
import { checkFireTv, execute, explainAdbError, installedCatalog, powerOff, powerInfo, fireTvAwake, POWER_OFF_METHODS, type ActionParams, type PowerOffMethod } from "./firestick.js";
import { actions, matchAction, type Reaction } from "./personality.js";

process.env.LOG_LEVEL ??= "debug";

const [cmd = "status", ...rest] = process.argv.slice(2);
const arg = cmd.toUpperCase();

async function run(action: Reaction["action"], params: ActionParams = {}): Promise<boolean> {
  const t0 = Date.now();
  try {
    const r = await execute(action, params);
    console.log(`OK     ${action.padEnd(14)} ${String(Date.now() - t0).padStart(5)} ms${r.detail ? ` (${r.detail})` : ""}`);
    return true;
  } catch (error) {
    const e = explainAdbError(error);
    console.log(`FALHOU ${action.padEnd(14)} ${e.message}\n       -> ${e.fix}`);
    return false;
  }
}

const s = await checkFireTv();
if (s.ok) {
  console.log(`Fire TV conectada (${s.address})`);
  console.log(`HDMI-CEC: ${s.cec === undefined ? "?" : s.cec ? "ligado (liga/desliga a TV)" : "DESLIGADO: so a Fire TV liga/desliga; ative em Configuracoes > Tela e sons > Controle de dispositivos HDMI CEC"}`);
} else {
  console.log(`Fire TV com problema: ${s.message}\n  -> ${s.fix}`);
}
if (!s.enabled) {
  console.log("Atencao: FIRE_TV_ENABLED=false no .env: o robo NAO envia comandos a TV (so este teste envia).");
}

if (arg === "STATUS") {
  if (s.ok) console.log(`Apps: ${Object.keys(s.apps ?? {}).join(", ") || "nenhum do catalogo"}`);
  process.exit(s.ok ? 0 : 1);
}
if (!s.ok) process.exit(1);

if (arg === "APPS") {
  for (const { app, pkg } of await installedCatalog()) console.log(`  ${app.key.padEnd(14)} ${app.label.padEnd(16)} ${pkg}`);
  process.exit(0);
}

// Experimenta cada jeito de desligar e diz qual apagou a TV.
if (arg === "TESTAR-DESLIGAR") {
  console.log("Fire TV:", await powerInfo());
  const wait = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
  const methods = Object.keys(POWER_OFF_METHODS) as PowerOffMethod[];
  for (const [i, m] of methods.entries()) {
    console.log(`\nLigando a TV para o teste ${i + 1}...`);
    await run("POWER_ON");
    await wait(10);
    console.log(`TESTE ${i + 1} (${m}): olhe a TV agora.`);
    await powerOff(m);
    await wait(8);
    console.log(`  Fire TV ${(await fireTvAwake()) === false ? "dormindo" : "acordada"}. A TV desligou? Anote o numero ${i + 1}.`);
  }
  console.log(`\nColoque no .env o metodo que desligou a TV, por exemplo TV_POWER_OFF=${methods[1]}\n(${methods.map((m, i) => `${i + 1}=${m}`).join(", ")}). Nenhum funcionou? Veja o README (HDMI-CEC da TV).`);
  process.exit(0);
}

if (arg === "APP") process.exit((await run("OPEN_APP", { app: rest.join(" ").toUpperCase().replace(/\s+/g, "_") })) ? 0 : 1);
if (arg === "BUSCA") process.exit((await run("YOUTUBE_SEARCH", { query: rest.join(" ") })) ? 0 : 1);

if (arg === "FRASE") {
  const m = matchAction(rest.join(" "));
  console.log(`Entendido: ${m.action} (regra ${m.rule})`, { app: m.app, vezes: m.count, busca: m.query });
  if (m.action === "NONE") process.exit(1);
  process.exit((await run(m.action, m)) ? 0 : 1);
}

if (arg === "TODAS") {
  let ok = true;
  const plan: [Reaction["action"], ActionParams?][] = [
    ["POWER_ON"], ["HOME"], ["DOWN"], ["UP"], ["RIGHT"], ["LEFT"], ["BACK"],
    ["VOLUME_UP", { count: 2 }], ["VOLUME_DOWN", { count: 2 }], ["MUTE"], ["MUTE"], ["MENU"], ["BACK"],
    ["NETFLIX"], ["HOME"], ["YOUTUBE"], ["HOME"],
  ];
  for (const [a, p] of plan) {
    ok = (await run(a, p)) && ok;
    await new Promise((r) => setTimeout(r, a === "NETFLIX" || a === "YOUTUBE" ? 3000 : 600));
  }
  process.exit(ok ? 0 : 1);
}

if (!(actions as readonly string[]).includes(arg) || arg === "NONE") {
  console.log(`Acao desconhecida: ${cmd}. Use: status, apps, app <nome>, busca <texto>, frase "<texto>", todas, ${actions.filter((a) => a !== "NONE").join(", ").toLowerCase()}`);
  process.exit(2);
}

process.exit((await run(arg as Reaction["action"], { count: Number(rest[0]) || undefined })) ? 0 : 1);
