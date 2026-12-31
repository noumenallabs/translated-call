CREATE TABLE invites (
  hash TEXT PRIMARY KEY,
  shop_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE TABLE devices (
  token_hash TEXT PRIMARY KEY,
  shop_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE UNIQUE INDEX one_active_device_per_shop ON devices(shop_id) WHERE revoked_at IS NULL;
CREATE TABLE leases (
  shop_id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  call_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
