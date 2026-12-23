#!/usr/bin/env node

/**
 * create-one-order.js
 *
 * Creates one or more randomized test orders in your Shopify dev store
 * via the Admin REST API.
 *
 * Prerequisites:
 *   An Admin API access token with write_orders and read_orders scopes.
 *   For Dev Dashboard apps, obtain a 24h token via the client_credentials grant:
 *     curl -X POST "https://YOUR-STORE.myshopify.com/admin/oauth/access_token" \
 *       -H "Content-Type: application/json" \
 *       -d '{"client_id":"...","client_secret":"...","grant_type":"client_credentials"}'
 *
 * Usage:
 *   SHOPIFY_ACCESS_TOKEN=shpua_xxxxxxxxxxxx node scripts/create-one-order.js 500
 *   SHOPIFY_ACCESS_TOKEN=shpua_xxxxxxxxxxxx node scripts/create-one-order.js --count=500 --customers=50
 *
 * Optional env vars:
 *   SHOPIFY_STORE   (default: test-store-progress-2.myshopify.com)
 *   ORDER_COUNT     (default: 1, overridden by CLI arg)
 *   CUSTOMER_COUNT  (default: ~orderCount/10, min 1, max orderCount)
 *   DELAY_MS        (default: 600ms between requests)
 */

// ─── CLI ARGS & CONFIG ───────────────────────────────────────────────────────
function parseArgs(argv) {
    let count;
    let customers;

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg.startsWith("--count=")) {
            count = Number(arg.slice("--count=".length));
        } else if (arg === "--count" && i + 1 < argv.length) {
            count = Number(argv[++i]);
        } else if (arg.startsWith("--customers=")) {
            customers = Number(arg.slice("--customers=".length));
        } else if (arg === "--customers" && i + 1 < argv.length) {
            customers = Number(argv[++i]);
        } else if (/^\d+$/.test(arg) && count === undefined) {
            count = Number(arg);
        } else {
            console.error(`❌  Unknown argument: ${arg}`);
            process.exit(1);
        }
    }

    const orderCount = count ?? Number(process.env.ORDER_COUNT || 1);
    if (!Number.isInteger(orderCount) || orderCount < 1) {
        console.error("❌  Order count must be a positive integer (e.g. node scripts/create-one-order.js 500).");
        process.exit(1);
    }

    const defaultCustomers = Math.max(1, Math.min(orderCount, Math.round(orderCount / 10)));
    const customerCount = customers ?? Number(process.env.CUSTOMER_COUNT || defaultCustomers);
    if (!Number.isInteger(customerCount) || customerCount < 1) {
        console.error("❌  Customer count must be a positive integer.");
        process.exit(1);
    }

    return { orderCount, customerCount: Math.min(customerCount, orderCount) };
}

const STORE = process.env.SHOPIFY_STORE || "test-store-progress-2.myshopify.com";
const TOKEN = process.env.SHOPIFY_ACCESS_TOKEN;
const API_VER = "2024-10";
const DELAY_MS = Math.max(0, Number(process.env.DELAY_MS ?? 600));
const MAX_RETRIES = 6;

const { orderCount: ORDER_COUNT, customerCount: CUSTOMER_COUNT } = parseArgs(process.argv.slice(2));

if (!TOKEN) {
    console.error(
        "\n❌  SHOPIFY_ACCESS_TOKEN env var is not set!\n" +
        "    Run on one line: SHOPIFY_ACCESS_TOKEN=... node scripts/create-one-order.js 500\n"
    );
    process.exit(1);
}

// ─── RANDOM DATA POOLS ───────────────────────────────────────────────────────
const FIRST_NAMES = [
    "Jane", "Liam", "Olivia", "Noah", "Emma", "Ethan", "Ava", "Lucas",
    "Sophia", "Mason", "Isabella", "Logan", "Mia", "Aiden", "Charlotte",
    "Arjun", "Priya", "Mei", "Hiro", "Diego", "Sofia", "Lukas", "Chloe",
    "Mateo", "Amara", "Yuki", "Sven", "Fatima", "Daniel", "Hannah",
];

const LAST_NAMES = [
    "Doe", "Smith", "Johnson", "Brown", "Williams", "Jones", "Garcia",
    "Miller", "Davis", "Patel", "Sharma", "Chen", "Tanaka", "Muller",
    "Dubois", "Silva", "Martinez", "Anderson", "Taylor", "Thomas",
    "Wilson", "Lee", "Kim", "Okafor", "Lindqvist", "Hassan", "Moore",
];

const LOCATIONS = [
    { city: "Toronto", province: "Ontario", country: "CA", zip: "M5V 3L9", address1: "123 Main Street", phone: "+14165550101" },
    { city: "Vancouver", province: "British Columbia", country: "CA", zip: "V6B 1A1", address1: "450 Granville St", phone: "+16045550112" },
    { city: "New York", province: "New York", country: "US", zip: "10001", address1: "350 5th Ave", phone: "+12125550123" },
    { city: "Austin", province: "Texas", country: "US", zip: "78701", address1: "600 Congress Ave", phone: "+15125550134" },
    { city: "Seattle", province: "Washington", country: "US", zip: "98101", address1: "1201 3rd Ave", phone: "+12065550145" },
    { city: "London", province: "Greater London", country: "GB", zip: "SW1A 1AA", address1: "10 Baker Street", phone: "+442079460156" },
    { city: "Sydney", province: "New South Wales", country: "AU", zip: "2000", address1: "88 George St", phone: "+61293740167" },
    { city: "Berlin", province: "Berlin", country: "DE", zip: "10117", address1: "Unter den Linden 77", phone: "+4930901820" },
    { city: "Paris", province: "Ile-de-France", country: "FR", zip: "75001", address1: "25 Rue de Rivoli", phone: "+33142685300" },
    { city: "Bengaluru", province: "Karnataka", country: "IN", zip: "560001", address1: "42 MG Road", phone: "+918040001234" },
    { city: "Singapore", province: "Singapore", country: "SG", zip: "048619", address1: "10 Marina Blvd", phone: "+6565550199" },
    { city: "Tokyo", province: "Tokyo", country: "JP", zip: "100-0001", address1: "1-1 Chiyoda", phone: "+81355550188" },
];

const PRODUCTS = [
    { title: "The Collection Snowboard: Liquid", basePrice: 749.95, grams: 3000 },
    { title: "The Collection Snowboard: Oxygen", basePrice: 1025.00, grams: 3000 },
    { title: "The Multi-managed Snowboard", basePrice: 629.95, grams: 2900 },
    { title: "The 3p Fulfilled Snowboard", basePrice: 2629.95, grams: 3100 },
    { title: "The Multi-location Snowboard", basePrice: 729.95, grams: 2950 },
    { title: "The Minimal Snowboard", basePrice: 885.95, grams: 2700 },
    { title: "Selling Plans Ski Wax", basePrice: 24.95, grams: 200 },
    { title: "The Complete Snowboard", basePrice: 699.95, grams: 3050 },
    { title: "The Draft Snowboard", basePrice: 2629.95, grams: 3000 },
    { title: "The Out of Stock Snowboard", basePrice: 885.95, grams: 2850 },
    { title: "The Compare at Price Snowboard", basePrice: 785.95, grams: 2900 },
    { title: "The Videographer Snowboard", basePrice: 885.95, grams: 3000 },
    { title: "The Collection Snowboard: Hydrogen", basePrice: 600.00, grams: 2950 },
    { title: "The Hidden Snowboard", basePrice: 749.95, grams: 2900 },
    { title: "The Archived Snowboard", basePrice: 629.95, grams: 2900 },
    { title: "Gift Card", basePrice: 50.00, grams: 0, requires_shipping: false },
    { title: "The Inventory Not Tracked Snowboard", basePrice: 949.95, grams: 3000 },
];

const SHIPPING_OPTIONS = [
    { title: "Free Shipping", price: 0.00, code: "free" },
    { title: "Standard Shipping", price: 5.99, code: "standard" },
    { title: "Express Shipping", price: 14.99, code: "express" },
    { title: "Overnight Shipping", price: 29.99, code: "overnight" },
];

const FINANCIAL_STATUS_WEIGHTS = [
    { value: "paid", weight: 50 },
    { value: "pending", weight: 12 },
    { value: "authorized", weight: 8 },
    { value: "partially_paid", weight: 8 },
    { value: "partially_refunded", weight: 7 },
    { value: "refunded", weight: 8 },
    { value: "voided", weight: 7 },
];

const FULFILLMENT_STATUS_WEIGHTS = [
    { value: "fulfilled", weight: 55 },
    { value: null, weight: 30 },       // unfulfilled
    { value: "partial", weight: 15 },
];

// ─── HELPERS ─────────────────────────────────────────────────────────────────
const BASE_URL = `https://${STORE}/admin/api/${API_VER}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function randomInt(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

function randomChoice(arr) {
    return arr[Math.floor(Math.random() * arr.length)];
}

function weightedChoice(items) {
    const totalWeight = items.reduce((sum, item) => sum + item.weight, 0);
    let r = Math.random() * totalWeight;
    for (const item of items) {
        r -= item.weight;
        if (r <= 0) return item.value;
    }
    return items[items.length - 1].value;
}

function roundMoney(amount) {
    return Math.round(amount * 100) / 100;
}

function randomDateWithinYears(years = 3) {
    const now = Date.now();
    const earliest = now - years * 365 * 24 * 60 * 60 * 1000;
    const timestamp = earliest + Math.random() * (now - earliest);
    return new Date(timestamp).toISOString();
}

function generateCustomers(count) {
    const customers = [];
    // Unique suffix per run avoids accidentally piling onto old runs if desired;
    // within a single run all orders for the same customer reuse the exact email.
    for (let i = 1; i <= count; i++) {
        const first_name = randomChoice(FIRST_NAMES);
        const last_name = randomChoice(LAST_NAMES);
        const email = `${first_name.toLowerCase()}.${last_name.toLowerCase()}.c${i}@example.com`;
        const location = randomChoice(LOCATIONS);

        // Skewed weights so some customers place many orders and others only a few
        const weight = 1 / Math.pow(i, 0.85);
        customers.push({
            first_name,
            last_name,
            email,
            address: {
                first_name,
                last_name,
                address1: location.address1,
                city: location.city,
                province: location.province,
                country: location.country,
                zip: location.zip,
                phone: location.phone,
            },
            weight,
        });
    }

    // Shuffle weights across customers so customer #1 isn't always the top buyer
    const weights = customers.map((c) => c.weight);
    for (let i = weights.length - 1; i > 0; i--) {
        const j = randomInt(0, i);
        [weights[i], weights[j]] = [weights[j], weights[i]];
    }
    customers.forEach((c, i) => {
        c.weight = weights[i];
    });

    return customers;
}

function pickWeightedCustomer(customers) {
    const totalWeight = customers.reduce((sum, c) => sum + c.weight, 0);
    let r = Math.random() * totalWeight;
    for (const c of customers) {
        r -= c.weight;
        if (r <= 0) return c;
    }
    return customers[customers.length - 1];
}

function buildTransactions(financialStatus, total) {
    const totalStr = total.toFixed(2);
    switch (financialStatus) {
        case "paid":
            return [{ kind: "sale", status: "success", amount: totalStr }];
        case "authorized":
            return [{ kind: "authorization", status: "success", amount: totalStr }];
        case "partially_paid": {
            const partial = roundMoney(total * (0.25 + Math.random() * 0.5));
            return [{ kind: "sale", status: "success", amount: partial.toFixed(2) }];
        }
        case "refunded":
            return [
                { kind: "sale", status: "success", amount: totalStr },
                { kind: "refund", status: "success", amount: totalStr },
            ];
        case "partially_refunded": {
            const refund = roundMoney(total * (0.15 + Math.random() * 0.6));
            return [
                { kind: "sale", status: "success", amount: totalStr },
                { kind: "refund", status: "success", amount: refund.toFixed(2) },
            ];
        }
        case "voided":
            return [
                { kind: "authorization", status: "success", amount: totalStr },
                { kind: "void", status: "success", amount: totalStr },
            ];
        case "pending":
        default:
            return [{ kind: "sale", status: "pending", amount: totalStr }];
    }
}

function buildRandomOrder(customers) {
    const customer = pickWeightedCustomer(customers);
    const createdAt = randomDateWithinYears(3);

    // 1 to 3 random distinct line items with varied quantity and slight price jitter
    const itemCount = randomInt(1, 3);
    const shuffledProducts = [...PRODUCTS].sort(() => Math.random() - 0.5);
    const lineItems = shuffledProducts.slice(0, itemCount).map((p) => {
        const quantity = randomInt(1, 4);
        const priceFactor = 0.8 + Math.random() * 0.5; // -20% to +30% price variation
        const price = roundMoney(p.basePrice * priceFactor);
        return {
            title: p.title,
            quantity,
            price: price.toFixed(2),
            grams: p.grams,
            requires_shipping: p.requires_shipping ?? true,
        };
    });

    const shipping = randomChoice(SHIPPING_OPTIONS);
    const subtotal = lineItems.reduce(
        (sum, item) => sum + Number(item.price) * item.quantity,
        0
    );
    const total = roundMoney(subtotal + shipping.price);

    const financialStatus = weightedChoice(FINANCIAL_STATUS_WEIGHTS);
    const fulfillmentStatus =
        financialStatus === "voided"
            ? null
            : weightedChoice(FULFILLMENT_STATUS_WEIGHTS);

    return {
        customerEmail: customer.email,
        financialStatus,
        fulfillmentStatus,
        createdAt,
        total,
        payload: {
            order: {
                line_items: lineItems,
                customer: {
                    first_name: customer.first_name,
                    last_name: customer.last_name,
                    email: customer.email,
                },
                shipping_address: customer.address,
                billing_address: customer.address,
                financial_status: financialStatus,
                fulfillment_status: fulfillmentStatus,
                transactions: buildTransactions(financialStatus, total),
                currency: "USD",
                created_at: createdAt,
                processed_at: createdAt,
                shipping_lines: [
                    {
                        title: shipping.title,
                        price: shipping.price.toFixed(2),
                        code: shipping.code,
                    },
                ],
                gateway: "bogus",
                send_receipt: false,
                send_fulfillment_receipt: false,
                note: "Created by create-one-order.js test script",
                tags: "test, script",
            },
        },
    };
}

async function shopifyRequest(endpoint, method = "GET", body = null) {
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        const res = await fetch(`${BASE_URL}${endpoint}`, {
            method,
            headers: {
                "X-Shopify-Access-Token": TOKEN,
                "Content-Type": "application/json",
            },
            ...(body ? { body: JSON.stringify(body) } : {}),
        });

        if (res.status === 429 || res.status >= 500) {
            if (attempt === MAX_RETRIES) {
                const text = await res.text();
                throw new Error(`Shopify API error ${res.status} after ${MAX_RETRIES} retries: ${text}`);
            }
            const retryAfterHeader = res.headers.get("Retry-After");
            const waitMs = retryAfterHeader
                ? Math.ceil(Number(retryAfterHeader) * 1000) + 250
                : Math.min(30000, 1000 * Math.pow(2, attempt));
            console.warn(`   ⏳ Rate limited / transient error (${res.status}). Waiting ${(waitMs / 1000).toFixed(1)}s before retry ${attempt + 1}/${MAX_RETRIES}...`);
            await sleep(waitMs);
            continue;
        }

        const data = await res.json();

        if (!res.ok) {
            throw new Error(
                `Shopify API error ${res.status}: ${JSON.stringify(data.errors ?? data)}`
            );
        }

        return data;
    }
}

// ─── MAIN ────────────────────────────────────────────────────────────────────
async function main() {
    console.log(`\n🛒  Creating ${ORDER_COUNT} test order(s) on ${STORE} across ${CUSTOMER_COUNT} customer(s)...\n`);

    const customers = generateCustomers(CUSTOMER_COUNT);
    const financialCounts = {};
    const fulfillmentCounts = {};
    const customerOrderCounts = {};
    let succeeded = 0;
    let failed = 0;
    let earliestDate = null;
    let latestDate = null;
    const errors = [];

    for (let i = 1; i <= ORDER_COUNT; i++) {
        const { payload, customerEmail, financialStatus, fulfillmentStatus, createdAt, total } =
            buildRandomOrder(customers);

        try {
            const result = await shopifyRequest("/orders.json", "POST", payload);
            const o = result.order;
            succeeded++;

            const actualFinancial = o.financial_status || financialStatus;
            const actualFulfillment = o.fulfillment_status ?? "unfulfilled";
            financialCounts[actualFinancial] = (financialCounts[actualFinancial] || 0) + 1;
            fulfillmentCounts[actualFulfillment] = (fulfillmentCounts[actualFulfillment] || 0) + 1;
            customerOrderCounts[customerEmail] = (customerOrderCounts[customerEmail] || 0) + 1;

            const dateStr = (o.processed_at || o.created_at || createdAt).split("T")[0];
            if (!earliestDate || dateStr < earliestDate) earliestDate = dateStr;
            if (!latestDate || dateStr > latestDate) latestDate = dateStr;

            if (ORDER_COUNT <= 25 || i === 1 || i === ORDER_COUNT || i % 10 === 0) {
                console.log(
                    `   [${i}/${ORDER_COUNT}] #${o.order_number} | ${dateStr} | ${o.currency} ${o.total_price} | ${actualFinancial} | ${actualFulfillment} | ${customerEmail}`
                );
            }
        } catch (err) {
            failed++;
            const msg = `[${i}/${ORDER_COUNT}] ${err.message}`;
            console.error(`   ❌ ${msg}`);
            if (errors.length < 5) errors.push(msg);
        }

        if (i < ORDER_COUNT && DELAY_MS > 0) {
            await sleep(DELAY_MS);
        }
    }

    const countsPerCustomer = Object.values(customerOrderCounts);
    const minOrders = countsPerCustomer.length ? Math.min(...countsPerCustomer) : 0;
    const maxOrders = countsPerCustomer.length ? Math.max(...countsPerCustomer) : 0;

    console.log("\n✅  Done!\n");
    console.log(`   Created          : ${succeeded}/${ORDER_COUNT} (Failed: ${failed})`);
    console.log(`   Date range       : ${earliestDate ?? "N/A"} → ${latestDate ?? "N/A"}`);
    console.log(`   Unique customers : ${countsPerCustomer.length} (orders/customer: min ${minOrders}, max ${maxOrders})`);
    console.log(`   Financial status : ${JSON.stringify(financialCounts)}`);
    console.log(`   Fulfillment      : ${JSON.stringify(fulfillmentCounts)}\n`);

    if (errors.length > 0) {
        console.log("   Sample errors:");
        errors.forEach((e) => console.log(`     - ${e}`));
        console.log();
    }

    if (failed > 0 && succeeded === 0) {
        process.exit(1);
    }
}

main();
