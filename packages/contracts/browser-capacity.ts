export const BROWSER_DEPLOYMENT_LIMIT = 100;
export const DEFAULT_CAPYBROWSER_PROVIDER_LIMIT = 5;

export type WorkspaceBrowserCapacity = {
  limit: number;
  used: number;
  revision: number;
  updatedAt: string | null;
  deploymentLimit: number;
  deploymentUsed: number;
};

export type WorkspaceBrowserCapacityView = WorkspaceBrowserCapacity & {
  providerLimit: number | null;
  canEdit: boolean;
};
