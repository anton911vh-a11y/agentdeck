import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Room, RoomTeam, RoomTeamActor } from "../../protocol/src/index.ts";
import {
  deriveLeaderExecutors, LeaderEngine, leaderRetryDelay, MAX_LEADER_SUBTASKS, planLeaderSubtasks, pickLeaderId, type LeaderHostInfo,
} from "../src/leader.ts";
import { Rooms } from "../src/rooms.ts";
import { Store } from "../src/store.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

const host = (id: string, online: boolean, agents: LeaderHostInfo["agents"]): LeaderHostInfo => ({ id, online, agents });

const zcode = { id: "zcode", name: "ZCode", kind: "exec" as const, status: "stopped" as const, builtin: true, capabilities: { acp: false, webUi: false, exec: true } };
const claude = { id: "claude", name: "Claude", kind: "exec" as const, status: "stopped" as const, builtin: true, capabilities: { acp: false, webUi: false, exec: true } };
const dsh = { id: "dsh", name: "DeepSeek Harness", kind: "acp" as const, status: "stopped" as const, builtin: true, capabilities: { acp: true, webUi: false, chat: true } };
const multitool = { id: "multitool", name: "MultiTool", kind: "exec" as const, status: "stopped" as const, builtin: true, capabilities: { acp: false, webUi: false, chat: true } };

const hosts: LeaderHostInfo[] = [
  host("h1", true, [zcode, claude, dsh, multitool]),
  host("h2", true, [claude]),
];

const actor = (hostId: string, agentId: string, extra: Partial<RoomTeamActor> = {}): RoomTeamActor => ({
  id: `agent:${hostId}:${agentId}`, kind: "agent", hostId, agentId, ...extra,
});

const team: RoomTeam = {
  mode: "manual",
  leader: "agent:h1:zcode",
  experts: { apk: "agent:h1:claude", android: "agent:h2:claude" },
  members: [
    actor("h1", "zcode", { model: "GLM-5.4", role: "leader", skills: ["build"] }),
    actor("h1", "claude", { model: "claude-sonnet-4.6", skills: ["apk", "review"] }),
    actor("h1", "dsh"),
    actor("h1", "multitool"),
    actor("h2", "claude", { model: "claude-sonnet-4.6" }),
  ],
};

describe("leader engine planning", () => {
  it("derives executors from the room team and skips non-exec harnesses", () => {
    const executors = deriveLeaderExecutors(team, hosts);
    expect(executors.map(executor => executor.id)).toEqual([
      "agent:h1:claude", "agent:h1:dsh", "agent:h1:multitool", "agent:h1:zcode", "agent:h2:claude",
    ]);
    expect(executors.find(executor => executor.id === "agent:h1:zcode")).toMatchObject({
      model: "GLM-5.4", canExec: true, hostOnline: true, role: "leader",
    });
    // ACP harness and the MultiTool connector cannot be started via task.create.
    expect(executors.find(executor => executor.id === "agent:h1:dsh")?.canExec).toBe(false);
    expect(executors.find(executor => executor.id === "agent:h1:multitool")?.canExec).toBe(false);
  });

  it("plans subtasks with assignee + model by explicit steps, experts, keywords and load", () => {
    const plans = planLeaderSubtasks({
      id: "rtask-000001",
      title: "Собрать APK",
      subtasks: [
        { title: "Подписать APK", model: "gpt-6.2-sol" },
        { title: "Проверить apk подпись" },
        { title: "Обновить changelog", assignee: "agent:h2:claude" },
      ],
      maxAttempts: 2,
    }, deriveLeaderExecutors(team, hosts), team, "/work/project");

    expect(plans).toHaveLength(3);
    expect(plans[0]).toMatchObject({ title: "Подписать APK", assignee: "agent:h1:claude", model: "gpt-6.2-sol", maxAttempts: 2 });
    expect(plans[0].prompt).toContain("Общая задача: Собрать APK");
    expect(plans[0].prompt).toContain("Проект: /work/project");
    expect(plans[1]).toMatchObject({ title: "Проверить apk подпись", assignee: "agent:h1:claude", model: "claude-sonnet-4.6" });
    expect(plans[2]).toMatchObject({ title: "Обновить changelog", assignee: "agent:h2:claude", model: "claude-sonnet-4.6" });
    expect(plans.map(plan => plan.hostId)).toEqual(["h1", "h1", "h2"]);
  });

  it("splits newline/numbered prompts and balances work across workers of equal weight", () => {
    const plans = planLeaderSubtasks({
      id: "rtask-000002",
      title: "Релиз",
      prompt: "1. Собрать проект\n2. Запушить теги\n- Проверить отчёт",
    }, deriveLeaderExecutors({ mode: "manual", members: [actor("h1", "zcode", { model: "GLM-5.4" }), actor("h1", "claude", { model: "claude-sonnet-4.6" }), actor("h2", "claude", { model: "claude-sonnet-4.6" })] }, hosts), { mode: "manual" });
    expect(plans.map(plan => plan.title)).toEqual(["Собрать проект", "Запушить теги", "Проверить отчёт"]);
    // The least-loaded worker gets the first step; subsequent steps spread across workers.
    expect(new Set(plans.map(plan => plan.assignee)).size).toBeGreaterThan(1);
    expect(plans.every(plan => plan.prompt.includes("Общая задача: Релиз"))).toBe(true);
  });

  it("returns no subtasks when the team has no exec-capable actors", () => {
    const plans = planLeaderSubtasks({ id: "rtask-000003", title: "anything" }, deriveLeaderExecutors({ mode: "manual", members: [actor("h1", "dsh"), actor("h1", "multitool")] }, hosts));
    expect(plans).toEqual([]);
    expect(deriveLeaderExecutors(undefined, hosts)).toEqual([]);
  });

  it("picks the team leader, falling back to an exec-capable actor", () => {
    const executors = deriveLeaderExecutors(team, hosts);
    expect(pickLeaderId(team, executors)).toBe("agent:h1:zcode");
    const acpLeader = deriveLeaderExecutors({ ...team, leader: "agent:h1:dsh" }, hosts);
    expect(pickLeaderId({ ...team, leader: "agent:h1:dsh" }, acpLeader)).toBe("agent:h1:dsh");
    expect(pickLeaderId({ mode: "manual", members: team.members }, executors, "agent:h2:claude")).toBe("agent:h2:claude");
    expect(pickLeaderId({ mode: "manual", members: team.members }, executors)).toBe("agent:h1:claude");
  });

  it("keeps expert skills on team actors through relay validation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agentdeck-leader-rooms-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const store = new Store(dir, "secret-1234567890");
    const rooms = new Rooms(store);
    const room: Room = {
      id: "room_1", name: "Team room", projectPath: "/work", ownerId: "u1", hostId: "h1",
      members: [{ userId: "u1", displayName: "Owner", email: "o@example.com", role: "owner", joinedAt: "2026-01-01T00:00:00.000Z" }],
      invitations: [], team: { mode: "manual" }, createdAt: "2026-01-01T00:00:00.000Z",
    };
    store.update(data => {
      data.rooms.push(room);
      data.hosts.push({
        id: "h1", ownerId: "u1", name: "Mac", platform: "darwin", version: "1", hostTokenHash: "x",
        pairedAt: "2026-01-01T00:00:00.000Z", lastSeen: null, agents: [zcode, claude],
      });
    });
    const saved = rooms.updateTeam("room_1", "u1", {
      mode: "manual",
      leader: "agent:h1:zcode",
      members: [
        { kind: "agent", hostId: "h1", agentId: "zcode", skills: [" build ", "android", "android", ""] },
        { kind: "agent", hostId: "h1", agentId: "claude", model: "claude-opus-4.6" },
      ],
    });
    expect(saved.members?.find(member => member.id === "agent:h1:zcode")).toMatchObject({
      model: "GLM-5.3-Flash", role: "leader", skills: ["build", "android"],
    });
    expect(saved.members?.find(member => member.id === "agent:h1:claude")).toMatchObject({ model: "claude-opus-4.6" });
    expect(() => rooms.updateTeam("room_1", "u1", {
      mode: "manual", members: [{ kind: "agent", hostId: "h1", agentId: "claude", skills: "nope" }],
    })).toThrow(/skills/i);
  });
  it("caps subtasks at 32 and computes exponential retry delays", () => {
    const executorTeam: RoomTeam = { mode: "manual", members: [actor("h1", "zcode", { model: "GLM-5.4" })] };
    const executors = deriveLeaderExecutors(executorTeam, hosts);
    const atLimit = Array.from({ length: MAX_LEADER_SUBTASKS }, (_, index) => `Шаг ${index + 1}`).join("\n");
    expect(MAX_LEADER_SUBTASKS).toBe(32);
    expect(planLeaderSubtasks({ id: "rtask-000010", title: "Лимит", prompt: atLimit }, executors, executorTeam)).toHaveLength(32);
    const overLimit = Array.from({ length: 33 }, (_, index) => `Шаг ${index + 1}`).join("\n");
    expect(() => planLeaderSubtasks({ id: "rtask-000011", title: "Лимит", prompt: overLimit }, executors, executorTeam))
      .toThrow(/Слишком много подзадач/);
    expect([leaderRetryDelay(1), leaderRetryDelay(2), leaderRetryDelay(3), leaderRetryDelay(10)]).toEqual([1000, 2000, 4000, 30000]);
    expect(leaderRetryDelay(3, 50)).toBe(200);
  });

  it("marks restored subtasks with a missing relay task as failed after a restart", async () => {
    const commands: Array<{ cmd: string; payload: Record<string, unknown> }> = [];
    const engine = new LeaderEngine({
      room: () => undefined,
      hosts: () => hosts,
      roomCommand: async (_roomId, cmd, payload) => { commands.push({ cmd, payload }); return {}; },
      createTask: async () => ({ taskId: "unused" }),
      taskStatus: () => undefined,
      loadRuns: () => [{
        roomId: "room_restore", parentTaskId: "rtask-000001", parentTitle: "После рестарта", leaderId: "agent:h1:zcode",
        finalized: false,
        subtasks: [{
          plan: { title: "Шаг", prompt: "Шаг", assignee: "agent:h1:zcode", hostId: "h1", agentId: "zcode", maxAttempts: 2 },
          roomTaskId: "rtask-000002", attempts: 1, status: "running", relayTaskId: "exec-gone",
        }],
      }],
    });
    await vi.waitFor(() => expect(commands.some(command => command.cmd === "rooms.tasks.finish" && command.payload.outcome === "error")).toBe(true));
    const failed = commands.find(command => command.cmd === "rooms.tasks.finish" && command.payload.taskId === "rtask-000002")!;
    expect(String(failed.payload.summary)).toContain("relay перезапущен");
    await vi.waitFor(() => expect(engine.isRunning("room_restore", "rtask-000001")).toBe(false));
  });

});
