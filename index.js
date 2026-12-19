// Starts both bots from one process, for hosts that give you one server
// (many panels run index.js by default). Each bot only starts if its token is set.
// If a bot crashes it is restarted after 5 seconds.

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv } from "./src/common.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const getEnv = loadEnv();
const bots = [
  { name: "Pixel Mod", file: "src/pixel-mod.mjs", token: "PIXEL_MOD_TOKEN" },
  { name: "Pixel Security", file: "src/pixel-security.mjs", token: "PIXEL_SECURITY_TOKEN" },
];

function start(bot) {
  const child = spawn(process.execPath, [join(here, bot.file)], { stdio: "inherit", cwd: here });
  child.on("exit", (code) => {
    if (code === 1) { console.error(`${bot.name} stopped with a setup error, not restarting. Fix the message above.`); return; }
    console.error(`${bot.name} exited (${code}), restarting in 5s`);
    setTimeout(() => start(bot), 5000);
  });
}

let started = 0;
for (const bot of bots) {
  if (!getEnv(bot.token)) { console.log(`${bot.token} not set, skipping ${bot.name}`); continue; }
  start(bot); started++;
}
if (!started) { console.error("No tokens found. Copy .env.example to .env and add at least one token."); process.exit(1); }
