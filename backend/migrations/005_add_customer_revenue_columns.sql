-- Migration: Add new_customer_revenue and returning_customer_revenue to daily_metrics

ALTER TABLE daily_metrics ADD COLUMN new_customer_revenue REAL DEFAULT 0;
ALTER TABLE daily_metrics ADD COLUMN returning_customer_revenue REAL DEFAULT 0;

