import { Hono } from 'hono';
import { Env } from '../types';
import { validateSessionToken, getShop, getSessionToken } from '../middleware/session-token';
import { KVStorage } from '../services/kv-storage';
import { TokenExchange } from '../services/token-exchange';
import { ReconciliationService } from '../services/reconciliation-service';
import { MetricsService } from '../services/metrics-service';

const api = new Hono<{ Bindings: Env }>();

function formatReconcileStatus(row: {
  status: string;
  orders_processed: number;
  total_orders: number;
  customers_processed: number;
  total_customers: number;
  pages_processed: number;
  started_at: string | null;
  completed_at: string | null;
  error: string | null;
}) {
  const totalItems = (row.total_orders || 0) + (row.total_customers || 0);
  const processedItems = (row.orders_processed || 0) + (row.customers_processed || 0);
  let percent = 0;

  if (row.status === 'completed') {
    percent = 100;
  } else if (totalItems > 0) {
    percent = Math.min(99, Math.round((processedItems / totalItems) * 100));
  }

  return {
    status: row.status,
    ordersProcessed: row.orders_processed || 0,
    totalOrders: row.total_orders || 0,
    customersProcessed: row.customers_processed || 0,
    totalCustomers: row.total_customers || 0,
    pagesProcessed: row.pages_processed || 0,
    percent,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    error: row.error,
  };
}

// Apply session token validation middleware to all API routes
api.use('/*', validateSessionToken);

/**
 * GET /api/health
 * Health check endpoint
 */
api.get('/health', async (c) => {
  const shop = getShop(c);
  
  return c.json({ 
    status: 'healthy',
    shop: shop,
    timestamp: new Date().toISOString()
  });
});

/**
 * GET /api/shop-info
 * Get information about the current shop
 */
api.get('/shop-info', async (c) => {
  const shop = getShop(c);
  
  if (!shop) {
    return c.json({ error: 'Shop not found' }, 401);
  }
  
  const storage = new KVStorage(c.env.SHOP_TOKENS);
  const tokenData = await storage.getShopToken(shop);

  if (!tokenData) {
    return c.json({ 
      error: 'Shop not installed via OAuth',
      shop: shop,
      message: 'App is using token exchange for authentication'
    }, 200); // Not an error - just not using OAuth
  }

  return c.json({
    shop: tokenData.shop,
    scope: tokenData.scope,
    installedAt: tokenData.installedAt,
  });
});

/**
 * POST /api/reconcile
 * Reconcile historical order data from Shopify (last 3 years)
 * This fetches all orders and populates daily_metrics and daily_order_breakdown
 */
api.post('/reconcile', async (c) => {
  const shop = getShop(c);
  const sessionToken = getSessionToken(c);
  
  if (!shop || !sessionToken) {
    return c.json({ error: 'Shop or session token not found' }, 401);
  }

  try {
    console.log(`[Reconciliation] Starting for shop: ${shop}`);
    
    // Exchange session token for access token
    const tokenExchange = new TokenExchange(c.env);
    const accessToken = await tokenExchange.exchangeForOnlineToken(sessionToken, shop);
    
    if (!accessToken) {
      return c.json({ 
        error: 'Token exchange failed',
        message: 'Could not obtain access token. Please reinstall the app.',
      }, 403);
    }

    const metricsService = new MetricsService(c.env);
    const existing = await metricsService.getReconciliationStatus(shop);

    // Prevent duplicate concurrent runs if one updated recently (< 2 min)
    if (existing?.status === 'running' && existing.updated_at) {
      const ageMs = Date.now() - new Date(`${existing.updated_at}Z`).getTime();
      if (ageMs < 2 * 60 * 1000) {
        return c.json(formatReconcileStatus(existing), 202);
      }
    }

    const reconciliationService = new ReconciliationService(c.env);
    const threeYearsAgo = new Date();
    threeYearsAgo.setFullYear(threeYearsAgo.getFullYear() - 3);
    threeYearsAgo.setDate(threeYearsAgo.getDate() - 1);
    const startDate = threeYearsAgo.toISOString().split('T')[0];

    const counts = await reconciliationService.fetchCounts(shop, accessToken, startDate);
    const startedAt = new Date().toISOString();

    await metricsService.upsertReconciliationStatus({
      shop,
      status: 'running',
      ordersProcessed: 0,
      totalOrders: counts.totalOrders,
      customersProcessed: 0,
      totalCustomers: counts.totalCustomers,
      pagesProcessed: 0,
      startedAt,
    });

    const task = reconciliationService.reconcileOrders(shop, accessToken, undefined, counts);

    if (c.executionCtx && typeof c.executionCtx.waitUntil === 'function') {
      c.executionCtx.waitUntil(task);
      return c.json(
        {
          status: 'running',
          ordersProcessed: 0,
          totalOrders: counts.totalOrders,
          customersProcessed: 0,
          totalCustomers: counts.totalCustomers,
          pagesProcessed: 0,
          percent: 0,
          startedAt,
        },
        202
      );
    }

    // Fallback when executionCtx is unavailable (e.g. local tests)
    const result = await task;
    if (result.status === 'failed') {
      return c.json(
        {
          status: 'failed',
          error: result.error,
          ordersProcessed: result.ordersProcessed,
          totalOrders: result.totalOrders,
          startedAt: result.startedAt,
          completedAt: result.completedAt,
        },
        500
      );
    }

    return c.json({
      status: 'completed',
      ordersProcessed: result.ordersProcessed,
      totalOrders: result.totalOrders,
      customersProcessed: result.customersProcessed,
      totalCustomers: result.totalCustomers,
      pagesProcessed: result.currentPage,
      percent: 100,
      startedAt: result.startedAt,
      completedAt: result.completedAt,
    });
  } catch (error) {
    console.error('[Reconciliation] Error:', error);
    return c.json(
      {
        error: 'Reconciliation failed',
        details: error instanceof Error ? error.message : 'Unknown error',
      },
      500
    );
  }
});

/**
 * GET /api/reconcile/status
 * Poll background reconciliation progress
 */
api.get('/reconcile/status', async (c) => {
  const shop = getShop(c);
  if (!shop) {
    return c.json({ error: 'Shop not found' }, 401);
  }

  const metricsService = new MetricsService(c.env);
  const row = await metricsService.getReconciliationStatus(shop);
  if (!row) {
    return c.json({ status: 'idle', percent: 0 });
  }

  // If a background run stopped updating for > 2 minutes, mark it failed instead of spinning forever
  if (row.status === 'running' && row.updated_at) {
    const ageMs = Date.now() - new Date(`${row.updated_at}Z`).getTime();
    if (ageMs > 2 * 60 * 1000) {
      await metricsService.upsertReconciliationStatus({
        shop,
        status: 'failed',
        ordersProcessed: row.orders_processed,
        totalOrders: row.total_orders,
        customersProcessed: row.customers_processed,
        totalCustomers: row.total_customers,
        pagesProcessed: row.pages_processed,
        startedAt: row.started_at || new Date().toISOString(),
        completedAt: new Date().toISOString(),
        error: 'Reconciliation timed out. Please try again.',
      });
      return c.json({
        ...formatReconcileStatus(row),
        status: 'failed',
        error: 'Reconciliation timed out. Please try again.',
      });
    }
  }

  return c.json(formatReconcileStatus(row));
});

export default api;


