import * as Chat from "./chat.ts";
import { api, chatAgentsOf, currentHost, esc, execAgentsOf, fmtDateTime, friendlyError, hooks, S, showToast, type GitModalTab } from "./state.ts";

/* ==========================================================================
   1. Local Dev-Port Discovery & Preview Modal
   ========================================================================== */

export function openPortsModal(hostId: string): void {
  const host = S.hosts.find(item => item.id === hostId) || currentHost();
  if (!host) return;
  S.portsModal = {
    hostId: host.id,
    hostName: host.name,
    ports: [],
    allowedPorts: [],
    loading: true,
    busyPort: null,
    error: "",
  };
  hooks.renderModal();
  void refreshPortsModal();
}

export async function refreshPortsModal(): Promise<void> {
  const m = S.portsModal;
  if (!m) return;
  m.loading = true;
  m.error = "";
  hooks.renderModal();
  try {
    const res = await api.listHostPorts(m.hostId);
    if (S.portsModal !== m) return;
    m.ports = res.ports || [];
    m.allowedPorts = res.allowedPorts || [];
    m.loading = false;
  } catch (error) {
    if (S.portsModal === m) {
      m.loading = false;
      m.error = friendlyError(error);
    }
  }
  hooks.renderModal();
}

export async function toggleHostPort(port: number, allow: boolean): Promise<void> {
  const m = S.portsModal;
  if (!m || m.busyPort !== null) return;
  m.busyPort = port;
  m.error = "";
  hooks.renderModal();
  try {
    if (allow) {
      await api.openHostPort(m.hostId, port);
      showToast(`Порт :${port} открыт для превью`);
    } else {
      await api.closeHostPort(m.hostId, port);
      showToast(`Доступ к порту :${port} закрыт`);
    }
    const res = await api.listHostPorts(m.hostId);
    if (S.portsModal === m) {
      m.ports = res.ports || [];
      m.allowedPorts = res.allowedPorts || [];
    }
  } catch (error) {
    if (S.portsModal === m) m.error = friendlyError(error);
  } finally {
    if (S.portsModal === m) {
      m.busyPort = null;
      hooks.renderModal();
    }
  }
}

export function portsModalHtml(): string {
  const m = S.portsModal;
  if (!m) return "";
  const rows = m.ports.length
    ? m.ports.map(item => `
        <div class="agent-row">
          <div class="agent-icon" style="background:rgba(79,140,255,0.16);color:#93c5fd;border:1px solid rgba(79,140,255,0.3)">:${item.port}</div>
          <div class="agent-main">
            <div class="agent-name">
              <span class="mono">localhost:${item.port}</span>
              <span class="pill">${esc(item.process)}${item.pid ? ` · PID ${item.pid}` : ""}</span>
              <span class="pill ${item.allowed ? "ok" : ""}">${item.allowed ? "Прокси разрешён" : "Закрыт"}</span>
            </div>
            <div class="agent-sub mono">${esc(item.address)} · ${esc(item.previewUrl)}</div>
          </div>
          <div class="row" style="gap:6px">
            ${item.allowed
              ? `<button class="btn tiny primary" type="button" data-action="port-open-url" data-url="${esc(item.previewUrl)}">Открыть ↗</button>
                 <button class="btn tiny danger" type="button" data-action="port-toggle" data-port="${item.port}" data-allow="0" ${m.busyPort === item.port ? "disabled" : ""}>Закрыть</button>`
              : `<button class="btn tiny ok" type="button" data-action="port-toggle" data-port="${item.port}" data-allow="1" ${m.busyPort === item.port ? "disabled" : ""}>Разрешить превью</button>`}
          </div>
        </div>`).join("")
    : '<div class="empty" style="padding:22px 14px"><b>Активных dev-серверов не найдено</b>Запустите dev-сервер (Vite, Next.js, Cargo, Python и т.д. на порту ≥ 1024) и нажмите «Обновить».</div>';

  return `
    <div class="modal-backdrop">
      <div class="modal wide" data-modal="true">
        <div class="modal-head">
          <div>
            <h2>Локальные порты · ${esc(m.hostName)}</h2>
            <p>Автообнаружение запущенных сервисов (≥ 1024) и управление безопасным loopback-туннелем.</p>
          </div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        ${m.error ? `<div class="error-box">${esc(m.error)}</div>` : ""}
        ${m.loading ? '<div class="muted small" style="padding:12px 0">Сканируем открытые порты…</div>' : `<div class="stack">${rows}</div>`}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="ports-refresh" ${m.loading ? "disabled" : ""}>↻ Обновить</button>
          <button class="btn small primary" type="button" data-action="close-modal">Готово</button>
        </div>
      </div>
    </div>`;
}

/* ==========================================================================
   2. Git · Worktrees · Hidden Checkpoints · PR & Watch Modal
   ========================================================================== */

export function openGitModal(tab: GitModalTab = "checkpoints"): void {
  const host = currentHost();
  const room = S.room;
  if (!host || !room?.cwd) {
    showToast("Откройте диалог с рабочей папкой проекта", true);
    return;
  }
  const execAgents = execAgentsOf(host);
  const defaultWatchAgent = execAgents.find(a => a.id === S.chatAgentId)?.id
    || execAgents[0]?.id
    || S.chatAgentId;

  S.gitModal = {
    hostId: host.id,
    hostName: host.name,
    cwd: room.cwd,
    sessionId: room.sessionId || "default",
    agentId: S.chatAgentId,
    tab,
    loading: true,
    busy: false,
    error: "",
    notice: "",
    checkpointLabel: "",
    checkpoints: [],
    diff: null,
    worktrees: [],
    worktreeName: "",
    worktreeBase: "",
    commitMessage: "",
    prTitle: room.title || "",
    prBody: "",
    prBase: "",
    prDraft: false,
    prStatus: null,
    prWatches: [],
    watchAgentId: defaultWatchAgent,
  };
  hooks.renderModal();
  void refreshGitModal();
}

export function setGitModalTab(tab: GitModalTab): void {
  if (!S.gitModal) return;
  S.gitModal.tab = tab;
  S.gitModal.error = "";
  S.gitModal.notice = "";
  hooks.renderModal();
  void refreshGitModal();
}

export async function refreshGitModal(): Promise<void> {
  const m = S.gitModal;
  if (!m) return;
  m.loading = true;
  m.error = "";
  hooks.renderModal();
  try {
    if (m.tab === "checkpoints") {
      const res = await api.listCheckpoints(m.hostId, m.cwd, m.sessionId);
      if (S.gitModal === m) m.checkpoints = res.checkpoints || [];
    } else if (m.tab === "worktrees") {
      const res = await api.listWorktrees(m.hostId, m.cwd);
      if (S.gitModal === m) m.worktrees = res.worktrees || [];
    } else {
      const [watchesRes, statusRes] = await Promise.all([
        api.listPrWatches(m.hostId).catch(() => ({ watches: [] })),
        api.getPrStatus(m.hostId, { cwd: m.cwd }).catch(() => null),
      ]);
      if (S.gitModal === m) {
        m.prWatches = watchesRes.watches || [];
        m.prStatus = statusRes;
      }
    }
  } catch (error) {
    if (S.gitModal === m) m.error = friendlyError(error);
  } finally {
    if (S.gitModal === m) {
      m.loading = false;
      hooks.renderModal();
    }
  }
}

export async function createCheckpointNow(): Promise<void> {
  const m = S.gitModal;
  if (!m || m.busy) return;
  m.busy = true;
  m.error = "";
  m.notice = "";
  hooks.renderModal();
  try {
    const cp = await api.createCheckpoint(m.hostId, {
      cwd: m.cwd,
      sessionId: m.sessionId,
      ...(m.checkpointLabel.trim() ? { label: m.checkpointLabel.trim() } : {}),
    });
    if (S.gitModal === m) {
      m.checkpointLabel = "";
      m.notice = `Снимок #${cp.seq} сохранён (${cp.oid.slice(0, 8)}) без изменения индекса Git`;
    }
    await refreshGitModal();
  } catch (error) {
    if (S.gitModal === m) m.error = friendlyError(error);
  } finally {
    if (S.gitModal === m) {
      m.busy = false;
      hooks.renderModal();
    }
  }
}

export async function viewCheckpointDiff(fromOid: string): Promise<void> {
  const m = S.gitModal;
  if (!m || m.busy) return;
  m.busy = true;
  m.error = "";
  hooks.renderModal();
  try {
    const diff = await api.diffCheckpoint(m.hostId, { cwd: m.cwd, fromOid });
    if (S.gitModal === m) m.diff = diff;
  } catch (error) {
    if (S.gitModal === m) m.error = friendlyError(error);
  } finally {
    if (S.gitModal === m) {
      m.busy = false;
      hooks.renderModal();
    }
  }
}

export async function rollbackToCheckpoint(targetOid: string): Promise<void> {
  const m = S.gitModal;
  if (!m || m.busy) return;
  if (!window.confirm(`Откатить рабочую папку к снимку ${targetOid.slice(0, 8)}? Текущее состояние будет сохранено в резервный pre-rollback ref.`)) return;
  m.busy = true;
  m.error = "";
  hooks.renderModal();
  try {
    await api.rollbackCheckpoint(m.hostId, { cwd: m.cwd, sessionId: m.sessionId, targetOid });
    if (S.gitModal === m) {
      m.diff = null;
      m.notice = `Рабочая папка откачена к ${targetOid.slice(0, 8)} (создан резервный снимок pre-rollback)`;
    }
    showToast("Откат к чекпоинту выполнен");
    await refreshGitModal();
  } catch (error) {
    if (S.gitModal === m) m.error = friendlyError(error);
  } finally {
    if (S.gitModal === m) {
      m.busy = false;
      hooks.renderModal();
    }
  }
}

export async function createWorktreeNow(): Promise<void> {
  const m = S.gitModal;
  if (!m || m.busy) return;
  const name = m.worktreeName.trim();
  if (!name) {
    m.error = "Укажите имя ветки / worktree";
    hooks.renderModal();
    return;
  }
  m.busy = true;
  m.error = "";
  hooks.renderModal();
  try {
    const res = await api.createWorktree(m.hostId, {
      cwd: m.cwd,
      name,
      ...(m.worktreeBase.trim() ? { baseBranch: m.worktreeBase.trim() } : {}),
    });
    const wtPath = typeof res.worktreePath === "string" ? res.worktreePath : "";
    if (S.gitModal === m) {
      m.worktreeName = "";
      m.notice = `Создан изолированный worktree${wtPath ? `: ${wtPath}` : ""}`;
    }
    await refreshGitModal();
  } catch (error) {
    if (S.gitModal === m) m.error = friendlyError(error);
  } finally {
    if (S.gitModal === m) {
      m.busy = false;
      hooks.renderModal();
    }
  }
}

export async function openChatInWorktree(path: string): Promise<void> {
  const m = S.gitModal;
  if (!m || !path) return;
  S.gitModal = null;
  hooks.renderModal();
  S.newChatModal = {
    hostId: m.hostId,
    agentId: m.agentId,
    cwd: path,
    options: [path],
    busy: false,
    error: "",
  };
  await Chat.submitNewChat();
}

export async function commitNow(): Promise<void> {
  const m = S.gitModal;
  if (!m || m.busy) return;
  if (!m.commitMessage.trim()) {
    m.error = "Введите сообщение коммита";
    hooks.renderModal();
    return;
  }
  m.busy = true;
  m.error = "";
  hooks.renderModal();
  try {
    const res = await api.gitCommit(m.hostId, { cwd: m.cwd, message: m.commitMessage.trim(), addAll: true });
    if (S.gitModal === m) {
      m.commitMessage = "";
      m.notice = `Коммит создан${typeof res.commit === "string" ? ` (${res.commit.slice(0, 8)})` : ""}`;
    }
    showToast("Git commit выполнен");
  } catch (error) {
    if (S.gitModal === m) m.error = friendlyError(error);
  } finally {
    if (S.gitModal === m) {
      m.busy = false;
      hooks.renderModal();
    }
  }
}

export async function pushNow(): Promise<void> {
  const m = S.gitModal;
  if (!m || m.busy) return;
  m.busy = true;
  m.error = "";
  hooks.renderModal();
  try {
    await api.gitPush(m.hostId, { cwd: m.cwd, setUpstream: true });
    if (S.gitModal === m) m.notice = "Ветка отправлена в remote (git push)";
    showToast("Git push выполнен");
  } catch (error) {
    if (S.gitModal === m) m.error = friendlyError(error);
  } finally {
    if (S.gitModal === m) {
      m.busy = false;
      hooks.renderModal();
    }
  }
}

export async function createPrNow(): Promise<void> {
  const m = S.gitModal;
  if (!m || m.busy) return;
  if (!m.prTitle.trim()) {
    m.error = "Укажите заголовок Pull Request";
    hooks.renderModal();
    return;
  }
  m.busy = true;
  m.error = "";
  hooks.renderModal();
  try {
    const res = await api.createPullRequest(m.hostId, {
      cwd: m.cwd,
      title: m.prTitle.trim(),
      ...(m.prBody.trim() ? { body: m.prBody.trim() } : {}),
      ...(m.prBase.trim() ? { base: m.prBase.trim() } : {}),
      draft: m.prDraft,
    });
    const url = typeof res.url === "string" ? res.url : "";
    if (S.gitModal === m) m.notice = `Pull Request создан${url ? `: ${url}` : ""}`;
    showToast("Pull Request создан");
    await refreshGitModal();
  } catch (error) {
    if (S.gitModal === m) m.error = friendlyError(error);
  } finally {
    if (S.gitModal === m) {
      m.busy = false;
      hooks.renderModal();
    }
  }
}

export async function startPrWatchNow(): Promise<void> {
  const m = S.gitModal;
  if (!m || m.busy) return;
  if (!m.watchAgentId) {
    m.error = "Выберите агента для авто-надзора за PR";
    hooks.renderModal();
    return;
  }
  m.busy = true;
  m.error = "";
  hooks.renderModal();
  try {
    await api.startPrWatch(m.hostId, {
      cwd: m.cwd,
      agentId: m.watchAgentId,
      intervalSecs: 45,
    });
    if (S.gitModal === m) m.notice = "Запущен фоновый надзор за PR (автопроверка CI, конфликтов и ревью)";
    showToast("Надзор за PR включён");
    await refreshGitModal();
  } catch (error) {
    if (S.gitModal === m) m.error = friendlyError(error);
  } finally {
    if (S.gitModal === m) {
      m.busy = false;
      hooks.renderModal();
    }
  }
}

export async function stopPrWatchNow(watchId: string): Promise<void> {
  const m = S.gitModal;
  if (!m || m.busy) return;
  m.busy = true;
  hooks.renderModal();
  try {
    await api.stopPrWatch(m.hostId, watchId);
    await refreshGitModal();
  } catch (error) {
    if (S.gitModal === m) m.error = friendlyError(error);
  } finally {
    if (S.gitModal === m) {
      m.busy = false;
      hooks.renderModal();
    }
  }
}

export function gitModalHtml(): string {
  const m = S.gitModal;
  if (!m) return "";
  const host = S.hosts.find(h => h.id === m.hostId);
  const execAgents = execAgentsOf(host);

  let body = "";
  if (m.tab === "checkpoints") {
    const list = m.checkpoints.length
      ? m.checkpoints.map(cp => `
          <div class="agent-row">
            <div class="agent-icon" style="background:rgba(79,140,255,0.16);color:#93c5fd">#${cp.seq}</div>
            <div class="agent-main">
              <div class="agent-name">${esc(cp.label || "Снимок")} <span class="pill mono">${esc(cp.oid.slice(0, 8))}</span></div>
              <div class="agent-sub mono">${esc(cp.refName)}</div>
            </div>
            <div class="row" style="gap:5px">
              <button class="btn tiny" type="button" data-action="git-cp-diff" data-oid="${esc(cp.oid)}" ${m.busy ? "disabled" : ""}>Turn Diff</button>
              <button class="btn tiny danger" type="button" data-action="git-cp-rollback" data-oid="${esc(cp.oid)}" ${m.busy ? "disabled" : ""}>Откатить</button>
            </div>
          </div>`).join("")
      : '<div class="muted small" style="padding:10px 2px">Снимков пока нет. Скрытые чекпоинты сохраняют всё дерево файлов в <code>refs/agentdeck/checkpoints/*</code>, не трогая ваш <code>git status</code> и индекс.</div>';

    const diffHtml = m.diff
      ? `<div class="card" style="margin-top:12px;padding:12px">
          <div class="row between" style="margin-bottom:6px">
            <b class="small">Turn Diff от ${esc(m.diff.fromOid.slice(0, 8))} к текущему дереву</b>
            ${m.diff.truncated ? '<span class="pill warn">Сокращено (96 КБ)</span>' : ""}
          </div>
          ${m.diff.stat ? `<pre class="code-block" style="margin-bottom:8px;max-height:110px">${esc(m.diff.stat)}</pre>` : ""}
          <pre class="task-log" style="min-height:140px;max-height:260px">${esc(m.diff.diff || "Изменений относительно этого снимка нет.")}</pre>
        </div>`
      : "";

    body = `
      <div class="row" style="margin-bottom:12px">
        <input id="git-cp-label" class="grow" type="text" value="${esc(m.checkpointLabel)}" placeholder="Метка снимка (необязательно, например: перед миграцией)" spellcheck="false">
        <button class="btn small primary" type="button" data-action="git-cp-create" ${m.busy ? "disabled" : ""}>+ Сделать чекпоинт</button>
      </div>
      ${m.loading ? '<div class="muted small">Загружаем чекпоинты…</div>' : `<div class="stack">${list}</div>`}
      ${diffHtml}`;
  } else if (m.tab === "worktrees") {
    const wtRows = m.worktrees.length
      ? m.worktrees.map(wt => `
          <div class="agent-row">
            <div class="agent-main">
              <div class="agent-name">${esc(wt.branch || "detached")} ${wt.head ? `<span class="pill mono">${esc(wt.head.slice(0, 8))}</span>` : ""}</div>
              <div class="agent-sub mono">${esc(wt.path)}</div>
            </div>
            ${wt.path !== m.cwd ? `<button class="btn tiny primary" type="button" data-action="git-wt-chat" data-path="${esc(wt.path)}">Открыть чат здесь</button>` : '<span class="pill ok">Текущая папка</span>'}
          </div>`).join("")
      : '<div class="muted small">Список worktree пуст или папка не является Git-репозиторием.</div>';

    body = `
      <div class="card" style="padding:12px 14px;margin-bottom:12px">
        <div class="small" style="margin-bottom:8px"><b>Новый изолированный Git Worktree</b></div>
        <div class="row">
          <input id="git-wt-name" class="grow" type="text" value="${esc(m.worktreeName)}" placeholder="Имя новой ветки (например: feat-ui-polish)" spellcheck="false">
          <input id="git-wt-base" style="max-width:160px" type="text" value="${esc(m.worktreeBase)}" placeholder="База (HEAD)" spellcheck="false">
          <button class="btn small primary" type="button" data-action="git-wt-create" ${m.busy ? "disabled" : ""}>+ Создать</button>
        </div>
      </div>
      ${m.loading ? '<div class="muted small">Загружаем worktrees…</div>' : `<div class="stack">${wtRows}</div>`}`;
  } else {
    const prCard = m.prStatus && m.prStatus.number
      ? `<div class="card" style="padding:11px 13px;margin-bottom:12px">
          <div class="row between">
            <div class="row" style="gap:6px">
              <b>PR #${m.prStatus.number}: ${esc(m.prStatus.title)}</b>
              <span class="pill ${m.prStatus.state === "MERGED" ? "ok" : "blue"}">${esc(m.prStatus.state)}</span>
              ${m.prStatus.failingChecks.length ? `<span class="pill err">Ошибок CI: ${m.prStatus.failingChecks.length}</span>` : `<span class="pill ok">Checks ✓ ${m.prStatus.passingChecks}</span>`}
            </div>
            ${m.prStatus.url ? `<button class="btn tiny" type="button" data-action="port-open-url" data-url="${esc(m.prStatus.url)}">GitHub ↗</button>` : ""}
          </div>
          ${m.prStatus.wakeReason ? `<div class="muted small" style="margin-top:4px;color:#fcd34d">Причина пробуждения: ${esc(m.prStatus.wakeReason)}</div>` : ""}
        </div>`
      : "";

    const watchRows = m.prWatches.length
      ? m.prWatches.map(w => `
          <div class="agent-row">
            <div class="agent-main">
              <div class="agent-name">Надзор ${esc(w.id)} <span class="pill ${w.active ? "ok" : ""}">${w.active ? "Активен" : "Остановлен"}</span> <span class="pill">Пробуждений: ${w.wakesCount}</span></div>
              <div class="agent-sub mono">${esc(w.cwd)} · агент ${esc(w.agentId)}${w.lastError ? ` · ${esc(w.lastError)}` : ""}</div>
            </div>
            ${w.active ? `<button class="btn tiny danger" type="button" data-action="git-pr-watch-stop" data-id="${esc(w.id)}" ${m.busy ? "disabled" : ""}>Стоп</button>` : ""}
          </div>`).join("")
      : '<div class="muted small">Активных фоновых наблюдателей за PR нет.</div>';

    const agentOpts = execAgents.map(a => `<option value="${esc(a.id)}" ${a.id === m.watchAgentId ? "selected" : ""}>${esc(a.name)}</option>`).join("");

    body = `
      ${prCard}
      <div class="card" style="padding:12px 14px;margin-bottom:12px">
        <div class="small" style="margin-bottom:8px"><b>1. Быстрый Commit & Push</b></div>
        <div class="row">
          <input id="git-commit-msg" class="grow" type="text" value="${esc(m.commitMessage)}" placeholder="Сообщение коммита (git add -A && git commit)" spellcheck="false">
          <button class="btn small" type="button" data-action="git-commit-run" ${m.busy ? "disabled" : ""}>Commit</button>
          <button class="btn small primary" type="button" data-action="git-push-run" ${m.busy ? "disabled" : ""}>Push ↑</button>
        </div>
      </div>
      <div class="card" style="padding:12px 14px;margin-bottom:12px">
        <div class="small" style="margin-bottom:8px"><b>2. Создать Pull Request (GitHub CLI)</b></div>
        <div class="row" style="margin-bottom:8px">
          <input id="git-pr-title" class="grow" type="text" value="${esc(m.prTitle)}" placeholder="Заголовок PR" spellcheck="false">
          <input id="git-pr-base" style="max-width:130px" type="text" value="${esc(m.prBase)}" placeholder="База (main)" spellcheck="false">
        </div>
        <textarea id="git-pr-body" rows="2" placeholder="Описание PR (необязательно)" style="min-height:52px;margin-bottom:8px">${esc(m.prBody)}</textarea>
        <div class="row between">
          <label class="row small muted" style="cursor:pointer;gap:6px"><input id="git-pr-draft" type="checkbox" data-change="git-pr-draft" ${m.prDraft ? "checked" : ""}>Черновик (Draft PR)</label>
          <button class="btn small primary" type="button" data-action="git-pr-create" ${m.busy ? "disabled" : ""}>Создать PR</button>
        </div>
      </div>
      <div class="card" style="padding:12px 14px">
        <div class="row between" style="margin-bottom:8px">
          <div>
            <b class="small">3. Babysit PR (Авто-ремонт CI и конфликтов)</b>
            <div class="muted small">Хост следит за проверками PR и автоматически будит агента при падении CI или запросе правок.</div>
          </div>
        </div>
        <div class="row" style="margin-bottom:8px">
          <select data-change="git-watch-agent" class="grow" ${execAgents.length ? "" : "disabled"}>${agentOpts || '<option value="">Нет CLI-агентов</option>'}</select>
          <button class="btn small ok" type="button" data-action="git-pr-watch-start" ${m.busy || !execAgents.length ? "disabled" : ""}>👁 Следить за PR</button>
        </div>
        <div class="stack">${watchRows}</div>
      </div>`;
  }

  return `
    <div class="modal-backdrop">
      <div class="modal wide" data-modal="true">
        <div class="modal-head">
          <div>
            <h2>Git · Worktrees · Чекпоинты · PR</h2>
            <p class="mono">${esc(m.hostName)} · ${esc(m.cwd)}</p>
          </div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        <div class="tabs" style="margin-bottom:12px">
          <button type="button" class="${m.tab === "checkpoints" ? "active" : ""}" data-action="git-tab" data-tab="checkpoints">Чекпоинты (${m.checkpoints.length})</button>
          <button type="button" class="${m.tab === "worktrees" ? "active" : ""}" data-action="git-tab" data-tab="worktrees">Worktrees</button>
          <button type="button" class="${m.tab === "pr" ? "active" : ""}" data-action="git-tab" data-tab="pr">Commit · PR · Watch</button>
        </div>
        ${m.notice ? `<div class="ok-box">${esc(m.notice)}</div>` : ""}
        ${m.error ? `<div class="error-box">${esc(m.error)}</div>` : ""}
        ${body}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="git-refresh" ${m.loading || m.busy ? "disabled" : ""}>↻ Обновить</button>
          <button class="btn small primary" type="button" data-action="close-modal">Закрыть</button>
        </div>
      </div>
    </div>`;
}

/* ==========================================================================
   3. Portable Handoff Modal (Cross-Harness Context Transfer)
   ========================================================================== */

export function openHandoffModal(): void {
  const host = currentHost();
  if (!host || !S.chatAgentId) return;
  const candidates = [...chatAgentsOf(host), ...execAgentsOf(host)];
  const uniqueIds = Array.from(new Set(candidates.map(a => a.id)));
  const target = uniqueIds.find(id => id !== S.chatAgentId) || uniqueIds[0] || S.chatAgentId;

  S.handoffModal = {
    hostId: host.id,
    hostName: host.name,
    cwd: S.room?.cwd || "",
    fromAgent: S.chatAgentId,
    toAgent: target,
    tokenCap: 16000,
    note: "",
    busy: false,
    error: "",
    packet: null,
  };
  hooks.renderModal();
}

function buildRawMessagesForHandoff(): Array<Record<string, unknown>> {
  return S.items
    .filter(item => item.role === "user" || item.role === "assistant" || item.role === "tool")
    .map(item => ({
      role: item.role,
      text: item.text || item.detail || "",
      ...(item.role === "tool" ? { tools: [{ name: item.title || "tool", status: item.status || "done", title: item.detail || "" }] } : {}),
    }));
}

export async function generateHandoff(runBg = false): Promise<void> {
  const m = S.handoffModal;
  if (!m || m.busy) return;
  m.busy = true;
  m.error = "";
  hooks.renderModal();
  try {
    const pkt = await api.handoffChat(m.hostId, {
      fromAgent: m.fromAgent,
      toAgent: m.toAgent,
      messages: buildRawMessagesForHandoff(),
      tokenCap: m.tokenCap,
      ...(m.note.trim() ? { note: m.note.trim() } : {}),
      ...(m.cwd ? { cwd: m.cwd } : {}),
      run: runBg,
    });
    if (S.handoffModal === m) {
      m.packet = pkt;
      if (runBg) showToast(`Контекст передан и запущен на ${m.toAgent}`);
    }
  } catch (error) {
    if (S.handoffModal === m) m.error = friendlyError(error);
  } finally {
    if (S.handoffModal === m) {
      m.busy = false;
      hooks.renderModal();
    }
  }
}

export function switchChatWithHandoff(): void {
  const m = S.handoffModal;
  if (!m?.packet) return;
  const prompt = m.packet.handoffPrompt;
  const hostId = m.hostId;
  const toAgent = m.toAgent;
  S.handoffModal = null;
  hooks.renderModal();
  Chat.openChatView(hostId, toAgent);
  S.promptText = prompt;
  hooks.render();
  showToast("Пакет контекста подставлен в поле ввода выбранного агента");
}

export function handoffModalHtml(): string {
  const m = S.handoffModal;
  if (!m) return "";
  const host = S.hosts.find(h => h.id === m.hostId);
  const allAgents = host?.agents || [];
  const opts = allAgents.map(a => `<option value="${esc(a.id)}" ${a.id === m.toAgent ? "selected" : ""}>${esc(a.name)} (${esc(a.kind)})</option>`).join("");

  return `
    <div class="modal-backdrop">
      <div class="modal wide" data-modal="true">
        <div class="modal-head">
          <div>
            <h2>Portable Handoff · Передача контекста</h2>
            <p>Сжимает диалог без лишних thinking-трейсов под бюджет токенов для перехода между харнесами (Claude ⇄ Codex ⇄ DeepSeek ⇄ Antigravity).</p>
          </div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        <div class="row" style="margin-bottom:12px">
          <label class="field grow" style="margin:0">
            <span>Целевой агент на «${esc(m.hostName)}»</span>
            <select data-change="handoff-to-agent">${opts}</select>
          </label>
          <label class="field" style="margin:0;width:160px">
            <span>Лимит токенов</span>
            <input id="handoff-cap" type="number" min="1024" max="64000" step="1000" value="${m.tokenCap}">
          </label>
        </div>
        <label class="field">
          <span>Инструкция для нового агента (необязательно)</span>
          <input id="handoff-note" type="text" value="${esc(m.note)}" placeholder="Например: Продолжи реализацию и прогони тесты" spellcheck="false">
        </label>
        ${m.error ? `<div class="error-box">${esc(m.error)}</div>` : ""}
        ${m.packet ? `
          <div class="card" style="padding:12px;margin-bottom:10px">
            <div class="row between" style="margin-bottom:6px">
              <span class="small"><b>Готовый пакет:</b> ~${m.packet.estimatedTokens} / ${m.packet.tokenCap} ток. · включено реплик: ${m.packet.includedTurns}${m.packet.omittedTurns ? ` (свёрнуто старых: ${m.packet.omittedTurns})` : ""}</span>
              <button class="btn tiny" type="button" data-action="copy-text" data-copy-id="handoff-preview">Копировать</button>
            </div>
            <pre class="code-block" id="handoff-preview" style="max-height:190px">${esc(m.packet.handoffPrompt)}</pre>
          </div>` : ""}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="handoff-build" ${m.busy ? "disabled" : ""}>${m.busy ? "Собираем…" : "Собрать пакет"}</button>
          ${m.packet ? `<button class="btn small" type="button" data-action="handoff-run-bg" ${m.busy ? "disabled" : ""}>Запустить задачей</button>` : ""}
          ${m.packet ? `<button class="btn small primary" type="button" data-action="handoff-open-chat">Открыть в чате агента →</button>` : ""}
        </div>
      </div>
    </div>`;
}

/* ==========================================================================
   4. 24-Hour Capability-Gated Guest Links & Owner Pre-Moderation Modal
   ========================================================================== */

export function openGuestModal(opts: { roomId?: string; threadId?: string; label?: string } = {}): void {
  S.guestModal = {
    roomId: opts.roomId,
    threadId: opts.threadId,
    label: opts.label || "",
    ttlHours: 24,
    createdUrl: "",
    links: [],
    selectedLinkId: "",
    requests: [],
    loading: true,
    busy: false,
    error: "",
  };
  hooks.renderModal();
  void refreshGuestLinks();
}

export async function refreshGuestLinks(): Promise<void> {
  const m = S.guestModal;
  if (!m) return;
  m.loading = true;
  m.error = "";
  hooks.renderModal();
  try {
    const res = await api.listGuestLinks();
    if (S.guestModal !== m) return;
    m.links = res.links || [];
    if (!m.selectedLinkId) {
      const withPending = m.links.find(l => (l.pendingCount ?? 0) > 0 && l.active !== false);
      if (withPending) m.selectedLinkId = withPending.id;
    }
    if (m.selectedLinkId) {
      const reqs = await api.listGuestRequests(m.selectedLinkId).catch(() => ({ requests: [] }));
      if (S.guestModal === m) m.requests = reqs.requests || [];
    }
    m.loading = false;
  } catch (error) {
    if (S.guestModal === m) {
      m.loading = false;
      m.error = friendlyError(error);
    }
  }
  hooks.renderModal();
}

export async function createGuestLinkNow(): Promise<void> {
  const m = S.guestModal;
  if (!m || m.busy) return;
  if (!m.roomId && !m.threadId) {
    m.error = "Откройте чат или комнату, чтобы создать для неё гостевую ссылку";
    hooks.renderModal();
    return;
  }
  m.busy = true;
  m.error = "";
  hooks.renderModal();
  try {
    const created = await api.createGuestLink({
      ...(m.roomId ? { roomId: m.roomId } : {}),
      ...(m.threadId ? { threadId: m.threadId } : {}),
      ...(m.label.trim() ? { label: m.label.trim() } : {}),
      ttlHours: Math.max(1, Math.min(24, m.ttlHours || 24)),
    });
    if (S.guestModal === m) {
      m.createdUrl = created.url || "";
      m.selectedLinkId = created.id;
    }
    showToast("Гостевая ссылка на 24ч создана");
    await refreshGuestLinks();
  } catch (error) {
    if (S.guestModal === m) m.error = friendlyError(error);
  } finally {
    if (S.guestModal === m) {
      m.busy = false;
      hooks.renderModal();
    }
  }
}

export async function selectGuestLinkForModeration(linkId: string): Promise<void> {
  const m = S.guestModal;
  if (!m) return;
  m.selectedLinkId = linkId;
  m.busy = true;
  hooks.renderModal();
  try {
    const res = await api.listGuestRequests(linkId);
    if (S.guestModal === m) m.requests = res.requests || [];
  } catch (error) {
    if (S.guestModal === m) m.error = friendlyError(error);
  } finally {
    if (S.guestModal === m) {
      m.busy = false;
      hooks.renderModal();
    }
  }
}

export async function moderateGuestRequest(linkId: string, reqId: string, approve: boolean): Promise<void> {
  const m = S.guestModal;
  if (!m || m.busy) return;
  m.busy = true;
  hooks.renderModal();
  try {
    if (approve) {
      await api.approveGuestRequest(linkId, reqId);
      showToast("Сообщение гостя одобрено");
    } else {
      await api.dismissGuestRequest(linkId, reqId);
      showToast("Сообщение отклонено");
    }
    await refreshGuestLinks();
  } catch (error) {
    if (S.guestModal === m) m.error = friendlyError(error);
  } finally {
    if (S.guestModal === m) {
      m.busy = false;
      hooks.renderModal();
    }
  }
}

export async function revokeGuestLinkNow(linkId: string): Promise<void> {
  const m = S.guestModal;
  if (!m || m.busy) return;
  m.busy = true;
  hooks.renderModal();
  try {
    await api.revokeGuestLink(linkId);
    if (S.guestModal === m && m.selectedLinkId === linkId) {
      m.selectedLinkId = "";
      m.requests = [];
      m.createdUrl = "";
    }
    showToast("Гостевой доступ мгновенно отозван");
    await refreshGuestLinks();
  } catch (error) {
    if (S.guestModal === m) m.error = friendlyError(error);
  } finally {
    if (S.guestModal === m) {
      m.busy = false;
      hooks.renderModal();
    }
  }
}

export function guestModalHtml(): string {
  const m = S.guestModal;
  if (!m) return "";
  const canCreate = Boolean(m.roomId || m.threadId);

  const createBox = canCreate ? `
    <div class="card" style="padding:12px 14px;margin-bottom:12px">
      <div class="small" style="margin-bottom:8px"><b>Создать новую ссылку (автоматически отзывает старую для этого объекта)</b></div>
      <div class="row">
        <input id="guest-label" class="grow" type="text" value="${esc(m.label)}" placeholder="Название ссылки для гостя" spellcheck="false">
        <input id="guest-ttl" style="width:92px" type="number" min="1" max="24" value="${m.ttlHours}" title="Срок действия (часов, макс. 24)">
        <button class="btn small primary" type="button" data-action="guest-create" ${m.busy ? "disabled" : ""}>Создать ссылку (24ч)</button>
      </div>
      ${m.createdUrl ? `
        <div class="row" style="margin-top:10px">
          <div class="info-box mono grow" id="guest-created-url" style="word-break:break-all">${esc(m.createdUrl)}</div>
          <button class="btn small ok" type="button" data-action="copy-text" data-copy-id="guest-created-url">Копировать</button>
          <button class="btn small" type="button" data-action="port-open-url" data-url="${esc(m.createdUrl)}">Открыть ↗</button>
        </div>` : ""}
    </div>` : "";

  const linksHtml = m.links.length
    ? m.links.map(link => {
        const expIso = new Date(link.expiresAtMs).toISOString();
        const isActive = link.active !== false && !link.revoked;
        const pending = link.pendingCount ?? 0;
        return `
          <div class="agent-row">
            <div class="agent-main">
              <div class="agent-name">
                ${esc(link.label)}
                <span class="pill ${isActive ? "ok" : ""}">${isActive ? "Активна" : "Отозвана / истекла"}</span>
                ${pending ? `<span class="pill warn">На модерации: ${pending}</span>` : ""}
              </div>
              <div class="agent-sub">До ${esc(fmtDateTime(expIso))} · ${link.roomId ? `комната ${esc(link.roomId)}` : `поток ${esc(link.threadId || "")}`}</div>
            </div>
            <div class="row" style="gap:5px">
              ${isActive ? `<button class="btn tiny ${m.selectedLinkId === link.id ? "primary" : ""}" type="button" data-action="guest-select" data-id="${esc(link.id)}">Модерация (${pending})</button>` : ""}
              ${isActive ? `<button class="btn tiny danger" type="button" data-action="guest-revoke" data-id="${esc(link.id)}" ${m.busy ? "disabled" : ""}>Остановить доступ</button>` : ""}
            </div>
          </div>`;
      }).join("")
    : '<div class="muted small">Гостевых ссылок пока нет.</div>';

  const moderationHtml = m.selectedLinkId
    ? `<div class="card" style="padding:12px 14px;margin-top:12px">
        <div class="row between" style="margin-bottom:8px">
          <b class="small">Входящие сообщения от гостей (премодерация 202 Accepted)</b>
          <button class="btn tiny" type="button" data-action="guest-select" data-id="${esc(m.selectedLinkId)}">↻</button>
        </div>
        ${m.requests.length
          ? `<div class="stack">${m.requests.map(req => `
              <div class="agent-row" style="align-items:flex-start">
                <div class="agent-main">
                  <div class="agent-name">${esc(req.authorName)} <span class="muted small">${esc(fmtDateTime(new Date(req.createdAtMs).toISOString()))}</span></div>
                  <div style="white-space:pre-wrap;font-size:12.5px;margin-top:4px">${esc(req.text)}</div>
                </div>
                <div class="row" style="gap:5px">
                  <button class="btn tiny ok" type="button" data-action="guest-approve" data-link="${esc(m.selectedLinkId)}" data-req="${esc(req.id)}" ${m.busy ? "disabled" : ""}>✓ В чат</button>
                  <button class="btn tiny danger" type="button" data-action="guest-dismiss" data-link="${esc(m.selectedLinkId)}" data-req="${esc(req.id)}" ${m.busy ? "disabled" : ""}>✕</button>
                </div>
              </div>`).join("")}</div>`
          : '<div class="muted small">Очередь модерации пуста — новых сообщений от гостей нет.</div>'}
      </div>`
    : "";

  return `
    <div class="modal-backdrop">
      <div class="modal wide" data-modal="true">
        <div class="modal-head">
          <div>
            <h2>Гостевые ссылки (24 часа · премодерация)</h2>
            <p>Гости видят только разрешённый поток без доступа к терминалу и файлам; их сообщения попадают агенту только после вашего одобрения.</p>
          </div>
          <button class="icon-btn" type="button" data-action="close-modal" title="Закрыть">×</button>
        </div>
        ${m.error ? `<div class="error-box">${esc(m.error)}</div>` : ""}
        ${createBox}
        <div class="small" style="margin-bottom:6px"><b>Ваши ссылки</b></div>
        ${m.loading ? '<div class="muted small">Загружаем ссылки…</div>' : `<div class="stack">${linksHtml}</div>`}
        ${moderationHtml}
        <div class="modal-actions">
          <button class="btn small" type="button" data-action="guest-refresh" ${m.loading || m.busy ? "disabled" : ""}>↻ Обновить</button>
          <button class="btn small primary" type="button" data-action="close-modal">Готово</button>
        </div>
      </div>
    </div>`;
}
