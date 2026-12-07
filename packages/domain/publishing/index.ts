export { csdnPublicArticleUrl, editorAllowed, getPublishingAdapter, listPublishingPlatforms, profileListUrl, publishingUrl } from './platforms.ts';
export type { AttachmentPolicy, EditorContract, EditorKind, PlatformAdapter, PublishingPlatform, PublishingPlatformId, RequiredMetadata, WritablePlatformId } from './platforms.ts';
export { classifyPublicationReceipt, publicationBodyFingerprint, publicationCompletion, sameSubmissionScope,
  weiboReceiptBodyFingerprint, withinPublicationWindow } from './evidence.ts';
export type { ObservedWork, PublicationObservation, PublicationReceipt, SubmissionBinding, SubmissionScope } from './evidence.ts';
export { validatePublicationDraft, validateSubmissionPreparation } from './submission.ts';
export type { PreparedEditorObservation, PublicationDraft, SubmissionPreparation, ValidationIssue } from './submission.ts';
