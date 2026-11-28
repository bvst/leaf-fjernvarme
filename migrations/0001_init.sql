-- Siste kjente verdi per felt (soc, charging, v12, climate, device), med tidspunkt fra brokeren.
CREATE TABLE state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL,           -- JSON-verdi
  at    INTEGER NOT NULL         -- ms siden epoch (UTC)
);

-- Klimaøkter slik bilen rapporterer dem (0x54B / OVMS v.e.hvac).
CREATE TABLE climate_sessions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at  INTEGER NOT NULL,
  ended_at    INTEGER,
  source      TEXT NOT NULL,     -- app | schedule | car
  command_id  TEXT
);
CREATE INDEX climate_sessions_started ON climate_sessions (started_at DESC);

-- Kommandoer til bilen og livsløpet deres.
CREATE TABLE commands (
  id          TEXT PRIMARY KEY,
  action      TEXT NOT NULL,     -- start | stop
  source      TEXT NOT NULL,     -- app | schedule
  created_at  INTEGER NOT NULL,
  exp         INTEGER NOT NULL,
  status      TEXT NOT NULL,     -- queued | sent | acked | confirmed | failed | expired | superseded
  status_at   INTEGER NOT NULL,
  detail      TEXT
);
CREATE INDEX commands_created ON commands (created_at DESC);
CREATE INDEX commands_status ON commands (status);

-- Tidsplaner. days = ISO-ukedager "1,2,3,4,5" (1 = mandag). time = lokal tid i Europe/Oslo.
CREATE TABLE schedules (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  days      TEXT NOT NULL,
  time      TEXT NOT NULL,
  enabled   INTEGER NOT NULL DEFAULT 1,
  lead_min  INTEGER NOT NULL DEFAULT 10
);

-- Én rad per tidsplan per lokal dato, så en plan aldri kjøres to ganger samme dag.
CREATE TABLE schedule_runs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_id  INTEGER NOT NULL,
  local_date   TEXT NOT NULL,     -- YYYY-MM-DD i Europe/Oslo
  target_at    INTEGER NOT NULL,  -- ønsket varm-tid (UTC ms)
  command_id   TEXT,
  status       TEXT NOT NULL,     -- pending | ok | failed
  notified     INTEGER NOT NULL DEFAULT 0,
  UNIQUE (schedule_id, local_date)
);

-- Passkeys (WebAuthn).
CREATE TABLE credentials (
  id          TEXT PRIMARY KEY,   -- base64url credential id
  public_key  TEXT NOT NULL,      -- base64url COSE-nøkkel
  counter     INTEGER NOT NULL,
  transports  TEXT,
  name        TEXT,
  created_at  INTEGER NOT NULL
);

CREATE TABLE auth_challenges (
  challenge   TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,      -- register | login
  expires_at  INTEGER NOT NULL
);

CREATE TABLE sessions (
  token_hash  TEXT PRIMARY KEY,   -- SHA-256 av cookie-verdien
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);

-- Web Push-abonnementer (iPhone-PWA lagt til på hjem-skjermen).
CREATE TABLE push_subs (
  endpoint    TEXT PRIMARY KEY,
  p256dh      TEXT NOT NULL,
  auth        TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

-- Hendelseslogg (kommandoer, varsler, feil).
CREATE TABLE events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      INTEGER NOT NULL,
  kind    TEXT NOT NULL,
  detail  TEXT
);
CREATE INDEX events_at ON events (at DESC);

INSERT INTO schedules (days, time, enabled, lead_min) VALUES ('1,2,3,4,5', '07:15', 1, 10);
