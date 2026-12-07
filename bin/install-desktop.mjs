import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appHome = resolve(process.env.HERDR_APP_HOME || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "herdr-app"));

function atomicCopy(src, dst) {
  mkdirSync(dirname(dst), { recursive: true });
  const tmp = join(dirname(dst), `.herdr-chat-${process.pid}-${Math.random().toString(36).slice(2, 7)}.tmp`);
  try {
    writeFileSync(tmp, readFileSync(src), { flag: "wx" });
    renameSync(tmp, dst);
  } finally {
    try { unlinkSync(tmp); } catch { /* ignore */ }
  }
}

for (const modName of ["herdr-chat", "herdr-chat-spaces"]) {
  const modSrc = join(repoRoot, "desktop", "mods", modName);
  const modDst = join(appHome, "mods", modName);
  mkdirSync(modDst, { recursive: true });
  for (const entry of readdirSync(modSrc, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name.endsWith(".d.ts")) continue;
    atomicCopy(join(modSrc, entry.name), join(modDst, entry.name));
  }
  console.log(`Installed Desktop mod: ${modDst}`);
}

const layoutSrc = join(repoRoot, "desktop", "layouts", "herdr-chat.json");
const layoutDst = join(appHome, "layouts", "herdr-chat.json");
atomicCopy(layoutSrc, layoutDst);
console.log(`Installed Desktop layout: ${layoutDst}`);
console.log("Switch to it when ready: herdr-app do layout.switch --name herdr-chat");
