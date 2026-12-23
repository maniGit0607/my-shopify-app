import { Page, Card, BlockStack, Text, Divider } from '@shopify/polaris';

export default function PrivacyPolicy() {
  return (
    <Page title="Privacy Policy" narrowWidth>
      <BlockStack gap="400">
        <Card>
          <BlockStack gap="300">
            <Text variant="headingMd" as="h2">
              Store Performance — Privacy Policy
            </Text>
            <Text variant="bodySm" tone="subdued">
              Effective Date: December 23, 2026 | Developer: Athiv Labs (athivlabs@gmail.com)
            </Text>

            <Divider />

            <Text variant="headingSm" as="h3">
              1. Information We Collect
            </Text>
            <Text variant="bodyMd" as="p">
              Store Performance provides sales, order, product, and customer analytics dashboards for
              merchants. When you install and use the app, we process only the minimum data needed
              to generate your reports:
            </Text>
            <BlockStack gap="100">
              <Text variant="bodyMd" as="p">
                • <strong>Store &amp; Order Metrics:</strong> Order totals, discounts, refunds,
                cancellations, fulfillment/financial statuses, payment method names, sales channels,
                and product titles/quantities.
              </Text>
              <Text variant="bodyMd" as="p">
                • <strong>Customer Email &amp; Customer ID:</strong> Used solely to calculate
                Customer Lifetime Value (LTV), repeat purchase rates, and top customer analytics.
              </Text>
              <Text variant="bodyMd" as="p">
                • <strong>Country:</strong> Extracted from shipping/default addresses strictly to
                compute aggregated country-level sales and customer counts.
              </Text>
            </BlockStack>
            <Text variant="bodyMd" as="p">
              <strong>Data we do not collect or store:</strong> Customer names, phone numbers,
              street addresses, cities, states/provinces, postal codes, or payment card details.
            </Text>

            <Divider />

            <Text variant="headingSm" as="h3">
              2. How We Use &amp; Store Data
            </Text>
            <Text variant="bodyMd" as="p">
              All analytics data is stored securely in Cloudflare D1 exclusively for rendering your
              store&apos;s dashboard. We never sell, rent, or share merchant or customer data with
              third parties.
            </Text>

            <Divider />

            <Text variant="headingSm" as="h3">
              3. Data Retention &amp; Privacy Requests (GDPR / CCPA)
            </Text>
            <Text variant="bodyMd" as="p">
              Data is retained only while the app is installed on your store. We support all
              mandatory Shopify privacy webhooks:
            </Text>
            <BlockStack gap="100">
              <Text variant="bodyMd" as="p">
                • <strong>customers/data_request:</strong> Compiles stored data for the requested
                customer so the merchant can provide it.
              </Text>
              <Text variant="bodyMd" as="p">
                • <strong>customers/redact:</strong> Permanently deletes the customer&apos;s email
                and ID from our customer lifetime records.
              </Text>
              <Text variant="bodyMd" as="p">
                • <strong>shop/redact:</strong> Permanently deletes all store, product, order, and
                customer data after app uninstallation.
              </Text>
            </BlockStack>

            <Divider />

            <Text variant="headingSm" as="h3">
              4. Contact Us
            </Text>
            <Text variant="bodyMd" as="p">
              For privacy questions, data requests, or support, contact Athiv Labs at{' '}
              <strong>athivlabs@gmail.com</strong>.
            </Text>
          </BlockStack>
        </Card>
      </BlockStack>
    </Page>
  );
}
