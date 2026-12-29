import { Hono } from 'hono';
import {
  Env,
  ShopifyOrder,
  ShopifyRefund,
  ShopifyCustomerFull,
  ShopifyDataRequestPayload,
  ShopifyCustomerRedactPayload,
  ShopifyShopRedactPayload,
  ShopifyAppSubscriptionUpdatePayload,
} from '../types';
import { MetricsService } from '../services/metrics-service';
import { KVStorage } from '../services/kv-storage';
import { extractDateAndHourInTimezone } from '../utils/timezone';

const webhooks = new Hono<{ Bindings: Env }>();

/**
 * Verify Shopify webhook signature
 */
async function verifyWebhookSignature(
  body: string,
  signature: string | undefined,
  secret: string
): Promise<boolean> {
  if (!signature || !secret) return false;
  
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  
  const signatureBuffer = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(body)
  );
  
  const computedSignature = btoa(String.fromCharCode(...new Uint8Array(signatureBuffer)));
  if (computedSignature.length !== signature.length) return false;

  // Constant-time comparison to avoid timing side channels
  let mismatch = 0;
  for (let i = 0; i < computedSignature.length; i++) {
    mismatch |= computedSignature.charCodeAt(i) ^ signature.charCodeAt(i);
  }
  return mismatch === 0;
}

/**
 * Extract shop domain from Shopify webhook headers
 */
function getShopFromHeaders(c: any): string {
  return c.req.header('X-Shopify-Shop-Domain') || '';
}

/**
 * Get webhook ID for deduplication
 */
function getWebhookId(c: any): string {
  return c.req.header('X-Shopify-Webhook-Id') || '';
}

/**
 * Extract UTC date (YYYY-MM-DD) from ISO timestamp
 */
function extractDate(isoTimestamp: string): string {
  return new Date(isoTimestamp).toISOString().split('T')[0];
}

/**
 * Extract UTC hour (0-23) from ISO timestamp
 */
function extractHour(isoTimestamp: string): number {
  return new Date(isoTimestamp).getUTCHours();
}

/**
 * POST /webhooks/orders/create
 * Handle new order creation
 */
webhooks.post('/orders/create', async (c) => {
  const shop = getShopFromHeaders(c);
  const webhookId = getWebhookId(c);
  const rawBody = await c.req.text();
  
  // Verify webhook signature
  const signature = c.req.header('X-Shopify-Hmac-Sha256');
  const isValid = await verifyWebhookSignature(rawBody, signature, c.env.SHOPIFY_API_SECRET);
  
  if (!isValid) {
    console.error('[Webhook] Invalid signature for orders/create');
    return c.json({ error: 'Invalid signature' }, 401);
  }

  try {
    const metricsService = new MetricsService(c.env);
    
    // Check for duplicate webhook
    if (await metricsService.isWebhookProcessed(shop, webhookId)) {
      console.log(`[Webhook] Duplicate webhook ${webhookId}, skipping`);
      return c.json({ status: 'already_processed' });
    }

    const order: ShopifyOrder = JSON.parse(rawBody);
    const timeZone = await metricsService.getShopTimezone(shop);
    const orderTimestamp = order.processed_at || order.created_at;
    const { date, hour } = extractDateAndHourInTimezone(orderTimestamp, timeZone);
    
    console.log(`[Webhook] Processing order ${order.id} for shop ${shop} on ${date}`);

    // Determine if first-time or repeat order using our customer_lifetime table first
    let isNewCustomer = true;
    if (order.customer) {
      const existingCustomer = await metricsService.getCustomerLifetime(
        shop,
        String(order.customer.id)
      );
      if (existingCustomer && existingCustomer.total_orders > 0) {
        isNewCustomer = false;
      } else {
        isNewCustomer = (order.customer.orders_count ?? 1) <= 1;
      }
    }
    
    // Calculate totals
    const revenue = parseFloat(order.total_price);
    const discounts = parseFloat(order.total_discounts);
    const hasDiscount = discounts > 0;
    const itemsSold = order.line_items.reduce((sum, item) => sum + item.quantity, 0);

    // Parse financial status
    const financialStatus = order.financial_status?.toLowerCase() || 'pending';
    const isPaid = financialStatus === 'paid' || financialStatus === 'partially_paid';
    const isPending = financialStatus === 'pending' || financialStatus === 'authorized';

    // Parse fulfillment status
    const fulfillmentStatus = order.fulfillment_status?.toLowerCase() || 'unfulfilled';
    const isFulfilled = fulfillmentStatus === 'fulfilled';
    const isUnfulfilled = fulfillmentStatus === null || fulfillmentStatus === 'unfulfilled';
    const isPartiallyFulfilled = fulfillmentStatus === 'partial';

    // Update daily metrics
    await metricsService.incrementDailyMetrics(shop, date, {
      revenue,
      orders: 1,
      newCustomerOrders: isNewCustomer ? 1 : 0,
      returningCustomerOrders: isNewCustomer ? 0 : 1,
      newCustomerRevenue: isNewCustomer ? revenue : 0,
      returningCustomerRevenue: isNewCustomer ? 0 : revenue,
      itemsSold,
      discounts,
      ordersWithDiscount: hasDiscount ? 1 : 0,
      // Financial status
      paidOrders: isPaid ? 1 : 0,
      pendingOrders: isPending ? 1 : 0,
      // Fulfillment status
      fulfilledOrders: isFulfilled ? 1 : 0,
      unfulfilledOrders: isUnfulfilled ? 1 : 0,
      partiallyFulfilledOrders: isPartiallyFulfilled ? 1 : 0,
    });

    // Update hourly metrics
    await metricsService.incrementHourlyMetrics(shop, date, hour, {
      orderCount: 1,
      revenue,
      itemsSold,
    });

    // Update product metrics
    for (const item of order.line_items) {
      await metricsService.incrementProductMetrics(
        shop,
        date,
        String(item.product_id),
        item.title,
        String(item.variant_id),
        item.variant_title || 'Default',
        {
          unitsSold: item.quantity,
          revenue: parseFloat(item.price) * item.quantity,
          discountAmount: parseFloat(item.total_discount),
        }
      );
    }

    // Update customer metrics (Customer Growth tracks customers created each day)
    // Note: daily_customer_metrics is now populated from customers/create & customer reconciliation.
    // Update customer lifetime value & customer geography order/spend totals
    if (order.customer) {
      await metricsService.upsertCustomerLifetime(shop, String(order.customer.id), {
        email: order.customer.email,
        orderDate: date,
        orderAmount: revenue,
      });

      const customerCreatedDate = extractDateAndHourInTimezone(
        order.customer.created_at || orderTimestamp,
        timeZone
      ).date;
      const geoCountry = order.shipping_address?.country || 'Unknown';
      const geoCountryCode = order.shipping_address?.country_code || null;

      await metricsService.upsertDailyCustomerGeography(
        shop,
        customerCreatedDate,
        geoCountry,
        geoCountryCode,
        {
          customerCount: 0, // customer_count is incremented by customers/create
          totalSpent: revenue,
          totalOrders: 1,
        }
      );
    }

    // Update order breakdown metrics
    // Channel breakdown
    const channel = order.source_name || 'unknown';
    await metricsService.incrementOrderBreakdown(shop, date, 'channel', channel, {
      orderCount: 1,
      revenue,
    });

    // Payment method breakdown
    const paymentMethod = order.payment_gateway_names?.[0] || 'unknown';
    await metricsService.incrementOrderBreakdown(shop, date, 'payment_method', paymentMethod, {
      orderCount: 1,
      revenue,
    });

    // Fulfillment status breakdown
    await metricsService.incrementOrderBreakdown(shop, date, 'fulfillment_status', fulfillmentStatus || 'unfulfilled', {
      orderCount: 1,
      revenue,
    });

    // Financial status breakdown
    await metricsService.incrementOrderBreakdown(shop, date, 'financial_status', financialStatus, {
      orderCount: 1,
      revenue,
    });

    // Discount breakdown
    const discountStatus = hasDiscount ? 'with_discount' : 'without_discount';
    await metricsService.incrementOrderBreakdown(shop, date, 'discount', discountStatus, {
      orderCount: 1,
      revenue,
    });

    // Country breakdown (based on shipping address)
    const shippingCountry = order.shipping_address?.country || 'Unknown';
    await metricsService.incrementOrderBreakdown(shop, date, 'country', shippingCountry, {
      orderCount: 1,
      revenue,
    });

    // Log significant events
    if (revenue > 500) {
      await metricsService.logEvent({
        shop,
        date,
        event_type: 'large_order',
        description: `Large order #${order.order_number} ($${revenue.toFixed(2)})`,
        impact_amount: revenue,
        metadata: JSON.stringify({ order_id: order.id, order_number: order.order_number }),
      });
    }

    // Mark webhook as processed
    await metricsService.markWebhookProcessed(shop, webhookId, 'orders/create');

    console.log(`[Webhook] Successfully processed order ${order.id}`);
    return c.json({ status: 'processed' });

  } catch (error) {
    console.error('[Webhook] Error processing orders/create:', error);
    return c.json({ error: 'Processing failed' }, 500);
  }
});

/**
 * POST /webhooks/orders/updated
 * Handle order updates (primarily for status changes)
 */
webhooks.post('/orders/updated', async (c) => {
  const shop = getShopFromHeaders(c);
  const webhookId = getWebhookId(c);
  const rawBody = await c.req.text();
  
  // Verify webhook signature
  const signature = c.req.header('X-Shopify-Hmac-Sha256');
  const isValid = await verifyWebhookSignature(rawBody, signature, c.env.SHOPIFY_API_SECRET);
  
  if (!isValid) {
    console.error('[Webhook] Invalid signature for orders/updated');
    return c.json({ error: 'Invalid signature' }, 401);
  }

  try {
    const metricsService = new MetricsService(c.env);
    
    // For updates, we allow reprocessing but log it
    const order: ShopifyOrder = JSON.parse(rawBody);
    console.log(`[Webhook] Order ${order.id} updated for shop ${shop}`);

    // We primarily track updates for logging significant changes
    // The main metrics are captured at order creation
    
    return c.json({ status: 'acknowledged' });

  } catch (error) {
    console.error('[Webhook] Error processing orders/updated:', error);
    return c.json({ error: 'Processing failed' }, 500);
  }
});

/**
 * POST /webhooks/orders/paid
 * Handle order payment confirmation
 */
webhooks.post('/orders/paid', async (c) => {
  const shop = getShopFromHeaders(c);
  const webhookId = getWebhookId(c);
  const rawBody = await c.req.text();
  
  // Verify webhook signature
  const signature = c.req.header('X-Shopify-Hmac-Sha256');
  const isValid = await verifyWebhookSignature(rawBody, signature, c.env.SHOPIFY_API_SECRET);
  
  if (!isValid) {
    console.error('[Webhook] Invalid signature for orders/paid');
    return c.json({ error: 'Invalid signature' }, 401);
  }

  try {
    const metricsService = new MetricsService(c.env);
    
    // Check for duplicate webhook
    if (await metricsService.isWebhookProcessed(shop, webhookId)) {
      console.log(`[Webhook] Duplicate webhook ${webhookId}, skipping`);
      return c.json({ status: 'already_processed' });
    }

    const order: ShopifyOrder = JSON.parse(rawBody);
    const timeZone = await metricsService.getShopTimezone(shop);
    const { date } = extractDateAndHourInTimezone(order.processed_at || order.created_at, timeZone);
    
    console.log(`[Webhook] Order ${order.id} paid for shop ${shop}`);

    // Update financial status - move from pending to paid
    // Note: This is incremental tracking, reconciliation provides accurate totals
    await metricsService.incrementDailyMetrics(shop, date, {
      paidOrders: 1,
      pendingOrders: -1, // Decrement pending since it's now paid
    });

    // Update breakdown
    await metricsService.incrementOrderBreakdown(shop, date, 'financial_status', 'paid', {
      orderCount: 1,
      revenue: parseFloat(order.total_price),
    });

    // Mark webhook as processed
    await metricsService.markWebhookProcessed(shop, webhookId, 'orders/paid');

    return c.json({ status: 'processed' });

  } catch (error) {
    console.error('[Webhook] Error processing orders/paid:', error);
    return c.json({ error: 'Processing failed' }, 500);
  }
});

/**
 * POST /webhooks/orders/cancelled
 * Handle order cancellations
 */
webhooks.post('/orders/cancelled', async (c) => {
  const shop = getShopFromHeaders(c);
  const webhookId = getWebhookId(c);
  const rawBody = await c.req.text();
  
  // Verify webhook signature
  const signature = c.req.header('X-Shopify-Hmac-Sha256');
  const isValid = await verifyWebhookSignature(rawBody, signature, c.env.SHOPIFY_API_SECRET);
  
  if (!isValid) {
    console.error('[Webhook] Invalid signature for orders/cancelled');
    return c.json({ error: 'Invalid signature' }, 401);
  }

  try {
    const metricsService = new MetricsService(c.env);
    
    // Check for duplicate webhook
    if (await metricsService.isWebhookProcessed(shop, webhookId)) {
      console.log(`[Webhook] Duplicate webhook ${webhookId}, skipping`);
      return c.json({ status: 'already_processed' });
    }

    const order: ShopifyOrder = JSON.parse(rawBody);
    const timeZone = await metricsService.getShopTimezone(shop);
    // Use ORDER PROCESSED date in shop timezone (fallback to creation date), not cancellation date
    const { date } = extractDateAndHourInTimezone(order.processed_at || order.created_at, timeZone);
    const revenue = parseFloat(order.total_price);
    
    console.log(`[Webhook] Processing cancellation for order ${order.id} (created ${date}, cancelled ${order.cancelled_at})`);

    // Update daily metrics with cancellation
    await metricsService.incrementDailyMetrics(shop, date, {
      cancelledOrders: 1,
      cancelledRevenue: revenue,
    });

    // Record cancellation details
    const cancellationDate = order.cancelled_at
      ? extractDateAndHourInTimezone(order.cancelled_at, timeZone).date
      : date;
    await metricsService.recordCancellationDetails({
      shop,
      date, // Order creation date
      cancellation_date: cancellationDate,
      order_id: String(order.id),
      amount: revenue,
      reason: order.cancel_reason || undefined,
    });

    // Log the cancellation event (use cancellation date for the event log)
    await metricsService.logEvent({
      shop,
      date: cancellationDate,
      event_type: 'order_cancelled',
      description: `Order #${order.order_number} cancelled ($${revenue.toFixed(2)}) - originally placed ${date}`,
      impact_amount: -revenue,
      metadata: JSON.stringify({ 
        order_id: order.id, 
        order_number: order.order_number, 
        original_date: date,
        reason: order.cancel_reason 
      }),
    });

    // Mark webhook as processed
    await metricsService.markWebhookProcessed(shop, webhookId, 'orders/cancelled');

    console.log(`[Webhook] Successfully processed cancellation for order ${order.id}`);
    return c.json({ status: 'processed' });

  } catch (error) {
    console.error('[Webhook] Error processing orders/cancelled:', error);
    return c.json({ error: 'Processing failed' }, 500);
  }
});

/**
 * POST /webhooks/orders/fulfilled
 * Handle order fulfillment
 */
webhooks.post('/orders/fulfilled', async (c) => {
  const shop = getShopFromHeaders(c);
  const webhookId = getWebhookId(c);
  const rawBody = await c.req.text();
  
  // Verify webhook signature
  const signature = c.req.header('X-Shopify-Hmac-Sha256');
  const isValid = await verifyWebhookSignature(rawBody, signature, c.env.SHOPIFY_API_SECRET);
  
  if (!isValid) {
    console.error('[Webhook] Invalid signature for orders/fulfilled');
    return c.json({ error: 'Invalid signature' }, 401);
  }

  try {
    const metricsService = new MetricsService(c.env);
    
    // Check for duplicate webhook
    if (await metricsService.isWebhookProcessed(shop, webhookId)) {
      console.log(`[Webhook] Duplicate webhook ${webhookId}, skipping`);
      return c.json({ status: 'already_processed' });
    }

    const order: ShopifyOrder = JSON.parse(rawBody);
    const timeZone = await metricsService.getShopTimezone(shop);
    const { date } = extractDateAndHourInTimezone(order.processed_at || order.created_at, timeZone);
    
    console.log(`[Webhook] Order ${order.id} fulfilled for shop ${shop}`);

    // Update fulfillment status
    await metricsService.incrementDailyMetrics(shop, date, {
      fulfilledOrders: 1,
      unfulfilledOrders: -1, // Decrement unfulfilled
    });

    // Mark webhook as processed
    await metricsService.markWebhookProcessed(shop, webhookId, 'orders/fulfilled');

    return c.json({ status: 'processed' });

  } catch (error) {
    console.error('[Webhook] Error processing orders/fulfilled:', error);
    return c.json({ error: 'Processing failed' }, 500);
  }
});

/**
 * POST /webhooks/refunds/create
 * Handle refund creation
 */
webhooks.post('/refunds/create', async (c) => {
  const shop = getShopFromHeaders(c);
  const webhookId = getWebhookId(c);
  const rawBody = await c.req.text();
  
  // Verify webhook signature
  const signature = c.req.header('X-Shopify-Hmac-Sha256');
  const isValid = await verifyWebhookSignature(rawBody, signature, c.env.SHOPIFY_API_SECRET);
  
  if (!isValid) {
    console.error('[Webhook] Invalid signature for refunds/create');
    return c.json({ error: 'Invalid signature' }, 401);
  }

  try {
    const metricsService = new MetricsService(c.env);
    
    // Check for duplicate webhook
    if (await metricsService.isWebhookProcessed(shop, webhookId)) {
      console.log(`[Webhook] Duplicate webhook ${webhookId}, skipping`);
      return c.json({ status: 'already_processed' });
    }

    const refund: ShopifyRefund = JSON.parse(rawBody);
    const timeZone = await metricsService.getShopTimezone(shop);
    const { date } = extractDateAndHourInTimezone(refund.created_at, timeZone);
    
    // Calculate total refund amount
    const refundAmount = refund.transactions?.reduce(
      (sum, t) => sum + parseFloat(t.amount), 
      0
    ) || 0;
    
    console.log(`[Webhook] Processing refund ${refund.id} for $${refundAmount} on ${date}`);

    // Update daily metrics with refund
    await metricsService.incrementDailyMetrics(shop, date, {
      refunds: refundAmount,
      refundCount: 1,
    });

    // Record refund details
    await metricsService.recordRefundDetails({
      shop,
      date,
      refund_id: String(refund.id),
      order_id: String(refund.order_id),
      amount: refundAmount,
      note: undefined,
    });

    // Update product refund metrics
    for (const refundLineItem of refund.refund_line_items || []) {
      const productId = refundLineItem.line_item?.product_id;
      if (productId) {
        await metricsService.incrementProductMetrics(
          shop,
          date,
          String(productId),
          refundLineItem.line_item.title || 'Unknown Product',
          refundLineItem.line_item.variant_id ? String(refundLineItem.line_item.variant_id) : 'default',
          refundLineItem.line_item.variant_title || 'Default',
          {
            unitsRefunded: refundLineItem.quantity,
            refundAmount: parseFloat(refundLineItem.subtotal),
          }
        );
      }
    }

    // Log significant refunds
    if (refundAmount > 100) {
      await metricsService.logEvent({
        shop,
        date,
        event_type: 'significant_refund',
        description: `Refund of $${refundAmount.toFixed(2)} processed`,
        impact_amount: -refundAmount,
        metadata: JSON.stringify({ refund_id: refund.id, order_id: refund.order_id }),
      });
    }

    // Mark webhook as processed
    await metricsService.markWebhookProcessed(shop, webhookId, 'refunds/create');

    console.log(`[Webhook] Successfully processed refund ${refund.id}`);
    return c.json({ status: 'processed' });

  } catch (error) {
    console.error('[Webhook] Error processing refunds/create:', error);
    return c.json({ error: 'Processing failed' }, 500);
  }
});

/**
 * POST /webhooks/customers/create
 * Handle new customer creation - update geography metrics
 */
webhooks.post('/customers/create', async (c) => {
  const shop = getShopFromHeaders(c);
  const webhookId = getWebhookId(c);
  const rawBody = await c.req.text();
  
  // Verify webhook signature
  const signature = c.req.header('X-Shopify-Hmac-Sha256');
  const isValid = await verifyWebhookSignature(rawBody, signature, c.env.SHOPIFY_API_SECRET);
  
  if (!isValid) {
    console.error('[Webhook] Invalid signature for customers/create');
    return c.json({ error: 'Invalid signature' }, 401);
  }

  try {
    const metricsService = new MetricsService(c.env);
    
    // Check for duplicate webhook
    if (await metricsService.isWebhookProcessed(shop, webhookId)) {
      console.log(`[Webhook] Duplicate webhook ${webhookId}, skipping`);
      return c.json({ status: 'already_processed' });
    }

    const customer: ShopifyCustomerFull = JSON.parse(rawBody);
    console.log(`[Webhook] Processing new customer ${customer.id} for shop ${shop}`);

    const timeZone = await metricsService.getShopTimezone(shop);
    const { date } = extractDateAndHourInTimezone(customer.created_at, timeZone);

    // Count new customer creation on their created_at date in shop timezone
    await metricsService.incrementCustomerMetrics(shop, date, {
      newCustomers: 1,
      returningCustomers: 0,
    });

    // Get country from default address
    const country = customer.default_address?.country || 'Unknown';
    const countryCode = customer.default_address?.country_code || null;

    // Update date-bucketed customer geography
    await metricsService.upsertDailyCustomerGeography(shop, date, country, countryCode, {
      customerCount: 1,
      totalSpent: parseFloat(customer.total_spent) || 0,
      totalOrders: customer.orders_count || 0,
    });

    // Mark webhook as processed
    await metricsService.markWebhookProcessed(shop, webhookId, 'customers/create');

    console.log(`[Webhook] Successfully processed new customer ${customer.id}`);
    return c.json({ status: 'processed' });

  } catch (error) {
    console.error('[Webhook] Error processing customers/create:', error);
    return c.json({ error: 'Processing failed' }, 500);
  }
});

/**
 * POST /webhooks/customers/update
 * Handle customer updates - update geography if address changed
 */
webhooks.post('/customers/update', async (c) => {
  const shop = getShopFromHeaders(c);
  const webhookId = getWebhookId(c);
  const rawBody = await c.req.text();
  
  // Verify webhook signature
  const signature = c.req.header('X-Shopify-Hmac-Sha256');
  const isValid = await verifyWebhookSignature(rawBody, signature, c.env.SHOPIFY_API_SECRET);
  
  if (!isValid) {
    console.error('[Webhook] Invalid signature for customers/update');
    return c.json({ error: 'Invalid signature' }, 401);
  }

  try {
    const metricsService = new MetricsService(c.env);
    
    const customer: ShopifyCustomerFull = JSON.parse(rawBody);
    console.log(`[Webhook] Customer ${customer.id} updated for shop ${shop}`);

    // Note: For updates, we just acknowledge. Full geography reconciliation 
    // would require tracking the previous address, which is complex.
    // Running reconciliation will rebuild the accurate totals.
    
    return c.json({ status: 'acknowledged' });

  } catch (error) {
    console.error('[Webhook] Error processing customers/update:', error);
    return c.json({ error: 'Processing failed' }, 500);
  }
});

// ============ MANDATORY COMPLIANCE (GDPR) WEBHOOKS ============

/**
 * Helper to run async work after returning 200 OK in Cloudflare Workers
 */
function runInBackground(c: any, task: Promise<void>): void {
  if (c.executionCtx && typeof c.executionCtx.waitUntil === 'function') {
    c.executionCtx.waitUntil(task);
  } else {
    task.catch((err) => console.error('[Compliance] Background task error:', err));
  }
}

/**
 * POST /webhooks/customers/data_request
 * Triggered when a customer requests to view all stored personal data.
 * Returns 200 OK immediately (no personal data in response), then compiles
 * and stores the customer's export for delivery to the store owner.
 */
webhooks.post('/customers/data_request', async (c) => {
  const rawBody = await c.req.text();
  const signature = c.req.header('X-Shopify-Hmac-Sha256');
  const isValid = await verifyWebhookSignature(rawBody, signature, c.env.SHOPIFY_API_SECRET);

  if (!isValid) {
    console.error('[Webhook] Invalid signature for customers/data_request');
    return c.json({ error: 'Invalid signature' }, 401);
  }

  let payload: ShopifyDataRequestPayload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return c.json({ error: 'Invalid JSON payload' }, 400);
  }

  const shop = payload.shop_domain || getShopFromHeaders(c);
  const webhookId = getWebhookId(c);

  const processRequest = async () => {
    try {
      const metricsService = new MetricsService(c.env);

      if (webhookId && (await metricsService.isWebhookProcessed(shop, webhookId))) {
        console.log(`[Compliance] Duplicate customers/data_request webhook ${webhookId}, skipping`);
        return;
      }

      const customerId = String(payload.customer.id);
      const email = payload.customer.email;
      const ordersRequested = Array.isArray(payload.orders_requested) ? payload.orders_requested : [];

      const exportedData = await metricsService.getCustomerDataForExport(
        shop,
        customerId,
        email,
        ordersRequested
      );

      await metricsService.recordComplianceDataRequest({
        shop,
        shopifyRequestId: String(payload.data_request?.id ?? webhookId),
        customerId,
        customerEmail: email,
        ordersRequested,
        exportedData,
      });

      if (webhookId) {
        await metricsService.markWebhookProcessed(shop, webhookId, 'customers/data_request');
      }

      console.log(
        `[Compliance] Prepared data request ${payload.data_request?.id} for shop ${shop}, customer ${customerId} (records: ${exportedData.customer_lifetime.length} lifetime, ${exportedData.refund_details.length} refunds, ${exportedData.cancellation_details.length} cancellations)`
      );
      // TODO: Deliver exportedData directly to the store owner via your configured email provider
      // within 30 days of the request.
    } catch (error) {
      console.error('[Compliance] Error processing customers/data_request:', error);
    }
  };

  runInBackground(c, processRequest());
  return c.json({ status: 'received' }, 200);
});

/**
 * POST /webhooks/customers/redact
 * Triggered when a merchant requests deletion of a customer's personal data.
 * Returns 200 OK immediately, then permanently deletes personal data from D1.
 */
webhooks.post('/customers/redact', async (c) => {
  const rawBody = await c.req.text();
  const signature = c.req.header('X-Shopify-Hmac-Sha256');
  const isValid = await verifyWebhookSignature(rawBody, signature, c.env.SHOPIFY_API_SECRET);

  if (!isValid) {
    console.error('[Webhook] Invalid signature for customers/redact');
    return c.json({ error: 'Invalid signature' }, 401);
  }

  let payload: ShopifyCustomerRedactPayload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return c.json({ error: 'Invalid JSON payload' }, 400);
  }

  const shop = payload.shop_domain || getShopFromHeaders(c);
  const webhookId = getWebhookId(c);

  const processRedact = async () => {
    try {
      const metricsService = new MetricsService(c.env);

      if (webhookId && (await metricsService.isWebhookProcessed(shop, webhookId))) {
        console.log(`[Compliance] Duplicate customers/redact webhook ${webhookId}, skipping`);
        return;
      }

      const customerId = String(payload.customer.id);
      const email = payload.customer.email;
      const ordersToRedact = Array.isArray(payload.orders_to_redact) ? payload.orders_to_redact : [];

      const result = await metricsService.redactCustomerData(
        shop,
        customerId,
        email,
        ordersToRedact
      );

      if (webhookId) {
        await metricsService.markWebhookProcessed(shop, webhookId, 'customers/redact');
      }

      console.log(
        `[Compliance] Redacted customer ${customerId} for shop ${shop} (deleted ${result.deletedCustomerRows} customer_lifetime row(s), cleared ${result.redactedRefundNotes} refund note(s))`
      );
    } catch (error) {
      console.error('[Compliance] Error processing customers/redact:', error);
    }
  };

  runInBackground(c, processRedact());
  return c.json({ status: 'received' }, 200);
});

/**
 * POST /webhooks/shop/redact
 * Triggered 48 hours after a merchant uninstalls the app.
 * Returns 200 OK immediately, then permanently deletes all data for the shop.
 */
webhooks.post('/shop/redact', async (c) => {
  const rawBody = await c.req.text();
  const signature = c.req.header('X-Shopify-Hmac-Sha256');
  const isValid = await verifyWebhookSignature(rawBody, signature, c.env.SHOPIFY_API_SECRET);

  if (!isValid) {
    console.error('[Webhook] Invalid signature for shop/redact');
    return c.json({ error: 'Invalid signature' }, 401);
  }

  let payload: ShopifyShopRedactPayload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return c.json({ error: 'Invalid JSON payload' }, 400);
  }

  const shop = payload.shop_domain || getShopFromHeaders(c);

  const processShopRedact = async () => {
    try {
      const metricsService = new MetricsService(c.env);
      await metricsService.redactShopData(shop);

      if (c.env.SHOP_TOKENS) {
        const kvStorage = new KVStorage(c.env.SHOP_TOKENS);
        await kvStorage.deleteShopToken(shop);
      }

      console.log(`[Compliance] Redacted all data for shop ${shop}`);
    } catch (error) {
      console.error('[Compliance] Error processing shop/redact:', error);
    }
  };

  runInBackground(c, processShopRedact());
  return c.json({ status: 'received' }, 200);
});

/**
 * POST /webhooks/app_subscriptions/update
 * Sync subscription status changes (created, trial -> active, plan change, cancelled, expired)
 * from Shopify App Pricing (Managed Pricing) into D1 subscriptions table.
 */
webhooks.post('/app_subscriptions/update', async (c) => {
  const rawBody = await c.req.text();
  const signature = c.req.header('X-Shopify-Hmac-Sha256');
  const isValid = await verifyWebhookSignature(rawBody, signature, c.env.SHOPIFY_API_SECRET);

  if (!isValid) {
    console.error('[Webhook] Invalid signature for app_subscriptions/update');
    return c.json({ error: 'Invalid signature' }, 401);
  }

  let payload: ShopifyAppSubscriptionUpdatePayload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return c.json({ error: 'Invalid JSON payload' }, 400);
  }

  const shop = getShopFromHeaders(c);
  const webhookId = getWebhookId(c);
  const sub = payload.app_subscription;

  if (!shop || !sub?.admin_graphql_api_id) {
    return c.json({ error: 'Missing shop or subscription details' }, 400);
  }

  try {
    const metricsService = new MetricsService(c.env);

    if (webhookId && (await metricsService.isWebhookProcessed(shop, webhookId))) {
      console.log(`[Webhook] Duplicate app_subscriptions/update ${webhookId}, skipping`);
      return c.json({ status: 'already_processed' });
    }

    const rawStatus = (sub.status || '').toUpperCase();
    let localStatus = 'pending';
    if (rawStatus === 'ACTIVE') {
      localStatus = 'active';
    } else if (rawStatus === 'CANCELLED' || rawStatus === 'DECLINED') {
      localStatus = 'cancelled';
    } else if (rawStatus === 'EXPIRED' || rawStatus === 'FROZEN') {
      localStatus = 'expired';
    }

    const now = new Date().toISOString();

    await c.env.ANALYTICS_DB.prepare(
      `INSERT INTO subscriptions (
        shop, shopify_subscription_id, plan_name, currency, status,
        billing_starts_at, cancelled_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
      ON CONFLICT(shop) DO UPDATE SET
        shopify_subscription_id = excluded.shopify_subscription_id,
        plan_name = excluded.plan_name,
        currency = excluded.currency,
        status = excluded.status,
        billing_starts_at = CASE WHEN excluded.status = 'active' THEN COALESCE(subscriptions.billing_starts_at, excluded.billing_starts_at) ELSE subscriptions.billing_starts_at END,
        cancelled_at = CASE WHEN excluded.status = 'cancelled' THEN excluded.cancelled_at ELSE NULL END,
        updated_at = datetime('now')`
    )
      .bind(
        shop,
        sub.admin_graphql_api_id,
        sub.name || 'Pro Plan',
        sub.currency || 'USD',
        localStatus,
        localStatus === 'active' ? sub.created_at || now : null,
        localStatus === 'cancelled' ? now : null
      )
      .run();

    if (webhookId) {
      await metricsService.markWebhookProcessed(shop, webhookId, 'app_subscriptions/update');
    }

    console.log(`[Webhook] Synced subscription for ${shop}: ${sub.name} -> ${localStatus}`);
    return c.json({ status: 'processed' });
  } catch (error) {
    console.error('[Webhook] Error processing app_subscriptions/update:', error);
    return c.json({ error: 'Processing failed' }, 500);
  }
});

export default webhooks;
