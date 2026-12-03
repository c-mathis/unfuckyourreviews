-- Integration ledger only. Existing client confirmations and bookings are untouched.
CREATE TABLE IF NOT EXISTS calendly_booking_imports (
  event_key TEXT PRIMARY KEY,
  booking_id TEXT NOT NULL UNIQUE,
  lead_id INTEGER,
  applied_revision INTEGER NOT NULL DEFAULT -1,
  fingerprint TEXT,
  call_label TEXT,
  lease_token TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  applied_at TEXT
);
