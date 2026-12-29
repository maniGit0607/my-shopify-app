import { Env, ShopifyOrder } from '../types';
import { MetricsService } from './metrics-service';
import { TokenExchange } from './token-exchange';
import { extractDateAndHourInTimezone } from '../utils/timezone';

export interface ReconciliationProgress {
  status: 'running' | 'completed' | 'failed';
  ordersProcessed: number;
  totalOrders: number;
  customersProcessed: number;
  totalCustomers: number;
  currentPage: number;
  startedAt: string;
  completedAt?: string;
  error?: string;
}

interface ShopifyCustomerEdge {
  node: {
    id: string;
    email: string;
    numberOfOrders: string;
    amountSpent: {
      amount: string;
      currencyCode: string;
    };
    defaultAddress: {
      country: string;
      countryCodeV2: string;
    } | null;
    createdAt: string;
  };
  cursor: string;
}

interface CustomersQueryResponse {
  data: {
    customers: {
      edges: ShopifyCustomerEdge[];
      pageInfo: {
        hasNextPage: boolean;
        endCursor: string;
      };
    };
  };
  errors?: { message: string }[];
}

interface ShopifyOrderEdge {
  node: {
    id: string;
    name: string;
    createdAt: string;
    processedAt: string | null;
    cancelledAt: string | null;
    cancelReason: string | null;
    displayFinancialStatus: string;
    displayFulfillmentStatus: string | null;
    totalPriceSet: {
      shopMoney: {
        amount: string;
        currencyCode: string;
      };
    };
    totalDiscountsSet: {
      shopMoney: {
        amount: string;
      };
    };
    totalRefundedSet: {
      shopMoney: {
        amount: string;
      };
    };
    shippingAddress: {
      country: string | null;
      countryCodeV2: string | null;
    } | null;
    customer: {
      id: string;
      email: string;
      numberOfOrders: number;
    } | null;
    lineItems: {
      edges: {
        node: {
          id: string;
          title: string;
          quantity: number;
          originalUnitPriceSet: {
            shopMoney: {
              amount: string;
            };
          };
          totalDiscountSet: {
            shopMoney: {
              amount: string;
            };
          };
          product: {
            id: string;
          } | null;
          variant: {
            id: string;
            title: string;
          } | null;
        };
      }[];
    };
    refunds: {
      id: string;
      createdAt: string;
      note: string | null;
      refundLineItems: {
        edges: {
          node: {
            lineItem: {
              id: string;
              title?: string;
              product: {
                id: string;
              } | null;
              variant?: {
                id: string;
                title?: string;
              } | null;
            };
            quantity: number;
            subtotalSet: {
              shopMoney: {
                amount: string;
              };
            };
          };
        }[];
      };
    }[];
    sourceName: string | null;
    paymentGatewayNames: string[];
  };
  cursor: string;
}

interface OrdersQueryResponse {
  data: {
    orders: {
      edges: ShopifyOrderEdge[];
      pageInfo: {
        hasNextPage: boolean;
        endCursor: string;
      };
    };
  };
  errors?: { message: string }[];
}

/**
 * Service for reconciling historical order data from Shopify
 */
export class ReconciliationService {
  private env: Env;
  private metricsService: MetricsService;

  constructor(env: Env) {
    this.env = env;
    this.metricsService = new MetricsService(env);
  }

  /**
   * Fetch total orders and customers counts upfront for accurate progress %
   */
  async fetchCounts(
    shop: string,
    accessToken: string,
    startDate: string
  ): Promise<{ totalOrders: number; totalCustomers: number }> {
    try {
      const response = await fetch(`https://${shop}/admin/api/2026-10/graphql.json`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Access-Token': accessToken,
        },
        body: JSON.stringify({
          query: `
            query GetCounts($query: String!) {
              ordersCount(query: $query) { count }
              customersCount { count }
            }
          `,
          variables: { query: `created_at:>='${startDate}'` },
        }),
      });

      if (response.ok) {
        const res = (await response.json()) as {
          data?: {
            ordersCount?: { count?: number };
            customersCount?: { count?: number };
          };
        };
        return {
          totalOrders: res.data?.ordersCount?.count ?? 0,
          totalCustomers: res.data?.customersCount?.count ?? 0,
        };
      }
    } catch (error) {
      console.warn('[Reconciliation] Failed to fetch counts:', error);
    }
    return { totalOrders: 0, totalCustomers: 0 };
  }

  /**
   * Reconcile all orders for the last 3 years
   */
  async reconcileOrders(
    shop: string,
    accessToken: string,
    onProgress?: (progress: ReconciliationProgress) => void,
    initialCounts?: { totalOrders: number; totalCustomers: number }
  ): Promise<ReconciliationProgress> {
    const progress: ReconciliationProgress = {
      status: 'running',
      ordersProcessed: 0,
      totalOrders: initialCounts?.totalOrders ?? 0,
      customersProcessed: 0,
      totalCustomers: initialCounts?.totalCustomers ?? 0,
      currentPage: 0,
      startedAt: new Date().toISOString(),
    };

    const persistStatus = async () => {
      await this.metricsService.upsertReconciliationStatus({
        shop,
        status: progress.status,
        ordersProcessed: progress.ordersProcessed,
        totalOrders: progress.totalOrders,
        customersProcessed: progress.customersProcessed,
        totalCustomers: progress.totalCustomers,
        pagesProcessed: progress.currentPage,
        startedAt: progress.startedAt,
        completedAt: progress.completedAt,
        error: progress.error,
      });
    };

    try {
      // Fetch and persist the shop's IANA timezone from Shopify
      const shopTimezone = await this.fetchAndSaveShopTimezone(shop, accessToken);

      // Calculate date 3 years ago (subtract 1 extra day to account for timezone offsets)
      const threeYearsAgo = new Date();
      threeYearsAgo.setFullYear(threeYearsAgo.getFullYear() - 3);
      threeYearsAgo.setDate(threeYearsAgo.getDate() - 1);
      const startDate = threeYearsAgo.toISOString().split('T')[0];

      if (!initialCounts) {
        const counts = await this.fetchCounts(shop, accessToken, startDate);
        progress.totalOrders = counts.totalOrders;
        progress.totalCustomers = counts.totalCustomers;
      }

      await persistStatus();
      console.log(`[Reconciliation] Starting for shop ${shop} from ${startDate} (timezone: ${shopTimezone}, orders: ${progress.totalOrders}, customers: ${progress.totalCustomers})`);

      // Clear existing metrics before rebuilding - ensures idempotency
      await this.clearExistingMetrics(shop);

      let hasNextPage = true;
      let cursor: string | null = null;
      const allOrders: ShopifyOrderEdge['node'][] = [];

      while (hasNextPage) {
        progress.currentPage++;

        // Fetch orders page
        const response = await this.fetchOrdersPage(shop, accessToken, startDate, cursor);

        if (response.errors) {
          throw new Error(response.errors[0].message);
        }

        const { edges, pageInfo } = response.data.orders;
        for (const edge of edges) {
          allOrders.push(edge.node);
        }

        hasNextPage = pageInfo.hasNextPage;
        cursor = pageInfo.endCursor;

        console.log(`[Reconciliation] Fetched page ${progress.currentPage}, orders: ${allOrders.length}`);

        // Small delay to avoid rate limits
        if (hasNextPage) {
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      }

      if (allOrders.length > progress.totalOrders) {
        progress.totalOrders = allOrders.length;
      }

      // Sort chronologically so each customer's 1st order is classified as first-time and subsequent orders as repeat
      allOrders.sort((a, b) => {
        const ta = new Date(a.processedAt || a.createdAt).getTime();
        const tb = new Date(b.processedAt || b.createdAt).getTime();
        return ta - tb;
      });

      // Aggregate all order metrics in memory, then batch-insert into D1 (avoids Worker 30s timeout)
      const statements: D1PreparedStatement[] = [];
      const db = this.env.ANALYTICS_DB;

      const dailyMap = new Map<string, any>();
      const hourlyMap = new Map<string, any>();
      const productMap = new Map<string, any>();
      const breakdownMap = new Map<string, any>();
      const customerLifetimeMap = new Map<string, any>();
      const refundList: any[] = [];
      const cancellationList: any[] = [];
      const seenCustomerIds = new Set<string>();

      for (const order of allOrders) {
        const orderTimestamp = order.processedAt || order.createdAt;
        const { date, hour } = extractDateAndHourInTimezone(orderTimestamp, shopTimezone);
        const revenue = parseFloat(order.totalPriceSet.shopMoney.amount);
        const discounts = parseFloat(order.totalDiscountsSet.shopMoney.amount);
        const hasDiscount = discounts > 0;
        const totalRefunded = parseFloat(order.totalRefundedSet?.shopMoney?.amount || '0');
        const itemsSold = order.lineItems.edges.reduce((sum, edge) => sum + edge.node.quantity, 0);

        let isNewCustomer = true;
        if (order.customer) {
          const customerId = order.customer.id.split('/').pop() || order.customer.id;
          if (seenCustomerIds.has(customerId)) {
            isNewCustomer = false;
          } else {
            seenCustomerIds.add(customerId);
            isNewCustomer = true;
          }
        }

        const isCancelled = order.cancelledAt !== null;
        const financialStatus = order.displayFinancialStatus?.toLowerCase() || 'pending';
        const isPaid = financialStatus === 'paid' || financialStatus === 'partially_paid';
        const isPending = financialStatus === 'pending' || financialStatus === 'authorized';
        const isRefunded = financialStatus === 'refunded';
        const isPartiallyRefunded = financialStatus === 'partially_refunded';

        const fulfillmentStatus = order.displayFulfillmentStatus?.toLowerCase() || 'unfulfilled';
        const isFulfilled = fulfillmentStatus === 'fulfilled';
        const isUnfulfilled = fulfillmentStatus === 'unfulfilled' || fulfillmentStatus === null;
        const isPartiallyFulfilled = fulfillmentStatus === 'partially_fulfilled' || fulfillmentStatus === 'partial';

        // 1. Daily metrics
        const dm = dailyMap.get(date) || {
          date,
          total_revenue: 0,
          total_orders: 0,
          new_customer_orders: 0,
          returning_customer_orders: 0,
          new_customer_revenue: 0,
          returning_customer_revenue: 0,
          total_items_sold: 0,
          total_discounts: 0,
          orders_with_discount: 0,
          total_refunds: 0,
          refund_count: 0,
          cancelled_orders: 0,
          cancelled_revenue: 0,
          paid_orders: 0,
          pending_orders: 0,
          refunded_orders: 0,
          partially_refunded_orders: 0,
          fulfilled_orders: 0,
          unfulfilled_orders: 0,
          partially_fulfilled_orders: 0,
        };
        dm.total_revenue += revenue;
        dm.total_orders += 1;
        dm.new_customer_orders += isNewCustomer ? 1 : 0;
        dm.returning_customer_orders += isNewCustomer ? 0 : 1;
        dm.new_customer_revenue += isNewCustomer ? revenue : 0;
        dm.returning_customer_revenue += isNewCustomer ? 0 : revenue;
        dm.total_items_sold += itemsSold;
        dm.total_discounts += discounts;
        dm.orders_with_discount += hasDiscount ? 1 : 0;
        dm.cancelled_orders += isCancelled ? 1 : 0;
        dm.cancelled_revenue += isCancelled ? revenue : 0;
        dm.total_refunds += totalRefunded;
        dm.refund_count += order.refunds?.length || 0;
        dm.paid_orders += isPaid && !isCancelled ? 1 : 0;
        dm.pending_orders += isPending && !isCancelled ? 1 : 0;
        dm.refunded_orders += isRefunded ? 1 : 0;
        dm.partially_refunded_orders += isPartiallyRefunded ? 1 : 0;
        dm.fulfilled_orders += isFulfilled && !isCancelled ? 1 : 0;
        dm.unfulfilled_orders += isUnfulfilled && !isCancelled ? 1 : 0;
        dm.partially_fulfilled_orders += isPartiallyFulfilled && !isCancelled ? 1 : 0;
        dailyMap.set(date, dm);

        // 2. Hourly metrics
        const hKey = `${date}__${hour}`;
        const hm = hourlyMap.get(hKey) || { date, hour, order_count: 0, revenue: 0, items_sold: 0 };
        hm.order_count += 1;
        hm.revenue += revenue;
        hm.items_sold += itemsSold;
        hourlyMap.set(hKey, hm);

        // 3. Product metrics
        for (const lineItem of order.lineItems.edges) {
          const item = lineItem.node;
          const productId = item.product?.id?.split('/').pop() || 'unknown';
          const variantId = item.variant?.id?.split('/').pop() || 'default';
          const pKey = `${date}__${productId}__${variantId}`;
          const pm = productMap.get(pKey) || {
            date,
            product_id: productId,
            product_title: item.title,
            variant_id: variantId,
            variant_title: item.variant?.title || 'Default',
            units_sold: 0,
            revenue: 0,
            discount_amount: 0,
            units_refunded: 0,
            refund_amount: 0,
          };
          if (!pm.product_title && item.title) pm.product_title = item.title;
          pm.units_sold += item.quantity;
          pm.revenue += parseFloat(item.originalUnitPriceSet.shopMoney.amount) * item.quantity;
          pm.discount_amount += parseFloat(item.totalDiscountSet.shopMoney.amount);
          productMap.set(pKey, pm);
        }

        // 4. Refunds
        if (order.refunds && order.refunds.length > 0) {
          for (const refund of order.refunds) {
            const { date: refundDate } = extractDateAndHourInTimezone(refund.createdAt, shopTimezone);
            const refundId = refund.id.split('/').pop() || refund.id;
            const orderId = order.id.split('/').pop() || order.id;

            let refundAmount = 0;
            for (const refundLineItem of refund.refundLineItems?.edges || []) {
              const rli = refundLineItem.node;
              const subAmt = parseFloat(rli.subtotalSet?.shopMoney?.amount || '0');
              refundAmount += subAmt;

              const productId = rli.lineItem?.product?.id?.split('/').pop() || 'unknown';
              if (productId !== 'unknown') {
                const variantId = rli.lineItem?.variant?.id?.split('/').pop() || 'default';
                const pKey = `${date}__${productId}__${variantId}`;
                const existingPm = productMap.get(pKey) ||
                  Array.from(productMap.values()).find(
                    (p) => p.date === date && p.product_id === productId
                  );
                const pm = productMap.get(pKey) || {
                  date,
                  product_id: productId,
                  product_title: rli.lineItem?.title || existingPm?.product_title || 'Unknown Product',
                  variant_id: variantId,
                  variant_title: rli.lineItem?.variant?.title || existingPm?.variant_title || 'Default',
                  units_sold: 0,
                  revenue: 0,
                  discount_amount: 0,
                  units_refunded: 0,
                  refund_amount: 0,
                };
                if (!pm.product_title) {
                  pm.product_title = rli.lineItem?.title || existingPm?.product_title || 'Unknown Product';
                }
                pm.units_refunded += rli.quantity;
                pm.refund_amount += subAmt;
                productMap.set(pKey, pm);
              }
            }

            refundList.push({
              date: refundDate,
              refund_id: refundId,
              order_id: orderId,
              amount: refundAmount,
              note: refund.note || null,
            });
          }
        }

        // 5. Cancellations
        if (isCancelled && order.cancelledAt) {
          const { date: cancellationDate } = extractDateAndHourInTimezone(order.cancelledAt, shopTimezone);
          const orderId = order.id.split('/').pop() || order.id;
          cancellationList.push({
            date,
            cancellation_date: cancellationDate,
            order_id: orderId,
            amount: revenue,
            reason: order.cancelReason || null,
          });
        }

        // 6. Customer lifetime
        if (order.customer) {
          const customerId = order.customer.id.split('/').pop() || order.customer.id;
          const cl = customerLifetimeMap.get(customerId) || {
            customer_id: customerId,
            email: order.customer.email || null,
            first_order_date: date,
            last_order_date: date,
            total_orders: 0,
            total_spent: 0,
            total_refunded: 0,
          };
          if (order.customer.email) cl.email = order.customer.email;
          cl.last_order_date = date;
          cl.total_orders += 1;
          cl.total_spent += revenue;
          cl.total_refunded += totalRefunded;
          customerLifetimeMap.set(customerId, cl);
        }

        // 7. Order breakdowns
        const breakdowns: [string, string][] = [
          ['channel', order.sourceName || 'unknown'],
          ['payment_method', order.paymentGatewayNames?.[0] || 'unknown'],
          ['fulfillment_status', fulfillmentStatus],
          ['financial_status', financialStatus],
          ['discount', hasDiscount ? 'with_discount' : 'without_discount'],
          ['country', order.shippingAddress?.country || 'Unknown'],
        ];
        for (const [bType, bVal] of breakdowns) {
          const bKey = `${date}__${bType}__${bVal}`;
          const bm = breakdownMap.get(bKey) || { date, type: bType, value: bVal, order_count: 0, revenue: 0 };
          bm.order_count += 1;
          bm.revenue += revenue;
          breakdownMap.set(bKey, bm);
        }

        progress.ordersProcessed++;
      }

      for (const dm of dailyMap.values()) {
        const aov = dm.total_orders > 0 ? dm.total_revenue / dm.total_orders : 0;
        statements.push(
          db.prepare(`
            INSERT INTO daily_metrics (
              shop, date, total_revenue, total_orders, average_order_value,
              new_customer_orders, returning_customer_orders, new_customer_revenue,
              returning_customer_revenue, total_items_sold, total_discounts,
              orders_with_discount, total_refunds, refund_count, cancelled_orders,
              cancelled_revenue, paid_orders, pending_orders, refunded_orders,
              partially_refunded_orders, fulfilled_orders, unfulfilled_orders,
              partially_fulfilled_orders
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(
            shop, dm.date, dm.total_revenue, dm.total_orders, aov,
            dm.new_customer_orders, dm.returning_customer_orders, dm.new_customer_revenue,
            dm.returning_customer_revenue, dm.total_items_sold, dm.total_discounts,
            dm.orders_with_discount, dm.total_refunds, dm.refund_count, dm.cancelled_orders,
            dm.cancelled_revenue, dm.paid_orders, dm.pending_orders, dm.refunded_orders,
            dm.partially_refunded_orders, dm.fulfilled_orders, dm.unfulfilled_orders,
            dm.partially_fulfilled_orders
          )
        );
      }

      for (const hm of hourlyMap.values()) {
        statements.push(
          db.prepare(`
            INSERT INTO hourly_order_metrics (shop, date, hour, order_count, revenue, items_sold)
            VALUES (?, ?, ?, ?, ?, ?)
          `).bind(shop, hm.date, hm.hour, hm.order_count, hm.revenue, hm.items_sold)
        );
      }

      for (const pm of productMap.values()) {
        statements.push(
          db.prepare(`
            INSERT INTO daily_product_metrics (
              shop, date, product_id, product_title, variant_id, variant_title,
              units_sold, revenue, discount_amount, units_refunded, refund_amount
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(
            shop, pm.date, pm.product_id, pm.product_title, pm.variant_id, pm.variant_title,
            pm.units_sold, pm.revenue, pm.discount_amount, pm.units_refunded, pm.refund_amount
          )
        );
      }

      for (const rf of refundList) {
        statements.push(
          db.prepare(`
            INSERT OR REPLACE INTO refund_details (shop, date, refund_id, order_id, amount, reason, note)
            VALUES (?, ?, ?, ?, ?, NULL, ?)
          `).bind(shop, rf.date, rf.refund_id, rf.order_id, rf.amount, rf.note)
        );
      }

      for (const cn of cancellationList) {
        statements.push(
          db.prepare(`
            INSERT OR REPLACE INTO cancellation_details (shop, date, cancellation_date, order_id, amount, reason)
            VALUES (?, ?, ?, ?, ?, ?)
          `).bind(shop, cn.date, cn.cancellation_date, cn.order_id, cn.amount, cn.reason)
        );
      }

      for (const cl of customerLifetimeMap.values()) {
        const aov = cl.total_orders > 0 ? cl.total_spent / cl.total_orders : 0;
        const isRepeat = cl.total_orders > 1 ? 1 : 0;
        statements.push(
          db.prepare(`
            INSERT INTO customer_lifetime (
              shop, customer_id, email, first_order_date, last_order_date,
              total_orders, total_spent, total_refunded, average_order_value, is_repeat_customer
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(
            shop, cl.customer_id, cl.email, cl.first_order_date, cl.last_order_date,
            cl.total_orders, cl.total_spent, cl.total_refunded, aov, isRepeat
          )
        );
      }

      for (const bm of breakdownMap.values()) {
        statements.push(
          db.prepare(`
            INSERT INTO daily_order_breakdown (shop, date, breakdown_type, breakdown_value, order_count, revenue)
            VALUES (?, ?, ?, ?, ?, ?)
          `).bind(shop, bm.date, bm.type, bm.value, bm.order_count, bm.revenue)
        );
      }

      for (let i = 0; i < statements.length; i += 50) {
        await db.batch(statements.slice(i, i + 50));
      }

      await persistStatus();
      if (onProgress) onProgress({ ...progress });

      console.log(`[Reconciliation] Orders completed (${statements.length} batched SQL statements). Starting customer reconciliation...`);

      // Now reconcile customers in memory and batch-insert
      let customerHasNextPage = true;
      let customerCursor: string | null = null;
      const dailyCustomerMap = new Map<string, number>();
      const dailyGeoMap = new Map<string, any>();

      while (customerHasNextPage) {
        const customerResponse = await this.fetchCustomersPage(shop, accessToken, customerCursor);
        
        if (customerResponse.errors) {
          console.error('[Reconciliation] Customer fetch error:', customerResponse.errors[0].message);
          break;
        }

        if (!customerResponse.data?.customers?.edges) {
          console.error('[Reconciliation] Invalid customer response structure:', JSON.stringify(customerResponse));
          break;
        }

        const { edges, pageInfo } = customerResponse.data.customers;
        
        for (const edge of edges) {
          const customer = edge.node;
          const country = customer.defaultAddress?.country || 'Unknown';
          const countryCode = customer.defaultAddress?.countryCodeV2 || null;
          const totalSpent = parseFloat(customer.amountSpent?.amount || '0') || 0;
          const ordersCount = parseInt(customer.numberOfOrders) || 0;
          const { date } = extractDateAndHourInTimezone(customer.createdAt, shopTimezone);

          dailyCustomerMap.set(date, (dailyCustomerMap.get(date) || 0) + 1);

          const gKey = `${date}__${country}`;
          const gm = dailyGeoMap.get(gKey) || {
            date,
            country,
            country_code: countryCode,
            customer_count: 0,
            total_spent: 0,
            total_orders: 0,
          };
          gm.customer_count += 1;
          gm.total_spent += totalSpent;
          gm.total_orders += ordersCount;
          if (!gm.country_code && countryCode) gm.country_code = countryCode;
          dailyGeoMap.set(gKey, gm);

          progress.customersProcessed++;
        }

        customerHasNextPage = pageInfo.hasNextPage;
        customerCursor = pageInfo.endCursor;

        console.log(`[Reconciliation] Processed customers: ${progress.customersProcessed}`);
        
        if (customerHasNextPage) {
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      }

      const customerStatements: D1PreparedStatement[] = [];
      for (const [date, newCount] of dailyCustomerMap.entries()) {
        customerStatements.push(
          db.prepare(`
            INSERT INTO daily_customer_metrics (shop, date, new_customers, returning_customers, total_customers)
            VALUES (?, ?, ?, 0, ?)
          `).bind(shop, date, newCount, newCount)
        );
      }

      for (const gm of dailyGeoMap.values()) {
        customerStatements.push(
          db.prepare(`
            INSERT INTO daily_customer_geography (
              shop, date, country, country_code, customer_count, total_spent, total_orders
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
          `).bind(shop, gm.date, gm.country, gm.country_code, gm.customer_count, gm.total_spent, gm.total_orders)
        );
      }

      for (let i = 0; i < customerStatements.length; i += 50) {
        await db.batch(customerStatements.slice(i, i + 50));
      }

      progress.status = 'completed';
      progress.completedAt = new Date().toISOString();
      progress.totalOrders = progress.ordersProcessed;
      if (progress.customersProcessed > progress.totalCustomers) {
        progress.totalCustomers = progress.customersProcessed;
      }
      await persistStatus();

      console.log(`[Reconciliation] Completed! Orders: ${progress.ordersProcessed}, Customers: ${progress.customersProcessed}`);

      return progress;

    } catch (error) {
      progress.status = 'failed';
      progress.error = error instanceof Error ? error.message : 'Unknown error';
      progress.completedAt = new Date().toISOString();
      await persistStatus();
      
      console.error('[Reconciliation] Failed:', error);
      
      return progress;
    }
  }

  /**
   * Clear all existing metrics for a shop before reconciliation
   * This ensures idempotency - running reconciliation multiple times produces the same result
   */
  private async clearExistingMetrics(shop: string): Promise<void> {
    console.log(`[Reconciliation] Clearing existing metrics for shop: ${shop}`);
    
    const db = this.env.ANALYTICS_DB;
    
    // Clear all metric tables for this shop
    await db.prepare('DELETE FROM daily_metrics WHERE shop = ?').bind(shop).run();
    await db.prepare('DELETE FROM daily_product_metrics WHERE shop = ?').bind(shop).run();
    await db.prepare('DELETE FROM daily_customer_metrics WHERE shop = ?').bind(shop).run();
    await db.prepare('DELETE FROM daily_order_breakdown WHERE shop = ?').bind(shop).run();
    await db.prepare('DELETE FROM hourly_order_metrics WHERE shop = ?').bind(shop).run();
    await db.prepare('DELETE FROM customer_lifetime WHERE shop = ?').bind(shop).run();
    await db.prepare('DELETE FROM refund_details WHERE shop = ?').bind(shop).run();
    await db.prepare('DELETE FROM cancellation_details WHERE shop = ?').bind(shop).run();
    await db.prepare('DELETE FROM shop_events WHERE shop = ?').bind(shop).run();
    try {
      await db.prepare('DELETE FROM daily_customer_geography WHERE shop = ?').bind(shop).run();
    } catch {
      // Ignore if migration hasn't run yet
    }
    
    console.log(`[Reconciliation] Cleared all existing metrics for shop: ${shop}`);
  }

  /**
   * Fetch a page of orders from Shopify GraphQL API
   */
  private async fetchOrdersPage(
    shop: string,
    accessToken: string,
    startDate: string,
    cursor: string | null
  ): Promise<OrdersQueryResponse> {
    const query = `
      query GetOrders($cursor: String, $query: String!) {
        orders(first: 100, after: $cursor, query: $query) {
          edges {
            node {
              id
              name
              createdAt
              processedAt
              cancelledAt
              cancelReason
              displayFinancialStatus
              displayFulfillmentStatus
              totalPriceSet {
                shopMoney {
                  amount
                  currencyCode
                }
              }
              totalDiscountsSet {
                shopMoney {
                  amount
                }
              }
              totalRefundedSet {
                shopMoney {
                  amount
                }
              }
              shippingAddress {
                country
                countryCodeV2
              }
              customer {
                id
                email
                numberOfOrders
              }
              lineItems(first: 50) {
                edges {
                  node {
                    id
                    title
                    quantity
                    originalUnitPriceSet {
                      shopMoney {
                        amount
                      }
                    }
                    totalDiscountSet {
                      shopMoney {
                        amount
                      }
                    }
                    product {
                      id
                    }
                    variant {
                      id
                      title
                    }
                  }
                }
              }
              refunds {
                id
                createdAt
                note
                refundLineItems(first: 50) {
                  edges {
                    node {
                      lineItem {
                        id
                        title
                        product {
                          id
                        }
                        variant {
                          id
                          title
                        }
                      }
                      quantity
                      subtotalSet {
                        shopMoney {
                          amount
                        }
                      }
                    }
                  }
                }
              }
              sourceName
              paymentGatewayNames
            }
            cursor
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    `;

    const response = await fetch(`https://${shop}/admin/api/2026-10/graphql.json`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': accessToken,
      },
      body: JSON.stringify({
        query,
        variables: {
          cursor,
          query: `created_at:>='${startDate}'`,
        },
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Shopify API error: ${response.status} - ${errorText}`);
    }

    return await response.json();
  }

  /**
   * Fetch shop's IANA timezone from Shopify and save it to D1
   */
  private async fetchAndSaveShopTimezone(shop: string, accessToken: string): Promise<string> {
    try {
      const response = await fetch(`https://${shop}/admin/api/2026-10/graphql.json`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Access-Token': accessToken,
        },
        body: JSON.stringify({
          query: 'query { shop { ianaTimezone } }',
        }),
      });

      if (response.ok) {
        const result = (await response.json()) as { data?: { shop?: { ianaTimezone?: string } } };
        const tz = result.data?.shop?.ianaTimezone;
        if (tz) {
          await this.metricsService.setShopTimezone(shop, tz);
          return tz;
        }
      }
    } catch (error) {
      console.warn('[Reconciliation] Failed to fetch shop timezone:', error);
    }

    return await this.metricsService.getShopTimezone(shop);
  }

  /**
   * Process a single order and update metrics in the shop's timezone
   */
  private async processOrder(
    shop: string,
    order: ShopifyOrderEdge['node'],
    timeZone: string = 'UTC',
    seenCustomerIds?: Set<string>
  ): Promise<void> {
    const orderTimestamp = order.processedAt || order.createdAt;
    const { date, hour } = extractDateAndHourInTimezone(orderTimestamp, timeZone);
    const revenue = parseFloat(order.totalPriceSet.shopMoney.amount);
    const discounts = parseFloat(order.totalDiscountsSet.shopMoney.amount);
    const hasDiscount = discounts > 0;
    const totalRefunded = parseFloat(order.totalRefundedSet?.shopMoney?.amount || '0');
    
    // Calculate items sold
    const itemsSold = order.lineItems.edges.reduce(
      (sum, edge) => sum + edge.node.quantity,
      0
    );

    // Determine if first-time or repeat order chronologically per customer
    let isNewCustomer = true;
    if (order.customer) {
      const customerId = order.customer.id.split('/').pop() || order.customer.id;
      if (seenCustomerIds) {
        if (seenCustomerIds.has(customerId)) {
          isNewCustomer = false;
        } else {
          seenCustomerIds.add(customerId);
          isNewCustomer = true;
        }
      } else {
        isNewCustomer = order.customer.numberOfOrders <= 1;
      }
    }

    // Check if order was cancelled
    const isCancelled = order.cancelledAt !== null;

    // Parse financial status
    const financialStatus = order.displayFinancialStatus?.toLowerCase() || 'pending';
    const isPaid = financialStatus === 'paid' || financialStatus === 'partially_paid';
    const isPending = financialStatus === 'pending' || financialStatus === 'authorized';
    const isRefunded = financialStatus === 'refunded';
    const isPartiallyRefunded = financialStatus === 'partially_refunded';

    // Parse fulfillment status
    const fulfillmentStatus = order.displayFulfillmentStatus?.toLowerCase() || 'unfulfilled';
    const isFulfilled = fulfillmentStatus === 'fulfilled';
    const isUnfulfilled = fulfillmentStatus === 'unfulfilled' || fulfillmentStatus === null;
    const isPartiallyFulfilled = fulfillmentStatus === 'partially_fulfilled' || fulfillmentStatus === 'partial';

    // Update daily metrics
    // Always add to gross revenue (even if cancelled) - net revenue is calculated as:
    // net = gross - cancelledRevenue - refunds
    await this.metricsService.incrementDailyMetrics(shop, date, {
      revenue: revenue,  // Always add to gross
      orders: 1,
      newCustomerOrders: isNewCustomer ? 1 : 0,
      returningCustomerOrders: isNewCustomer ? 0 : 1,
      newCustomerRevenue: isNewCustomer ? revenue : 0,
      returningCustomerRevenue: isNewCustomer ? 0 : revenue,
      itemsSold,
      discounts,
      ordersWithDiscount: hasDiscount ? 1 : 0,
      cancelledOrders: isCancelled ? 1 : 0,
      cancelledRevenue: isCancelled ? revenue : 0,
      refunds: totalRefunded,
      refundCount: order.refunds?.length || 0,
      // Financial status
      paidOrders: isPaid && !isCancelled ? 1 : 0,
      pendingOrders: isPending && !isCancelled ? 1 : 0,
      refundedOrders: isRefunded ? 1 : 0,
      partiallyRefundedOrders: isPartiallyRefunded ? 1 : 0,
      // Fulfillment status
      fulfilledOrders: isFulfilled && !isCancelled ? 1 : 0,
      unfulfilledOrders: isUnfulfilled && !isCancelled ? 1 : 0,
      partiallyFulfilledOrders: isPartiallyFulfilled && !isCancelled ? 1 : 0,
    });

    // Update hourly metrics
    await this.metricsService.incrementHourlyMetrics(shop, date, hour, {
      orderCount: 1,
      revenue,
      itemsSold,
    });

    // Update product metrics
    for (const lineItem of order.lineItems.edges) {
      const item = lineItem.node;
      const productId = item.product?.id?.split('/').pop() || 'unknown';
      const variantId = item.variant?.id?.split('/').pop() || 'default';
      
      await this.metricsService.incrementProductMetrics(
        shop,
        date,
        productId,
        item.title,
        variantId,
        item.variant?.title || 'Default',
        {
          unitsSold: item.quantity,
          revenue: parseFloat(item.originalUnitPriceSet.shopMoney.amount) * item.quantity,
          discountAmount: parseFloat(item.totalDiscountSet.shopMoney.amount),
        }
      );
    }

    // Process refunds and update product refund metrics
    if (order.refunds && order.refunds.length > 0) {
      for (const refund of order.refunds) {
        const { date: refundDate } = extractDateAndHourInTimezone(refund.createdAt, timeZone);
        const refundId = refund.id.split('/').pop() || refund.id;
        const orderId = order.id.split('/').pop() || order.id;
        
        // Calculate refund amount from line items
        let refundAmount = 0;
        for (const refundLineItem of refund.refundLineItems?.edges || []) {
          const rli = refundLineItem.node;
          refundAmount += parseFloat(rli.subtotalSet?.shopMoney?.amount || '0');
          
          // Update product refund metrics
          const productId = rli.lineItem?.product?.id?.split('/').pop() || 'unknown';
          if (productId !== 'unknown') {
            await this.metricsService.incrementProductMetrics(
              shop,
              date, // Use order date for product metrics
              productId,
              '', // Title not available in refund
              'default',
              'Default',
              {
                unitsRefunded: rli.quantity,
                refundAmount: parseFloat(rli.subtotalSet?.shopMoney?.amount || '0'),
              }
            );
          }
        }

        // Record refund details
        await this.metricsService.recordRefundDetails({
          shop,
          date: refundDate,
          refund_id: refundId,
          order_id: orderId,
          amount: refundAmount,
          reason: undefined, // Reason not in basic refund data
          note: refund.note || undefined,
        });
      }
    }

    // Record cancellation details if cancelled
    if (isCancelled && order.cancelledAt) {
      const { date: cancellationDate } = extractDateAndHourInTimezone(order.cancelledAt, timeZone);
      const orderId = order.id.split('/').pop() || order.id;
      
      await this.metricsService.recordCancellationDetails({
        shop,
        date, // Order creation date
        cancellation_date: cancellationDate,
        order_id: orderId,
        amount: revenue,
        reason: order.cancelReason || undefined,
      });
    }

    // Update customer lifetime value
    if (order.customer) {
      const customerId = order.customer.id.split('/').pop() || order.customer.id;
      await this.metricsService.upsertCustomerLifetime(shop, customerId, {
        email: order.customer.email,
        orderDate: date,
        orderAmount: revenue,
        refundAmount: totalRefunded,
      });
    }

    // Update order breakdown metrics
    // Channel breakdown
    const channel = order.sourceName || 'unknown';
    await this.metricsService.incrementOrderBreakdown(shop, date, 'channel', channel, {
      orderCount: 1,
      revenue,
    });

    // Payment method breakdown
    const paymentMethod = order.paymentGatewayNames?.[0] || 'unknown';
    await this.metricsService.incrementOrderBreakdown(shop, date, 'payment_method', paymentMethod, {
      orderCount: 1,
      revenue,
    });

    // Fulfillment status breakdown
    await this.metricsService.incrementOrderBreakdown(shop, date, 'fulfillment_status', fulfillmentStatus, {
      orderCount: 1,
      revenue,
    });

    // Financial status breakdown
    await this.metricsService.incrementOrderBreakdown(shop, date, 'financial_status', financialStatus, {
      orderCount: 1,
      revenue,
    });

    // Discount breakdown
    const discountStatus = hasDiscount ? 'with_discount' : 'without_discount';
    await this.metricsService.incrementOrderBreakdown(shop, date, 'discount', discountStatus, {
      orderCount: 1,
      revenue,
    });

    // Country breakdown (based on shipping address)
    const shippingCountry = order.shippingAddress?.country || 'Unknown';
    await this.metricsService.incrementOrderBreakdown(shop, date, 'country', shippingCountry, {
      orderCount: 1,
      revenue,
    });
  }

  /**
   * Fetch a page of customers from Shopify GraphQL API
   */
  private async fetchCustomersPage(
    shop: string,
    accessToken: string,
    cursor: string | null
  ): Promise<CustomersQueryResponse> {
    const query = `
      query GetCustomers($cursor: String) {
        customers(first: 250, after: $cursor) {
          edges {
            node {
              id
              email
              numberOfOrders
              amountSpent {
                amount
                currencyCode
              }
              defaultAddress {
                country
                countryCodeV2
              }
              createdAt
            }
            cursor
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    `;

    const response = await fetch(`https://${shop}/admin/api/2026-10/graphql.json`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': accessToken,
      },
      body: JSON.stringify({
        query,
        variables: { cursor },
      }),
    });

    if (!response.ok) {
      throw new Error(`GraphQL request failed: ${response.status}`);
    }

    return response.json();
  }

  /**
   * Process a single customer:
   * - Track daily new customers created (for Customer Growth)
   * - Aggregate customer geography (all-time & date-bucketed)
   */
  private async processCustomer(
    shop: string,
    customer: ShopifyCustomerEdge['node'],
    timeZone: string = 'UTC'
  ): Promise<void> {
    const country = customer.defaultAddress?.country || 'Unknown';
    const countryCode = customer.defaultAddress?.countryCodeV2 || null;
    const totalSpent = parseFloat(customer.amountSpent?.amount || '0') || 0;
    const ordersCount = parseInt(customer.numberOfOrders) || 0;
    const { date } = extractDateAndHourInTimezone(customer.createdAt, timeZone);

    // Count customer creation on their createdAt date in shop timezone
    await this.metricsService.incrementCustomerMetrics(shop, date, {
      newCustomers: 1,
      returningCustomers: 0,
    });

    // Aggregate into date-bucketed customer geography
    await this.metricsService.upsertDailyCustomerGeography(shop, date, country, countryCode, {
      customerCount: 1,
      totalSpent,
      totalOrders: ordersCount,
    });
  }
}
