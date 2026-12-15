export type TunnelState = "online" | "connecting" | "offline" | "stopped" | "starting";

export interface AgentCapabilitiesView {
  acp?: boolean;
  webUi?: boolean;
  remoteControl?: boolean;
  chat?: boolean;
  exec?: boolean;
}

export interface AgentView {
  id: string;
  name: string;
  kind: string;
  status: string;
  version?: string;
  lastError?: string | null;
  capabilities?: AgentCapabilitiesView;
}

export interface HostConfigView {
  relayUrl: string;
  hostId: string;
  hostName: string;
  version: string;
  pairedAt: string;
  allowedWorkspaces: string[];
}

export interface DaemonView {
  running: boolean;
  owned: boolean;
  pid: number | null;
  tunnel: TunnelState;
  lastExitCode: number | null;
  lastExitAt: string | null;
  restartAt: string | null;
  error: string | null;
}

export interface DesktopPrefs {
  autoStart: boolean;
  minimizeToTray: boolean;
}

export interface PairLink {
  relay: string;
  code: string;
  name?: string;
}

export interface DesktopState {
  paired: boolean;
  appVersion: string;
  hostVersion: string;
  platform: string;
  machineName: string;
  home: string;
  config: HostConfigView | null;
  daemon: DaemonView;
  agents: AgentView[];
  logs: string[];
  prefs: DesktopPrefs;
  deepLink: PairLink | null;
  busy: string | null;
  lastError: string | null;
}

export interface ActionResult {
  ok: boolean;
  error?: string;
}

export interface PairInput {
  relay: string;
  code: string;
  name: string;
}

export interface SettingsInput {
  autoStart?: boolean;
  minimizeToTray?: boolean;
}

export interface AgentDeckBridge {
  getState(): Promise<DesktopState>;
  onState(callback: (state: DesktopState) => void): () => void;
  onNavigate(callback: (view: string) => void): () => void;
  pair(input: PairInput): Promise<ActionResult>;
  unpair(): Promise<ActionResult>;
  rescan(): Promise<ActionResult>;
  updateHostName(name: string): Promise<ActionResult>;
  addWorkspace(): Promise<ActionResult>;
  removeWorkspace(path: string): Promise<ActionResult>;
  updateSettings(settings: SettingsInput): Promise<ActionResult>;
  clearDeepLink(): Promise<ActionResult>;
  openLogsFolder(): Promise<ActionResult>;
  copyText(text: string): Promise<ActionResult>;
  openExternal(url: string): Promise<ActionResult>;
  quit(): Promise<void>;
}
