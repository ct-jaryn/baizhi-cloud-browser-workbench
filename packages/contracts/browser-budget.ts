export const MAX_WORKSPACE_BROWSER_CENTIPOINTS = 1_000_000_000_000;

export type WorkspaceBrowserBudget = {
  month: string;
  limitCentipoints: number | null;
  settledCentipoints: number;
  reservedCentipoints: number;
  unpricedRuns: number;
  revision: number;
  updatedAt: string | null;
};

export type BrowserBudgetQuote = {
  estimateCentipoints: number;
  egressLineId: string;
  pricingVersion: string;
  egressPricingVersion?: string;
};
