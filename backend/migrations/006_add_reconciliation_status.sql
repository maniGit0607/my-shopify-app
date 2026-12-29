-- Migration: Track background reconciliation progress per shop

CREATE TABLE IF NOT EXISTS reconciliation_status (
  shop TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'running', -- 'running' | 'completed' | 'failed'
  orders_processed INTEGER DEFAULT 0,
  total_orders INTEGER DEFAULT 0,
  customers_processed INTEGER DEFAULT 0,
  total_customers INTEGER DEFAULT 0,
  pages_processed INTEGER DEFAULT 0,
  started_at TEXT,
  completed_at TEXT,
  error TEXT,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
