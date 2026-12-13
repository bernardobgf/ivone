// Testa a Fire TV sem precisar falar com o robo.
//
//   npm run tv -- status       diagnostico (ADB, conexao, apps instalados)
//   npm run tv -- netflix      executa uma acao (netflix, youtube, home, back,
//                              play_pause, up, down, left, right, ok,
//                              power_on, power_off, volume_up, volume_down, mute)
//   npm run tv -- todas        testa todas as teclas seguras e os dois apps

import "dotenv/config";
import { checkFireTv, execute, explainAdbError } from "./firestick.js";
import { actions, type Reaction } from "./personality.js";

process.env.LOG_LEVEL ??= "debug";

const arg = (process.argv[2] ?? "status").toUpperCase();

async function run(action: Reaction["action"]): Promise<boolean> {
  const t0 = Date.now();
  try {
    const r = await execute(action);
    const extra = r.detail ? ` app=${r.detail}${r.verified === false ? " (NAO apareceu na tela)" : r.verified ? " (na tela)" : ""}` : "";
    console.log(`OK     ${action.padEnd(12)} ${Date.now() - t0} ms${extra}`);
    return true;
  } catch (error) {
    const e = explainAdbError(error);
    console.log(`FALHOU ${action.padEnd(12)} ${e.message}\n       -> ${e.fix}`);
    return false;
  }
}

const s = await checkFireTv();
console.log(
  s.ok
    ? `Fire TV conectada (${s.address}) | Netflix: ${s.apps?.NETFLIX ?? "NAO INSTALADO"} | YouTube: ${s.apps?.YOUTUBE ?? "NAO INSTALADO"}`
    : `Fire TV com problema: ${s.message}\n  -> ${s.fix}`,
);
if (!s.enabled) {
  console.log("Atencao: FIRE_TV_ENABLED=false no .env, entao o robo NAO envia comandos a TV (so este teste envia).");
}

if (arg === "STATUS") process.exit(s.ok ? 0 : 1);
if (!s.ok) process.exit(1);

if (arg === "TODAS") {
  let ok = true;
  for (const a of ["POWER_ON", "HOME", "DOWN", "UP", "RIGHT", "LEFT", "BACK", "VOLUME_UP", "VOLUME_DOWN", "MUTE", "MUTE", "NETFLIX", "HOME", "YOUTUBE", "HOME"] as const) {
    ok = (await run(a)) && ok;
    await new Promise((r) => setTimeout(r, a === "NETFLIX" || a === "YOUTUBE" ? 3000 : 700));
  }
  process.exit(ok ? 0 : 1);
}

if (!(actions as readonly string[]).includes(arg) || arg === "NONE") {
  console.log(`Acao desconhecida: ${arg}. Use: status, todas, ${actions.filter((a) => a !== "NONE").join(", ").toLowerCase()}`);
  process.exit(2);
}

process.exit((await run(arg as Reaction["action"])) ? 0 : 1);
