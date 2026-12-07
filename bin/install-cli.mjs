import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const binDir = join(homedir(), ".local", "bin");
const target = join(binDir, "herdr-chat");
const entry = join(repoRoot, "src", "cli.ts");

mkdirSync(binDir, { recursive: true });
writeFileSync(target, `#!/usr/bin/env bun\nawait import(${JSON.stringify(`file://${entry}`)});\n`);
chmodSync(target, 0o755);
console.log(`Installed CLI: ${target}`);
