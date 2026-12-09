ALTER TABLE chain_events
  ADD COLUMN projection_status text NOT NULL DEFAULT 'applied',
  ADD COLUMN projection_error text,
  ADD CONSTRAINT chain_events_projection_status_check
    CHECK (projection_status IN ('pending', 'applied', 'unassociated', 'quarantined'));

ALTER TABLE chain_events
  ALTER COLUMN projection_status SET DEFAULT 'pending';
