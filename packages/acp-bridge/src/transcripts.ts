import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { TranscriptEntry } from "@agentdeck/protocol";
import { record } from "./rpc.js";

function pathComponent(id: string): string {
  if (id === "") return "%";
  if (id === "." || id === "..") return id.replaceAll(".", "%2E");
  return encodeURIComponent(id);
}

export class Transcripts {
  private readonly directory?: string;
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly sequences = new Map<string, number>();

  constructor(directory: string | null | undefined, agentId: string) {
    if (directory != null) this.directory = join(directory, pathComponent(agentId));
  }

  private path(sessionId: string): string {
    return join(this.directory!, pathComponent(sessionId) + ".jsonl");
  }

  private async read(sessionId: string): Promise<{ entries: TranscriptEntry[]; needsNewline: boolean }> {
    let source: string;
    try {
      source = await readFile(this.path(sessionId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entries: [], needsNewline: false };
      throw error;
    }
    const entries: TranscriptEntry[] = [];
    for (const line of source.split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = record(JSON.parse(line));
        if (entry && Number.isSafeInteger(entry.seq) && typeof entry.seq === "number" &&
          entry.seq > (entries.at(-1)?.seq ?? 0) && typeof entry.at === "string" &&
          (entry.kind === "update" || entry.kind === "permission" || entry.kind === "user" ||
            entry.kind === "assistant") && Object.hasOwn(entry, "payload")) {
          entries.push({ seq: entry.seq, at: entry.at, kind: entry.kind, payload: entry.payload });
        }
      } catch {
        // A partial write can leave a malformed record at the end of the file.
      }
    }
    return { entries, needsNewline: source.length > 0 && !source.endsWith("\n") };
  }

  append(sessionId: string, kind: TranscriptEntry["kind"], payload: unknown): Promise<void> {
    const directory = this.directory;
    if (directory === undefined) return Promise.resolve();

    const at = new Date().toISOString();
    const job = (this.jobs.get(sessionId) ?? Promise.resolve()).then(async () => {
      let lastSeq = this.sequences.get(sessionId);
      let needsNewline = false;
      if (lastSeq === undefined) {
        const previous = await this.read(sessionId);
        lastSeq = previous.entries.at(-1)?.seq ?? 0;
        needsNewline = previous.needsNewline;
      }

      const entry: TranscriptEntry = { seq: lastSeq + 1, at, kind, payload };
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await appendFile(this.path(sessionId), (needsNewline ? "\n" : "") + JSON.stringify(entry) + "\n", { mode: 0o600 });
        this.sequences.set(sessionId, entry.seq);
      } catch (error) {
        this.sequences.delete(sessionId);
        throw error;
      }
    });

    const settled = job.catch(() => {}).then(() => {
      if (this.jobs.get(sessionId) === settled) this.jobs.delete(sessionId);
    });
    this.jobs.set(sessionId, settled);
    return job;
  }

  async transcript(sessionId: string, afterSeq: number): Promise<{ entries: TranscriptEntry[]; nextSeq: number }> {
    if (this.directory === undefined) return { entries: [], nextSeq: afterSeq };
    await this.jobs.get(sessionId);
    const { entries } = await this.read(sessionId);
    const page = entries.filter((entry) => entry.seq > afterSeq);
    return { entries: page, nextSeq: page.at(-1)?.seq ?? afterSeq };
  }

  async drain(): Promise<void> {
    await Promise.all(this.jobs.values());
  }
}
