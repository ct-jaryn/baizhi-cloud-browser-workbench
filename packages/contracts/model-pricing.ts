export interface ModelPricing {
  inputCnyPerMillion: string;
  outputCnyPerMillion: string;
}

export interface ModelCostSummary {
  month: string;
  configuredRequests: number;
  estimatedRequests: number;
  estimatedCostCny: string;
}

export function isModelUnitPrice(value: unknown): value is string {
  return typeof value === 'string' && /^(?:(?:0|[1-9]\d{0,5})(?:\.\d{1,6})?|1000000(?:\.0{1,6})?)$/.test(value);
}

export function normalizeModelCny(value: string): string {
  return value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value;
}
