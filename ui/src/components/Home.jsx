import { useState, useCallback, useEffect, useRef } from "react";
import {
  Page,
  Layout,
  Tabs,
  Card,
  InlineStack,
  BlockStack,
  Text,
  Button,
  Banner,
  ProgressBar,
} from "@shopify/polaris";
import { TitleBar } from "@shopify/app-bridge-react";
import OrdersReportContent from "./reportContent/OrderReportContent";
import ProductReportContent from "./reportContent/ProductReportContent";
import CustomerReportContent from "./reportContent/CustomerReportContent";
import SalesInsightsContent from "./reportContent/SalesInsightsContent";
import FeedbackContent from "./reportContent/FeedbackContent";
import { useAuthenticatedFetch } from "../hooks/useAuthenticatedFetch";

export default function Home() {
    const authenticatedFetch = useAuthenticatedFetch();
    const BACKEND_URL = import.meta.env.VITE_BACKEND_URL || 'http://localhost:8787';

    // Tab handling
    const [selectedTab, setSelectedTab] = useState(0);
    const handleTabChange = useCallback((selectedTabIndex) => setSelectedTab(selectedTabIndex), []);

    // Reconciliation state
    const [reconciling, setReconciling] = useState(false);
    const [reconcileProgress, setReconcileProgress] = useState({
      percent: 0,
      ordersProcessed: 0,
      totalOrders: 0,
      customersProcessed: 0,
      totalCustomers: 0,
    });
    const [reconcileResult, setReconcileResult] = useState(null);
    const [reconcileError, setReconcileError] = useState(null);
    const [reconcileVersion, setReconcileVersion] = useState(0);
    const pollTimerRef = useRef(null);

  
    const tabs = [
      {
        id: 'Insights',
        content: '📊 Sales & Growth',
        accessibilityLabel: 'Sales and Growth Insights',
        panelID: 'sales-insights-content',
      },
      {
        id: 'Orders',
        content: 'Orders Reports',
        accessibilityLabel: 'Orders Reports',
        panelID: 'orders-report-content',
      },
      {
        id: 'Customers',
        content: 'Customers Reports',
        accessibilityLabel: 'Customers Reports',
        panelID: 'customers-report-content',
      },
      {
        id: 'Products',
        content: 'Products Reports',
        accessibilityLabel: 'Products Reports',
        panelID: 'products-report-content',
      },
      {
        id: 'Feedback',
        content: '💬 Feedback',
        accessibilityLabel: 'Feedback and Support',
        panelID: 'feedback-content',
      },
    ];

    // Render tab content with key to force remount on tab change or after reconciliation
    const renderTabContent = () => {
      if (reconciling) {
        return (
          <div style={{ padding: '48px 16px' }}>
            <BlockStack align="center" gap="300">
              <div style={{ maxWidth: '360px', width: '100%', margin: '0 auto' }}>
                <BlockStack gap="200">
                  <InlineStack align="space-between">
                    <Text variant="bodySm" tone="subdued">Reconciliation in progress...</Text>
                    <Text variant="bodySm" fontWeight="semibold">{reconcileProgress.percent}%</Text>
                  </InlineStack>
                  <ProgressBar progress={reconcileProgress.percent} size="small" tone="primary" />
                </BlockStack>
              </div>
              <Text tone="subdued" alignment="center">
                Reports will refresh automatically once complete.
              </Text>
            </BlockStack>
          </div>
        );
      }

      switch (selectedTab) {
        case 0:
          return <SalesInsightsContent key={`sales-insights-${reconcileVersion}`} />;
        case 1:
          return <OrdersReportContent key={`orders-report-${reconcileVersion}`} />;
        case 2:
          return <CustomerReportContent key={`customers-report-${reconcileVersion}`} />;
        case 3:
          return <ProductReportContent key={`products-report-${reconcileVersion}`} />;
        case 4:
          return <FeedbackContent key={`feedback-${reconcileVersion}`} />;
        default:
          return <SalesInsightsContent key={`sales-insights-${reconcileVersion}`} />;
      }
    };

    const clearPollTimer = useCallback(() => {
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    }, []);

    const getPollIntervalMs = (data) => {
      const totalItems = (data?.totalOrders || 0) + (data?.totalCustomers || 0);
      return totalItems > 100 ? 45000 : 10000;
    };

    const pollReconcileStatus = useCallback(async () => {
      try {
        const response = await authenticatedFetch(`${BACKEND_URL}/api/reconcile/status`);
        const data = await response.json();

        if (!response.ok) {
          throw new Error(data.error || 'Failed to check reconciliation status');
        }

        if (data.status === 'running') {
          setReconciling(true);
          setReconcileProgress({
            percent: data.percent ?? 0,
            ordersProcessed: data.ordersProcessed ?? 0,
            totalOrders: data.totalOrders ?? 0,
            customersProcessed: data.customersProcessed ?? 0,
            totalCustomers: data.totalCustomers ?? 0,
          });
          clearPollTimer();
          pollTimerRef.current = setTimeout(pollReconcileStatus, getPollIntervalMs(data));
          return;
        }

        if (data.status === 'completed') {
          setReconciling(false);
          setReconcileProgress({
            percent: 100,
            ordersProcessed: data.ordersProcessed ?? 0,
            totalOrders: data.totalOrders ?? 0,
            customersProcessed: data.customersProcessed ?? 0,
            totalCustomers: data.totalCustomers ?? 0,
          });
          setReconcileResult(data);
          setReconcileVersion(v => v + 1);
          return;
        }

        if (data.status === 'failed') {
          setReconciling(false);
          setReconcileError(data.error || 'Reconciliation failed');
          return;
        }

        setReconciling(false);
      } catch (err) {
        console.error('[Reconciliation] Status poll error:', err);
        setReconciling(false);
        setReconcileError(err.message || 'Failed to check reconciliation status');
      }
    }, [authenticatedFetch, BACKEND_URL, clearPollTimer]);

    // Resume polling if a background reconciliation is already running when opening the app
    useEffect(() => {
      let active = true;
      (async () => {
        try {
          const res = await authenticatedFetch(`${BACKEND_URL}/api/reconcile/status`);
          if (!res.ok || !active) return;
          const data = await res.json();
          if (data.status === 'running' && active) {
            setReconciling(true);
            setReconcileProgress({
              percent: data.percent ?? 0,
              ordersProcessed: data.ordersProcessed ?? 0,
              totalOrders: data.totalOrders ?? 0,
              customersProcessed: data.customersProcessed ?? 0,
              totalCustomers: data.totalCustomers ?? 0,
            });
            clearPollTimer();
            pollTimerRef.current = setTimeout(pollReconcileStatus, 3000);
          }
        } catch {
          // Ignore initial status check failure
        }
      })();
      return () => {
        active = false;
        clearPollTimer();
      };
    }, [authenticatedFetch, BACKEND_URL, clearPollTimer, pollReconcileStatus]);

    // Reconciliation function - starts background sync and polls adaptively (3s -> 10s or 45s)
    const handleReconciliation = async () => {
      clearPollTimer();
      setReconciling(true);
      setReconcileProgress({
        percent: 0,
        ordersProcessed: 0,
        totalOrders: 0,
        customersProcessed: 0,
        totalCustomers: 0,
      });
      setReconcileResult(null);
      setReconcileError(null);

      try {
        console.log('[Reconciliation] Starting...');

        const response = await authenticatedFetch(`${BACKEND_URL}/api/reconcile`, {
          method: 'POST',
        });

        const data = await response.json();

        if (!response.ok) {
          throw new Error(data.error || data.details || 'Reconciliation failed');
        }

        if (data.status === 'completed') {
          setReconciling(false);
          setReconcileResult(data);
          setReconcileVersion(v => v + 1);
          return;
        }

        setReconcileProgress({
          percent: data.percent ?? 0,
          ordersProcessed: data.ordersProcessed ?? 0,
          totalOrders: data.totalOrders ?? 0,
          customersProcessed: data.customersProcessed ?? 0,
          totalCustomers: data.totalCustomers ?? 0,
        });

        // First status check at 3 seconds, then 10s (small store) or 45s (large store)
        pollTimerRef.current = setTimeout(pollReconcileStatus, 3000);
      } catch (err) {
        console.error('[Reconciliation] Error:', err);
        setReconciling(false);
        setReconcileError(err.message || 'Failed to reconcile data');
      }
    };
  
    return (
      <Page fullWidth>
        <TitleBar title="Visualize your business" />

        {/* Reconciliation Banner */}
        <div style={{ padding: '16px' }}>
          <Card>
            <BlockStack gap="300">
              <InlineStack align="space-between" blockAlign="center">
                <BlockStack gap="100">
                  <Text variant="headingMd" as="h3">📊 Data Reconciliation</Text>
                  <Text variant="bodySm" tone="subdued">
                    Import up to 3 years of historical orders to populate analytics. Order, Product, and Customer reports default to the Last 30 days — use the date picker to view up to 3 years.
                  </Text>
                </BlockStack>
                <Button
                  onClick={handleReconciliation}
                  loading={reconciling}
                  disabled={reconciling}
                  variant="primary"
                >
                  {reconciling ? 'Reconciling...' : 'Run Reconciliation'}
                </Button>
              </InlineStack>

              {reconciling && (
                <BlockStack gap="150">
                  <InlineStack align="space-between">
                    <Text variant="bodySm" tone="subdued">
                      Processing {reconcileProgress.ordersProcessed}/{reconcileProgress.totalOrders || '?'} orders
                      {reconcileProgress.totalCustomers > 0
                        ? `, ${reconcileProgress.customersProcessed}/${reconcileProgress.totalCustomers} customers`
                        : ''}
                    </Text>
                    <Text variant="bodySm" fontWeight="semibold">
                      {reconcileProgress.percent}%
                    </Text>
                  </InlineStack>
                  <ProgressBar progress={reconcileProgress.percent} size="small" tone="primary" />
                </BlockStack>
              )}

              {reconcileResult && (
                <Banner tone="success" title="Reconciliation Complete">
                  <p>
                    Successfully processed <strong>{reconcileResult.ordersProcessed}</strong> orders
                    (spanning up to 3 years) across <strong>{reconcileResult.pagesProcessed}</strong> pages.
                  </p>
                  <p style={{ fontSize: '12px', marginTop: '4px', color: '#666' }}>
                    Note: Orders, Customers, and Products reports default to the Last 30 days. Select &ldquo;3 years to date&rdquo; in the report date picker to view all imported orders.
                  </p>
                  <p style={{ fontSize: '12px', marginTop: '4px', color: '#666' }}>
                    Started: {new Date(reconcileResult.startedAt).toLocaleString()} | 
                    Completed: {new Date(reconcileResult.completedAt).toLocaleString()}
                  </p>
                </Banner>
              )}

              {reconcileError && (
                <Banner tone="critical" title="Reconciliation Failed">
                  <p>{reconcileError}</p>
                </Banner>
              )}
            </BlockStack>
          </Card>
        </div>

        <Layout>
          <Layout.Section>
            <Card sectioned>
              {/* Tabs for Reports */}
              <Tabs
                tabs={tabs}
                selected={selectedTab}
                onSelect={handleTabChange}
              >
                <Card title={tabs[selectedTab].content}>
                  {renderTabContent()}
                </Card>
              </Tabs>
            </Card>
          </Layout.Section>
        </Layout>
      </Page>
    );
  }