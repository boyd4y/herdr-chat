import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appHome = resolve(process.env.HERDR_APP_HOME || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "herdr-app"));

const modSrc = join(repoRoot, "desktop", "mods", "herdr-chat");
const modDst = join(appHome, "mods", "herdr-chat");
mkdirSync(modDst, { recursive: true });
for (const entry of readdirSync(modSrc, { withFileTypes: true })) {
  if (!entry.isFile() || entry.name.endsWith(".d.ts")) continue;
  copyFileSync(join(modSrc, entry.name), join(modDst, entry.name));
}

const layoutSrc = join(repoRoot, "desktop", "layouts", "herdr-chat.json");
const layoutDst = join(appHome, "layouts", "herdr-chat.json");
mkdirSync(dirname(layoutDst), { recursive: true });
copyFileSync(layoutSrc, layoutDst);

console.log(`Installed Desktop mod: ${modDst}`);
console.log(`Installed Desktop layout: ${layoutDst}`);
console.log("Switch to it when ready: herdr-app do layout.switch --name herdr-chat");
