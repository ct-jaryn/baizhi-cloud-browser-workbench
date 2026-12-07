ALTER TABLE publishing_preparations DROP CONSTRAINT IF EXISTS publishing_preparations_platform_draft_id_check;
ALTER TABLE publishing_preparations ADD CONSTRAINT publishing_preparations_platform_draft_id_check
  CHECK (platform_draft_id ~ '^(?:[1-9][0-9]{0,24}|[a-f0-9]{8,24})$');
