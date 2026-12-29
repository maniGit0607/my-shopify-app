-- Migration: Store each shop's IANA timezone from Shopify

CREATE TABLE IF NOT EXISTS shop_settings (
  shop TEXT PRIMARY KEY,
  iana_timezone TEXT NOT NULL DEFAULT 'UTC',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
