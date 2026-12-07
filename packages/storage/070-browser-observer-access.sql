ALTER TABLE cloud_enrollment_keys
  ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'browser' CHECK (scope IN ('browser', 'browser_observer'));
