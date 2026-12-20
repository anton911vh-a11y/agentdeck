import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ChatOpenResult, ChatSummary } from "@agentdeck/protocol";

interface StoredChatLabels {
  chats: Record<string, string>;
  projects: Record<string, string>;
}

const MAX_LABEL_LEN = 120;

function normalizeProjectKey(agentId: string, projectPath: string): string {
  const clean = projectPath.trim().replace(/[\\/]+$/, "");
  return `${agentId}:${clean || projectPath.trim()}`;
}

function normalizeChatKey(agentId: string, chatId: string): string {
  return `${agentId}:${chatId.trim()}`;
}

/**
 * Persistent user-defined custom labels for chats/branches and projects.
 * Works uniformly across every harness (DSH, Antigravity, OpenCode, Codex,
 * Claude, MultiTool, ZCode) without mutating harness-internal databases.
 */
export class ChatLabelStore {
  private readonly file: string;
  private data: StoredChatLabels;

  constructor(deckHome: string) {
    this.file = join(deckHome, "chat-labels.json");
    this.data = this.load();
  }

  private load(): StoredChatLabels {
    try {
      if (!existsSync(this.file)) return { chats: {}, projects: {} };
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Partial<StoredChatLabels>;
      return {
        chats: parsed && typeof parsed.chats === "object" && parsed.chats && !Array.isArray(parsed.chats)
          ? { ...parsed.chats }
          : {},
        projects: parsed && typeof parsed.projects === "object" && parsed.projects && !Array.isArray(parsed.projects)
          ? { ...parsed.projects }
          : {},
      };
    } catch {
      return { chats: {}, projects: {} };
    }
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  renameChat(agentId: string, chatId: string, title: string): { chatId: string; title: string } {
    const clean = title.trim().slice(0, MAX_LABEL_LEN);
    const key = normalizeChatKey(agentId, chatId);
    if (!clean) delete this.data.chats[key];
    else this.data.chats[key] = clean;
    this.save();
    return { chatId, title: clean };
  }

  renameProject(agentId: string, projectPath: string, title: string): { projectPath: string; project: string } {
    const clean = title.trim().slice(0, MAX_LABEL_LEN);
    const key = normalizeProjectKey(agentId, projectPath);
    if (!clean) delete this.data.projects[key];
    else this.data.projects[key] = clean;
    this.save();
    return { projectPath, project: clean };
  }

  chatTitle(agentId: string, chatId: string): string | undefined {
    return this.data.chats[normalizeChatKey(agentId, chatId)];
  }

  projectTitle(agentId: string, projectPath: string): string | undefined {
    return this.data.projects[normalizeProjectKey(agentId, projectPath)];
  }

  applyToList(agentId: string, chats: ChatSummary[]): ChatSummary[] {
    return chats.map(chat => {
      const customTitle = this.chatTitle(agentId, chat.id);
      const pathForProject = chat.projectPath || chat.cwd;
      const customProject = pathForProject ? this.projectTitle(agentId, pathForProject) : undefined;
      if (!customTitle && !customProject) return chat;
      return {
        ...chat,
        ...(customTitle ? { title: customTitle } : {}),
        ...(customProject ? { project: customProject } : {}),
      };
    });
  }

  applyToOpen(agentId: string, result: ChatOpenResult): ChatOpenResult {
    const customTitle = this.chatTitle(agentId, result.sessionId);
    if (!customTitle) return result;
    return { ...result, title: customTitle };
  }
}
