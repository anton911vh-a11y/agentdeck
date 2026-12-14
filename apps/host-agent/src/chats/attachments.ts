import { randomUUID } from "node:crypto";
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { HostError } from "../util.ts";
import { asRecord, asText } from "./types.ts";

export type AttachmentMode = "acp-image" | "codex" | "claude";

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const INLINE_TEXT_LIMIT = 48 * 1024;
const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;

export function uploadsDir(home: string): string {
  return join(home, "uploads");
}

function safeName(name: string, fallback: string): string {
  const clean = basename(name || fallback).replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "");
  return clean.slice(0, 80) || fallback;
}

function extForMime(mimeType: string): string {
  const mime = mimeType.toLowerCase().split(";")[0].trim();
  switch (mime) {
    case "image/png": return "png";
    case "image/jpeg":
    case "image/jpg": return "jpg";
    case "image/webp": return "webp";
    case "image/gif": return "gif";
    case "application/pdf": return "pdf";
    case "application/json": return "json";
    case "text/markdown": return "md";
    case "text/plain": return "txt";
    default: return "bin";
  }
}

function isTextMime(mimeType: string): boolean {
  const mime = mimeType.toLowerCase().split(";")[0].trim();
  return mime.startsWith("text/") || [
    "application/json",
    "application/xml",
    "application/javascript",
    "application/typescript",
    "application/x-yaml",
    "application/yaml",
    "application/toml",
    "application/sql",
  ].includes(mime);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function pruneOldUploads(dir: string): Promise<void> {
  try {
    const now = Date.now();
    const entries = await readdir(dir);
    await Promise.all(entries.map(async entry => {
      const target = join(dir, entry);
      const info = await stat(target).catch(() => undefined);
      if (info?.isFile() && now - info.mtimeMs > UPLOAD_TTL_MS) {
        await unlink(target).catch(() => {});
      }
    }));
  } catch {
    // Ignore cleanup errors.
  }
}

function decodeBase64(data: string): Buffer {
  const stripped = data.replace(/\s+/g, "");
  const buf = Buffer.from(stripped, "base64");
  if (buf.length > MAX_ATTACHMENT_BYTES) {
    throw new HostError("bad-request", `Attachment exceeds ${formatBytes(MAX_ATTACHMENT_BYTES)} limit`);
  }
  return buf;
}

export async function stageAttachments(
  home: string,
  blocks: unknown[],
  mode: AttachmentMode,
): Promise<{ blocks: unknown[]; stagedPaths: string[] }> {
  const dir = uploadsDir(home);
  let ensured = false;
  const stagedPaths: string[] = [];

  const writeUpload = async (filename: string, data: Buffer): Promise<string> => {
    if (!ensured) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      ensured = true;
      void pruneOldUploads(dir);
    }
    if (data.length > MAX_ATTACHMENT_BYTES) {
      throw new HostError("bad-request", `Attachment exceeds ${formatBytes(MAX_ATTACHMENT_BYTES)} limit`);
    }
    const target = join(dir, `${Date.now()}-${randomUUID().slice(0, 8)}-${safeName(filename, "file")}`);
    await writeFile(target, data, { mode: 0o600 });
    stagedPaths.push(target);
    return target;
  };

  const out: unknown[] = [];
  for (const raw of blocks) {
    const block = asRecord(raw);
    const type = asText(block.type);
    if (type === "text") {
      const text = asText(block.text) ?? "";
      if (!text) continue;
      out.push(mode === "codex" ? { type: "text", text, text_elements: [] } : { type: "text", text });
      continue;
    }

    if (type === "image") {
      const data = asText(block.data);
      const mimeType = asText(block.mimeType) || "image/jpeg";
      if (!data) continue;
      const bytes = decodeBase64(data);
      if (mode === "acp-image") {
        out.push({ type: "image", data, mimeType });
      } else if (mode === "codex") {
        const path = await writeUpload(`image.${extForMime(mimeType)}`, bytes);
        out.push({ type: "localImage", path });
      } else {
        await writeUpload(`image.${extForMime(mimeType)}`, bytes);
        out.push({ type: "image", source: { type: "base64", media_type: mimeType, data } });
      }
      continue;
    }

    if (type === "resource" || type === "resource_link") {
      const res = block.resource !== undefined ? asRecord(block.resource) : block;
      const uri = asText(res.uri) ?? asText(block.uri) ?? "";
      const mimeType = asText(res.mimeType) ?? asText(block.mimeType) ?? "application/octet-stream";
      const rawName = asText(res.name) ?? asText(block.name) ?? (uri ? basename(uri.split("?")[0]) : `attachment.${extForMime(mimeType)}`);
      const textVal = asText(res.text);
      const blobVal = asText(res.blob);

      let buf: Buffer | undefined;
      let inlineText: string | undefined;
      if (textVal !== undefined) {
        buf = Buffer.from(textVal, "utf8");
        if (buf.length <= INLINE_TEXT_LIMIT) inlineText = textVal;
      } else if (blobVal !== undefined) {
        buf = decodeBase64(blobVal);
        if (isTextMime(mimeType) && buf.length <= INLINE_TEXT_LIMIT && !buf.includes(0)) {
          inlineText = buf.toString("utf8");
        }
      }

      const savedPath = buf ? await writeUpload(rawName, buf) : undefined;
      const description = inlineText !== undefined
        ? `Прикреплённый файл: ${rawName}${savedPath ? ` (${savedPath})` : ""}\n\`\`\`\n${inlineText}\n\`\`\``
        : `Прикреплённый файл: ${rawName} (${mimeType}${buf ? `, ${formatBytes(buf.length)}` : ""})${savedPath ? ` сохранён в ${savedPath}` : uri ? ` (${uri})` : ""}`;
      out.push(mode === "codex" ? { type: "text", text: description, text_elements: [] } : { type: "text", text: description });
    }
  }

  return { blocks: out, stagedPaths };
}
