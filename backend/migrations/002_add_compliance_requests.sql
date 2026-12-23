-- Migration: Add compliance_requests table for Shopify privacy/GDPR data requests

CREATE TABLE IF NOT EXISTS compliance_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop TEXT NOT NULL,
  request_type TEXT NOT NULL, -- 'customers/data_request'
  shopify_request_id TEXT,
  customer_id TEXT,
  customer_email TEXT,
  orders_requested TEXT, -- JSON array of order IDs
  exported_data TEXT, -- JSON payload prepared for the store owner
  status TEXT DEFAULT 'pending', -- 'pending' or 'sent'
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  fulfilled_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_compliance_requests_shop ON compliance_requests(shop);
CREATE INDEX IF NOT EXISTS idx_compliance_requests_customer ON compliance_requests(shop, customer_id);
