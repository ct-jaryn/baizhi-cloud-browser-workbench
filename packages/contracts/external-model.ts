export type DelegatedModelSelection = { id: string; revision: number };

export type WorkspaceExternalModelSettings = {
  enabled: boolean;
  model?: DelegatedModelSelection;
  revision: number;
  updatedAt: string | null;
};
