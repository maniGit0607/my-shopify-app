-- Migration: Add daily_customer_geography for date-filtered Customer Geography reports

CREATE TABLE IF NOT EXISTS daily_customer_geography (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop TEXT NOT NULL,
  date TEXT NOT NULL, -- YYYY-MM-DD (customer created_at date in shop timezone)
  country TEXT NOT NULL,
  country_code TEXT,
  customer_count INTEGER DEFAULT 0,
  total_spent REAL DEFAULT 0,
  total_orders INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(shop, date, country)
);

CREATE INDEX IF NOT EXISTS idx_daily_customer_geography_shop_date ON daily_customer_geography(shop, date);

DROP TABLE IF EXISTS customer_geography;
