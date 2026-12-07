export const externalWriteUnconfirmedCodes = [
  'device_command_unconfirmed', 'navigation_timeout', 'navigation_network_error',
  'click_uncertain', 'fill_uncertain', 'key_uncertain', 'miaoxiang_generation_unknown',
] as const;

export const externalWriteReviewOutcomes = ['applied', 'not_applied'] as const;
export type ExternalWriteReviewOutcome = typeof externalWriteReviewOutcomes[number];

export interface ExternalWriteReviewInput {
  jobId: string;
  readJobId: string;
  outcome: ExternalWriteReviewOutcome;
  expectedAttempt?: number;
}

export interface ExternalWriteReviewReceipt {
  jobId: string;
  readJobId: string;
  outcome: ExternalWriteReviewOutcome;
  verifiedAt: string;
  replayed: boolean;
}

export interface ExternalWriteReview {
  jobId: string;
  name: string;
}
