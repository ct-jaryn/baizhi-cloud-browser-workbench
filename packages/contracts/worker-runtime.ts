export const WORKER_HEARTBEAT_INTERVAL_MS = 7_000;
export const WORKER_RUNTIME_FRESH_SECONDS = 25;

export type BrowserWorkerRuntime = {
  observedAt: string;
  lastHeartbeatAt: string | null;
  onlineWorkers: number;
  browserWorkers: number;
  acceptingBrowserWorkers: number;
  browserConnectionLimit: number;
  availableBrowserConnections: number;
  workspaceWaitingForCapacity: number;
  workspaceReleasePending: number;
};
