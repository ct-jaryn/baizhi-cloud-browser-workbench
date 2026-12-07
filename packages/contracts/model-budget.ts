export const MAX_WORKSPACE_MODEL_TOKEN_BUDGET = 1_000_000_000_000;

export type WorkspaceModelBudget = {
  month: string;
  limit: number | null;
  reportedTokens: number;
  reservedTokens: number;
  revision: number;
  updatedAt: string | null;
};
