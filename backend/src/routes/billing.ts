import { Hono } from 'hono';
import { Context } from 'hono';
import { Env } from '../types';
import { validateSessionToken, getShop, getSessionToken } from '../middleware/session-token';
import { TokenExchange } from '../services/token-exchange';
import { MetricsService } from '../services/metrics-service';

const billing = new Hono<{ Bindings: Env }>();

// Plan metadata (pricing & trial are managed in Shopify Partner Dashboard)
const PLAN_CONFIG = {
  name: 'Pro Plan',
  price: 5.00,
  currency: 'USD',
  trialDays: 3,
};

// Apply session token validation to all billing routes except Shopify's redirect callback
billing.use('/*', async (c, next) => {
  if (c.req.method === 'GET' && (c.req.path === '/billing/callback' || c.req.path === '/callback')) {
    return next();
  }
  return validateSessionToken(c, next);
});

/**
 * Build Shopify Managed Pricing URL for a store
 */
function getManagedPricingUrl(shop: string, appHandle?: string): string {
  const storeHandle = shop.replace(/\.myshopify\.com$/i, '');
  const handle = appHandle || 'store-performance-1';
  return `https://admin.shopify.com/store/${storeHandle}/charges/${handle}/pricing_plans`;
}

/**
 * Helper to get access token via token exchange
 */
async function getAccessToken(c: Context<{ Bindings: Env }>): Promise<string | null> {
  const shop = getShop(c);
  const sessionToken = getSessionToken(c);

  if (!shop || !sessionToken) {
    console.error('[Billing] Missing shop or session token');
    return null;
  }

  const tokenExchange = new TokenExchange(c.env);
  const accessToken = await tokenExchange.exchangeForOnlineToken(sessionToken, shop);

  if (!accessToken) {
    console.error('[Billing] Token exchange failed for shop:', shop);
    return null;
  }

  return accessToken;
}

/**
 * Helper to make Shopify GraphQL requests
 */
async function shopifyGraphQL(shop: string, accessToken: string, query: string, variables?: any) {
  const response = await fetch(`https://${shop}/admin/api/2026-10/graphql.json`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': accessToken,
    },
    body: JSON.stringify({ query, variables }),
  });

  return response.json() as Promise<any>;
}

/**
 * Query Shopify's currentAppInstallation.activeSubscriptions as the single source of truth,
 * and sync the result to D1 for record-keeping.
 */
async function fetchActiveSubscriptionFromShopify(c: Context<{ Bindings: Env }>, shop: string) {
  const accessToken = await getAccessToken(c);
  if (!accessToken) {
    throw new Error('TOKEN_EXCHANGE_FAILED');
  }

  const query = `
    query {
      shop {
        ianaTimezone
      }
      currentAppInstallation {
        activeSubscriptions {
          id
          name
          status
          createdAt
          currentPeriodEnd
          trialDays
        }
      }
    }
  `;

  const result = await shopifyGraphQL(shop, accessToken, query);
  if (result.errors || !result.data?.currentAppInstallation) {
    console.error('[Billing] GraphQL error checking activeSubscriptions:', result.errors || result);
    throw new Error('SHOPIFY_GRAPHQL_FAILED');
  }

  let resolvedTimezone = 'UTC';
  const ianaTimezone = result.data?.shop?.ianaTimezone;
  const metricsService = new MetricsService(c.env);
  if (ianaTimezone) {
    resolvedTimezone = ianaTimezone;
    await metricsService.setShopTimezone(shop, ianaTimezone);
  } else {
    resolvedTimezone = await metricsService.getShopTimezone(shop);
  }

  const activeSubscriptions = result.data.currentAppInstallation.activeSubscriptions || [];
  const activeSub = activeSubscriptions.find((s: any) => s.status === 'ACTIVE');

  if (!activeSub) {
    // Ensure D1 does not retain a stale 'active' status after uninstall/cancellation
    await c.env.ANALYTICS_DB.prepare(
      `UPDATE subscriptions
       SET status = 'cancelled',
           cancelled_at = COALESCE(cancelled_at, datetime('now')),
           updated_at = datetime('now')
       WHERE shop = ? AND status = 'active'`
    )
      .bind(shop)
      .run();

    return { activeSub: null, ianaTimezone: resolvedTimezone };
  }

  const now = new Date();
  const billingStart = activeSub.createdAt ? new Date(activeSub.createdAt) : now;
  const periodEnd = activeSub.currentPeriodEnd
    ? new Date(activeSub.currentPeriodEnd)
    : new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

  await c.env.ANALYTICS_DB.prepare(
    `INSERT INTO subscriptions (
      shop, shopify_subscription_id, plan_name, price, currency, status,
      billing_starts_at, current_period_end, cancelled_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, NULL, datetime('now'), datetime('now'))
    ON CONFLICT(shop) DO UPDATE SET
      shopify_subscription_id = excluded.shopify_subscription_id,
      plan_name = excluded.plan_name,
      status = 'active',
      billing_starts_at = COALESCE(subscriptions.billing_starts_at, excluded.billing_starts_at),
      current_period_end = excluded.current_period_end,
      cancelled_at = NULL,
      updated_at = datetime('now')`
  )
    .bind(
      shop,
      activeSub.id,
      activeSub.name || PLAN_CONFIG.name,
      PLAN_CONFIG.price,
      PLAN_CONFIG.currency,
      billingStart.toISOString(),
      periodEnd.toISOString()
    )
    .run();

  return {
    activeSub: {
      id: activeSub.id,
      name: activeSub.name || PLAN_CONFIG.name,
      currentPeriodEnd: periodEnd.toISOString(),
      trialDays: activeSub.trialDays || 0,
    },
    ianaTimezone: resolvedTimezone,
  };
}

/**
 * GET /billing/status
 * Always verifies subscription status directly with Shopify (never grants access from D1 alone).
 */
billing.get('/status', async (c) => {
  const shop = getShop(c);
  if (!shop) return c.json({ error: 'Shop not found' }, 401);

  const pricingUrl = getManagedPricingUrl(shop, c.env.APP_HANDLE);

  try {
    const { activeSub: shopifyActive, ianaTimezone } = await fetchActiveSubscriptionFromShopify(c, shop);

    if (shopifyActive) {
      return c.json({
        hasSubscription: true,
        status: 'active',
        canAccessApp: true,
        timezone: ianaTimezone,
        currentPeriodEnd: shopifyActive.currentPeriodEnd,
        pricingUrl,
        message: 'Subscription active',
        plan: {
          name: shopifyActive.name,
          price: PLAN_CONFIG.price,
          currency: PLAN_CONFIG.currency,
        },
      });
    }

    const existing = await c.env.ANALYTICS_DB.prepare(
      `SELECT status, cancelled_at FROM subscriptions WHERE shop = ?`
    )
      .bind(shop)
      .first();

    const status = existing?.status === 'cancelled' || existing?.status === 'expired'
      ? (existing.status as string)
      : 'none';

    return c.json({
      hasSubscription: status !== 'none',
      status,
      requiresSubscription: true,
      canAccessApp: false,
      timezone: ianaTimezone,
      cancelledAt: existing?.cancelled_at || null,
      pricingUrl,
      message:
        status === 'cancelled'
          ? 'Subscription cancelled. Choose a plan to continue.'
          : 'Start your 3-day free trial to access the app',
      plan: PLAN_CONFIG,
    });
  } catch (error) {
    console.error('[Billing] Error checking status:', error);
    const statusCode = error instanceof Error && error.message === 'TOKEN_EXCHANGE_FAILED' ? 401 : 500;
    return c.json({ error: 'Failed to check subscription status' }, statusCode);
  }
});

/**
 * POST /billing/subscribe
 * Returns Shopify's Managed Pricing URL for plan selection & 3-day trial
 */
billing.post('/subscribe', async (c) => {
  const shop = getShop(c);
  if (!shop) return c.json({ error: 'Shop not found' }, 401);

  const confirmationUrl = getManagedPricingUrl(shop, c.env.APP_HANDLE);
  return c.json({
    success: true,
    confirmationUrl,
    message: 'Redirect user to Shopify Managed Pricing page',
  });
});

/**
 * POST /billing/start-trial
 * Kept for backwards compatibility — redirects to Shopify Managed Pricing where the 3-day trial lives
 */
billing.post('/start-trial', async (c) => {
  const shop = getShop(c);
  if (!shop) return c.json({ error: 'Shop not found' }, 401);

  const confirmationUrl = getManagedPricingUrl(shop, c.env.APP_HANDLE);
  return c.json({
    success: true,
    confirmationUrl,
    message: 'Redirect user to Shopify Managed Pricing page',
  });
});

/**
 * GET /billing/callback
 * Redirects back into the embedded app inside Shopify Admin
 */
billing.get('/callback', async (c) => {
  const shop = c.req.query('shop');
  const validShopPattern = /^[a-zA-Z0-9][a-zA-Z0-9-]*\.myshopify\.com$/;

  if (!shop || !validShopPattern.test(shop)) {
    return c.redirect(`${c.env.FRONTEND_URL}?error=missing_shop`);
  }

  return c.redirect(`https://${shop}/admin/apps/${c.env.SHOPIFY_API_KEY}`);
});

/**
 * POST /billing/cancel
 * Managed Pricing subscriptions are managed/cancelled on Shopify's hosted pricing page
 */
billing.post('/cancel', async (c) => {
  const shop = getShop(c);
  if (!shop) return c.json({ error: 'Shop not found' }, 401);

  const confirmationUrl = getManagedPricingUrl(shop, c.env.APP_HANDLE);
  return c.json({
    success: true,
    confirmationUrl,
    message: 'Manage or cancel subscription on Shopify pricing page',
  });
});

/**
 * GET /billing/check-access
 * Quick Shopify check if user can access the app
 */
billing.get('/check-access', async (c) => {
  const shop = getShop(c);
  if (!shop) return c.json({ canAccess: false, reason: 'no_shop' });

  try {
    const { activeSub: shopifyActive } = await fetchActiveSubscriptionFromShopify(c, shop);
    if (shopifyActive) {
      return c.json({ canAccess: true, status: 'active' });
    }

    return c.json({ canAccess: false, reason: 'no_active_subscription' });
  } catch (error) {
    console.error('[Billing] Check access error:', error);
    return c.json({ canAccess: false, reason: 'error' });
  }
});

export default billing;
