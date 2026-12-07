export type SitePackDefinition = {
  readonly id: string;
  readonly version: string;
  readonly domains: readonly string[];
  readonly prompt: string;
  readonly locators: Readonly<Record<string, unknown>>;
};

export type TaskModeDefinition = {
  readonly id: string;
  readonly label: string;
  readonly hint: string;
  readonly usageNote?: string;
  readonly publishing?: boolean;
  readonly match?: RegExp;
  readonly pack?: string;
  readonly group?: string;
  readonly platform?: string;
  readonly platformKeyword?: boolean;
  readonly domain?: string;
  readonly infiniteLoop?: boolean;
  readonly version?: string;
  readonly notes?: string;
  readonly taskExample?: string;
};

export type SiteRulesContext = {
  /** An absolute URL supplied by the caller or observed from the current page. */
  readonly url?: string;
  /** Explicitly selected task mode. */
  readonly mode?: string;
  readonly task?: string;
  readonly readOnly?: boolean;
};
