ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_reviewers_check;
ALTER TABLE projects
  ADD CONSTRAINT projects_reviewers_check
    CHECK (jsonb_typeof(reviewers) = 'array' AND jsonb_array_length(reviewers) BETWEEN 1 AND 7),
  ADD COLUMN threshold smallint NOT NULL DEFAULT 2,
  ADD COLUMN category text NOT NULL DEFAULT 'bug_bounty'
    CHECK (category IN ('bug_bounty', 'contest', 'delivery', 'bounty_request')),
  ADD COLUMN is_public boolean NOT NULL DEFAULT false;
ALTER TABLE projects
  ADD CONSTRAINT projects_threshold_check CHECK (threshold BETWEEN 1 AND jsonb_array_length(reviewers));
CREATE INDEX IF NOT EXISTS projects_public_idx ON projects (created_at DESC) WHERE is_public;

ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_status_check;
ALTER TABLE reports
  ADD CONSTRAINT reports_status_check
    CHECK (status IN ('submitted', 'pending', 'paid', 'rejected', 'expired'));
