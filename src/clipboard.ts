import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { chatHome } from "./paths.ts";

export function attachmentsDir(home = chatHome()): string {
  return join(home, "attachments");
}

function makeAttachmentPath(home: string, ext = "png"): string {
  const dir = attachmentsDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
    "-",
    String(now.getHours()).padStart(2, "0"),
    String(now.getMinutes()).padStart(2, "0"),
    String(now.getSeconds()).padStart(2, "0"),
  ].join("");
  const id = randomBytes(2).toString("hex");
  return join(dir, `paste-${stamp}-${id}.${ext}`);
}

const MACOS_CLIPBOARD_JXA = `
ObjC.import("AppKit");
ObjC.import("Foundation");

function run(argv) {
  const destPath = argv[0];
  const pb = $.NSPasteboard.generalPasteboard;

  // 1. Prefer copied Finder file URLs (no copying needed).
  const filePaths = [];
  const items = pb.pasteboardItems;
  if (items && items.count > 0) {
    for (let i = 0; i < items.count; i++) {
      const item = items.objectAtIndex(i);
      const urlStr = item.stringForType("public.file-url");
      if (urlStr) {
        const url = $.NSURL.URLWithString(urlStr);
        if (url && url.isFileURL) {
          const path = ObjC.unwrap(url.path);
          if (path && filePaths.indexOf(path) === -1) filePaths.push(path);
        }
      }
    }
  }
  if (filePaths.length > 0) {
    return JSON.stringify({ kind: "files", paths: filePaths });
  }

  // 2. Otherwise save clipboard PNG or TIFF image as PNG.
  let pngData = pb.dataForType($.NSPasteboardTypePNG);
  if (!pngData || pngData.length === 0) {
    const tiffData = pb.dataForType($.NSPasteboardTypeTIFF);
    if (tiffData && tiffData.length > 0) {
      const rep = $.NSBitmapImageRep.imageRepWithData(tiffData);
      if (rep) {
        pngData = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
      }
    }
  }
  if (pngData && pngData.length > 0) {
    const ok = pngData.writeToFileAtomically($(destPath), true);
    if (ok) return JSON.stringify({ kind: "image", paths: [destPath] });
  }

  return JSON.stringify({ kind: "none", paths: [] });
}
`;

export interface ClipboardAttachResult {
  kind: "files" | "image" | "none";
  paths: string[];
}

/**
 * Extracts copied file paths or saves a clipboard screenshot/image as PNG
 * into ~/.herdr-chat/attachments so it can be attached to a chat message.
 */
export function extractClipboardAttachments(home = chatHome()): ClipboardAttachResult {
  if (process.platform === "darwin") {
    const dest = makeAttachmentPath(home, "png");
    const res = spawnSync("osascript", ["-l", "JavaScript", "-e", MACOS_CLIPBOARD_JXA, dest], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    if (res.status !== 0) {
      return { kind: "none", paths: [] };
    }
    const line = (res.stdout || "").trim().split("\n").at(-1) ?? "";
    try {
      const parsed = JSON.parse(line) as ClipboardAttachResult;
      const valid = (parsed.paths ?? []).filter(p => typeof p === "string" && p.length > 0 && existsSync(p));
      if (!valid.length) return { kind: "none", paths: [] };
      return { kind: parsed.kind ?? "files", paths: valid };
    } catch {
      return { kind: "none", paths: [] };
    }
  }

  // Linux best-effort PNG clipboard fallback (wl-paste or xclip)
  const dest = makeAttachmentPath(home, "png");
  for (const [cmd, args] of [
    ["wl-paste", ["--type", "image/png"]],
    ["xclip", ["-selection", "clipboard", "-t", "image/png", "-o"]],
  ] as const) {
    const res = spawnSync(cmd, args, { timeout: 3000, windowsHide: true });
    if (res.status === 0 && res.stdout && res.stdout.length > 0) {
      Bun.write(dest, res.stdout);
      if (existsSync(dest) && statSync(dest).size > 0) {
        return { kind: "image", paths: [dest] };
      }
    }
  }
  return { kind: "none", paths: [] };
}
