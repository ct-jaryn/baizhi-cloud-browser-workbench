ALTER TABLE cloud_jobs
  ADD COLUMN IF NOT EXISTS external_page_open_fence integer CHECK (external_page_open_fence > 0),
  ADD COLUMN IF NOT EXISTS external_page_open_dispatched boolean NOT NULL DEFAULT false
    CHECK (NOT external_page_open_dispatched OR external_page_open_fence IS NOT NULL);
