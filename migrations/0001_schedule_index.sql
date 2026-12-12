-- Schedule index used when SCHEDULE_REDUNDANCY=on. Holds no URLs or payloads.
CREATE TABLE IF NOT EXISTS schedules (
  id            TEXT PRIMARY KEY,
  status        TEXT NOT NULL,
  fire_at       INTEGER NOT NULL,
  next_alarm_at INTEGER,
  attempts      INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS schedules_overdue ON schedules (status, next_alarm_at);
