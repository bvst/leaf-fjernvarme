-- Siste mottatte LBC-verdier, én rad per nøkkel (soh, hx, ah, packv, t1..t4, c01..c96).
-- WiCAN kan sende verdiene fordelt på flere MQTT-meldinger; et øyeblikksbilde lages når alle 96 celler er ferske.
CREATE TABLE bms_live (
  key    TEXT PRIMARY KEY,
  value  REAL NOT NULL,
  at     INTEGER NOT NULL
);

-- Historikk: høyst ett øyeblikksbilde i timen, bare når bilen er våken.
CREATE TABLE battery_snapshots (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         INTEGER NOT NULL,
  soc        REAL,
  soh        REAL,      -- % (LBC/0x5BC, slik bilen selv regner)
  hx         REAL,      -- % (LeafSpy «Hx»)
  ah         REAL,      -- Ah, gjenværende kapasitet (ny 24 kWh ≈ 66 Ah)
  pack_v     REAL,      -- V
  cell_min   INTEGER,   -- mV
  cell_max   INTEGER,   -- mV
  cell_avg   REAL,      -- mV
  min_cell   INTEGER,   -- cellenummer 1–96
  max_cell   INTEGER,
  temps      TEXT,      -- JSON [°C, …]
  cells      TEXT       -- JSON [mV × 96]
);
CREATE INDEX battery_snapshots_at ON battery_snapshots (at DESC);
