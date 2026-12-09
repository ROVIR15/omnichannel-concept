// Shopify OAuth: a full-page redirect like Outlook/Gmail, scoped to the
// store the client types in rather than a fixed authorize URL — Shopify's
// dialog lives at https://{shop}.myshopify.com/admin/oauth/authorize.

import { createHmac, timingSafeEqual } from "node:crypto";
import { appSetting } from "../settings";
import {
  consumeShopifyOAuthState,
  createShopifyOAuthState,
  deleteShopifyConnection,
  deleteShopifyConnectionByDomain,
  getOrg,
  shopifyConnection,
  updateShopifyTokens,
  upsertShopifyConnection,
} from "../store";

export const SHOPIFY_SCOPES = [
  "read_products",
  "read_inventory",
  // Shopify's Location resource (/locations.json) — which inventory_levels
  // requires a location_id to query — is gated by this scope separately
  // from read_inventory. Without it, locations.json 403s and the inventory
  // tab never gets past the first call.
  "read_locations",
  "read_orders",
  "read_customers",
  "read_content",
  "read_legal_policies",
  "read_discounts",
];

function config() {
  return {
    apiKey: appSetting("shopify_api_key"),
    apiSecret: appSetting("shopify_api_secret"),
    redirectUri: appSetting("shopify_oauth_redirect_uri"),
  };
}

export function shopifyApiSecret(): string | undefined {
  return config().apiSecret;
}

function requiredConfig() {
  const values = config();
  const missing = [
    ["apiKey", values.apiKey],
    ["apiSecret", values.apiSecret],
    ["redirectUri", values.redirectUri],
  ].filter(([, value]) => !value).map(([key]) => key);
  if (missing.length) throw new Error(`Shopify OAuth is not configured (${missing.join(", ")})`);
  return values;
}

/** Accepts "my-store", "my-store.myshopify.com" or a full URL and normalizes
 *  to the bare *.myshopify.com host Shopify's OAuth endpoints expect. */
export function normalizeShopDomain(input: string): string {
  let shop = input.trim().toLowerCase();
  shop = shop.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!shop.includes(".")) shop = `${shop}.myshopify.com`;
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop)) {
    throw new Error("enter a valid Shopify store domain, e.g. my-store.myshopify.com");
  }
  return shop;
}

export function shopifyConnectionStatus(orgId: string) {
  const connection = shopifyConnection(orgId);
  const values = config();
  return {
    configured: Boolean(values.apiKey && values.apiSecret && values.redirectUri),
    connected: Boolean(connection),
    shopDomain: connection?.shop_domain ?? null,
    scope: connection?.scope ?? null,
  };
}

export function shopifyConnectUrl(orgId: string, shopInput: string): string {
  if (!getOrg(orgId)) throw new Error("organisation not found");
  const shop = normalizeShopDomain(shopInput);
  const values = requiredConfig();
  const state = createShopifyOAuthState(orgId, shop);
  const params = new URLSearchParams({
    client_id: values.apiKey,
    scope: SHOPIFY_SCOPES.join(","),
    redirect_uri: values.redirectUri,
    state,
  });
  return `https://${shop}/admin/oauth/authorize?${params}`;
}

/** Shopify signs every callback and install-ping query string with the app
 *  secret; a request without a valid signature did not come from Shopify. */
export function verifyHmac(params: URLSearchParams, apiSecret: string): boolean {
  const hmac = params.get("hmac");
  if (!hmac) return false;
  const message = [...params.entries()]
    .filter(([key]) => key !== "hmac" && key !== "signature")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
  const digest = createHmac("sha256", apiSecret).update(message).digest("hex");
  const a = Buffer.from(digest);
  const b = Buffer.from(hmac);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// Mandatory GDPR compliance webhooks (customers/data_request, customers/redact,
// shop/redact). Shopify requires every public app to expose these and 401 on a
// bad signature, 200 otherwise — see
// https://shopify.dev/docs/apps/build/compliance/privacy-law-compliance
// ---------------------------------------------------------------------------

/** Webhook deliveries are signed over the raw request body (base64), unlike
 *  the OAuth callback's querystring signature in verifyHmac() above. */
export function verifyShopifyWebhookHmac(rawBody: string, hmacHeader: string | null, apiSecret: string): boolean {
  if (!hmacHeader) return false;
  const digest = createHmac("sha256", apiSecret).update(rawBody, "utf8").digest("base64");
  const a = Buffer.from(digest);
  const b = Buffer.from(hmacHeader);
  return a.length === b.length && timingSafeEqual(a, b);
}

interface ShopifyCustomersDataRequestPayload {
  shop_id: number; shop_domain: string;
  customer: { id: number; email?: string; phone?: string };
  orders_requested?: number[];
}

interface ShopifyCustomersRedactPayload {
  shop_id: number; shop_domain: string;
  customer: { id: number; email?: string; phone?: string };
  orders_to_redact?: number[];
}

interface ShopifyShopRedactPayload {
  shop_id: number; shop_domain: string;
}

/** We hold no local copy of Shopify customer data — orders/customers are read
 *  live from the Admin API and never persisted — so there is nothing to
 *  compile here. Logged for an auditable paper trail of the request. */
export function handleShopifyCustomersDataRequest(payload: ShopifyCustomersDataRequestPayload): void {
  console.log(`[shopify] customers/data_request shop=${payload.shop_domain} customer=${payload.customer?.id}`);
}

/** Same reasoning as the data request: no local customer PII to erase. */
export function handleShopifyCustomersRedact(payload: ShopifyCustomersRedactPayload): void {
  console.log(`[shopify] customers/redact shop=${payload.shop_domain} customer=${payload.customer?.id}`);
}

/** Sent 48 hours after a store uninstalls the app. The connection row holds
 *  the only data we keep about the shop, so dropping it satisfies the erasure. */
export function handleShopifyShopRedact(payload: ShopifyShopRedactPayload): void {
  deleteShopifyConnectionByDomain(payload.shop_domain);
  console.log(`[shopify] shop/redact shop=${payload.shop_domain}`);
}

interface AccessTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  errors?: string;
}

export async function completeShopifyOAuth(state: string, params: URLSearchParams): Promise<{
  orgId: string; shopDomain: string; scope: string;
}> {
  const pending = consumeShopifyOAuthState(state);
  if (!pending) throw new Error("invalid or expired OAuth state");

  const shop = params.get("shop") ?? "";
  if (shop !== pending.shop) throw new Error("shop did not match the store that started this connection");

  const values = requiredConfig();
  if (!verifyHmac(params, values.apiSecret)) throw new Error("Shopify callback signature did not verify");

  const code = params.get("code");
  if (!code) throw new Error("Shopify did not return an authorization code");

  const response = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_id: values.apiKey, client_secret: values.apiSecret, code, expiring: 1 }),
  });
  const tokens: AccessTokenResponse = await response.json().catch(() => ({}));
  if (!response.ok || !tokens.access_token || !tokens.refresh_token || !tokens.expires_in) {
    throw new Error(tokens.errors ?? `Shopify token exchange failed (HTTP ${response.status})`);
  }

  const connection = upsertShopifyConnection({
    orgId: pending.orgId,
    shopDomain: shop,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: Date.now() + tokens.expires_in * 1000,
    scope: tokens.scope ?? SHOPIFY_SCOPES.join(","),
  });
  return { orgId: pending.orgId, shopDomain: connection.shop_domain, scope: connection.scope };
}

export function disconnectShopify(orgId: string): void {
  if (!shopifyConnection(orgId)) throw new Error("Shopify is not connected for this organisation");
  deleteShopifyConnection(orgId);
}

// ---------------------------------------------------------------------------
// Admin API reads — one per granted scope. Kept to the fields the UI shows;
// Shopify's objects carry much more than this app needs.
// ---------------------------------------------------------------------------

const API_VERSION = "2024-10";

async function freshShopifyConnection(orgId: string) {
  const connection = shopifyConnection(orgId);
  if (!connection) throw new Error("Shopify is not connected for this organisation");
  if (connection.expires_at && connection.expires_at > Date.now() + 60_000) return connection;
  if (!connection.refresh_token) throw new Error("Shopify must be reconnected to issue an expiring offline token");

  const values = requiredConfig();
  const response = await fetch(`https://${connection.shop_domain}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: values.apiKey,
      client_secret: values.apiSecret,
      refresh_token: connection.refresh_token,
    }),
  });
  const tokens: AccessTokenResponse = await response.json().catch(() => ({}));
  if (!response.ok || !tokens.access_token || !tokens.refresh_token || !tokens.expires_in) {
    throw new Error(tokens.errors ?? `Shopify token refresh failed (HTTP ${response.status})`);
  }
  return updateShopifyTokens({
    orgId,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: Date.now() + tokens.expires_in * 1000,
    scope: tokens.scope,
  });
}

/** All store reads go through the GraphQL Admin API — the REST Admin API is
 *  legacy (Oct 2024) and disallowed for new public apps (Apr 2025). */
async function adminGraphql<T>(orgId: string, query: string, variables?: Record<string, unknown>): Promise<T> {
  const connection = await freshShopifyConnection(orgId);
  const response = await fetch(`https://${connection.shop_domain}/admin/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "X-Shopify-Access-Token": connection.access_token, "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const json: any = await response.json().catch(() => ({}));
  if (!response.ok || json.errors) {
    throw new Error(json.errors ? JSON.stringify(json.errors) : `Shopify API error (HTTP ${response.status})`);
  }
  return json.data as T;
}

/** GraphQL ids are global (gid://shopify/Product/123); the UI keys off the
 *  trailing numeric id the REST API used to return directly. */
function idFromGid(gid: string): number {
  return Number(gid.split("/").pop());
}

export interface ShopifyProduct {
  id: number; title: string; status: string; vendor: string; productType: string;
  imageUrl: string | null; minPrice: string; maxPrice: string;
  variantCount: number; totalInventory: number;
}

const PRODUCTS_QUERY = `
  query ListProducts {
    products(first: 25) {
      edges {
        node {
          id title status vendor productType
          featuredMedia { preview { image { url } } }
          totalInventory
          priceRangeV2 { minVariantPrice { amount } maxVariantPrice { amount } }
          variants(first: 250) { edges { node { id } } }
        }
      }
    }
  }
`;

export async function listShopifyProducts(orgId: string): Promise<ShopifyProduct[]> {
  const data = await adminGraphql<{ products: { edges: { node: any }[] } }>(orgId, PRODUCTS_QUERY);
  return data.products.edges.map(({ node: p }) => ({
    id: idFromGid(p.id),
    title: p.title,
    status: String(p.status ?? "").toLowerCase(),
    vendor: p.vendor || "",
    productType: p.productType || "",
    imageUrl: p.featuredMedia?.preview?.image?.url ?? null,
    minPrice: Number(p.priceRangeV2?.minVariantPrice?.amount ?? 0).toFixed(2),
    maxPrice: Number(p.priceRangeV2?.maxVariantPrice?.amount ?? 0).toFixed(2),
    variantCount: p.variants.edges.length,
    totalInventory: p.totalInventory ?? 0,
  }));
}

export interface ShopifyInventoryLevel {
  locationId: number; locationName: string; inventoryItemId: number; available: number | null;
}

const LOCATIONS_QUERY = `
  query ListLocations {
    locations(first: 10) { edges { node { id name } } }
  }
`;

const INVENTORY_LEVELS_QUERY = `
  query InventoryLevels($id: ID!) {
    location(id: $id) {
      inventoryLevels(first: 25) {
        edges { node { item { id } quantities(names: ["available"]) { name quantity } } }
      }
    }
  }
`;

export async function listShopifyInventory(orgId: string): Promise<ShopifyInventoryLevel[]> {
  const locationData = await adminGraphql<{ locations: { edges: { node: { id: string; name: string } }[] } }>(
    orgId, LOCATIONS_QUERY,
  );
  const levels: ShopifyInventoryLevel[] = [];
  for (const { node: location } of locationData.locations.edges) {
    const data = await adminGraphql<{ location: { inventoryLevels: { edges: { node: any }[] } } | null }>(
      orgId, INVENTORY_LEVELS_QUERY, { id: location.id },
    );
    for (const { node: level } of data.location?.inventoryLevels.edges ?? []) {
      const available = level.quantities.find((q: any) => q.name === "available")?.quantity ?? null;
      levels.push({
        locationId: idFromGid(location.id),
        locationName: location.name,
        inventoryItemId: idFromGid(level.item.id),
        available,
      });
    }
  }
  return levels;
}

export interface ShopifyOrder {
  id: number; name: string; createdAt: string; financialStatus: string;
  fulfillmentStatus: string; totalPrice: string; customerName: string;
  tracking: { company: string | null; number: string | null; url: string | null }[];
}

const ORDERS_QUERY = `
  query ListOrders {
    orders(first: 25, sortKey: CREATED_AT, reverse: true) {
      edges {
        node {
          id name createdAt
          displayFinancialStatus displayFulfillmentStatus
          totalPriceSet { shopMoney { amount } }
          customer { firstName lastName }
          fulfillments(first: 5) { trackingInfo(first: 5) { company number url } }
        }
      }
    }
  }
`;

export async function listShopifyOrders(orgId: string): Promise<ShopifyOrder[]> {
  const data = await adminGraphql<{ orders: { edges: { node: any }[] } }>(orgId, ORDERS_QUERY);
  return data.orders.edges.map(({ node: o }) => ({
    id: idFromGid(o.id),
    name: o.name,
    createdAt: o.createdAt,
    financialStatus: String(o.displayFinancialStatus ?? "").toLowerCase(),
    fulfillmentStatus: o.displayFulfillmentStatus ? String(o.displayFulfillmentStatus).toLowerCase() : "unfulfilled",
    totalPrice: Number(o.totalPriceSet?.shopMoney?.amount ?? 0).toFixed(2),
    customerName: o.customer ? `${o.customer.firstName ?? ""} ${o.customer.lastName ?? ""}`.trim() : "",
    tracking: (o.fulfillments ?? []).flatMap((f: any) => f.trackingInfo ?? []).map((t: any) => ({
      company: t.company || null,
      number: t.number || null,
      url: t.url || null,
    })),
  }));
}

export interface ShopifyCustomer {
  id: number; name: string; email: string; ordersCount: number; totalSpent: string;
}

const CUSTOMERS_QUERY = `
  query ListCustomers {
    customers(first: 25) {
      edges {
        node {
          id firstName lastName numberOfOrders amountSpent { amount }
          defaultEmailAddress { emailAddress }
        }
      }
    }
  }
`;

export async function listShopifyCustomers(orgId: string): Promise<ShopifyCustomer[]> {
  const data = await adminGraphql<{ customers: { edges: { node: any }[] } }>(orgId, CUSTOMERS_QUERY);
  return data.customers.edges.map(({ node: c }) => ({
    id: idFromGid(c.id),
    name: `${c.firstName ?? ""} ${c.lastName ?? ""}`.trim() || "(no name)",
    email: c.defaultEmailAddress?.emailAddress || "",
    ordersCount: Number(c.numberOfOrders ?? 0),
    totalSpent: Number(c.amountSpent?.amount ?? 0).toFixed(2),
  }));
}

export interface ShopifyContentItem {
  id: number; kind: "page" | "blog"; title: string; handle: string; publishedAt: string | null;
}

const CONTENT_QUERY = `
  query ListContent {
    pages(first: 25) { edges { node { id title handle publishedAt } } }
    blogs(first: 25) { edges { node { id title handle } } }
  }
`;

export async function listShopifyContent(orgId: string): Promise<ShopifyContentItem[]> {
  const data = await adminGraphql<{
    pages: { edges: { node: any }[] }; blogs: { edges: { node: any }[] };
  }>(orgId, CONTENT_QUERY);
  const pageItems: ShopifyContentItem[] = data.pages.edges.map(({ node: p }) => ({
    id: idFromGid(p.id), kind: "page", title: p.title, handle: p.handle, publishedAt: p.publishedAt ?? null,
  }));
  // Blog has no updatedAt/publishedAt field in the Admin GraphQL API.
  const blogItems: ShopifyContentItem[] = data.blogs.edges.map(({ node: b }) => ({
    id: idFromGid(b.id), kind: "blog", title: b.title, handle: b.handle, publishedAt: null,
  }));
  return [...pageItems, ...blogItems];
}

export interface ShopifyDiscount {
  id: number; title: string; valueType: string; value: string;
  startsAt: string; endsAt: string | null; status: "active" | "scheduled" | "expired";
}

function discountStatus(startsAt: string, endsAt: string | null): ShopifyDiscount["status"] {
  const now = Date.now();
  if (new Date(startsAt).getTime() > now) return "scheduled";
  if (endsAt && new Date(endsAt).getTime() < now) return "expired";
  return "active";
}

// Covers the two most common discount shapes (basic + free shipping, code or
// automatic); BOGO (Bxgy) discounts fall through to the generic branch below.
const DISCOUNTS_QUERY = `
  query ListDiscounts {
    discountNodes(first: 25) {
      edges {
        node {
          id
          discount {
            __typename
            ... on DiscountCodeBasic {
              title startsAt endsAt
              customerGets { value { __typename ... on DiscountPercentage { percentage } ... on DiscountAmount { amount { amount } } } }
            }
            ... on DiscountAutomaticBasic {
              title startsAt endsAt
              customerGets { value { __typename ... on DiscountPercentage { percentage } ... on DiscountAmount { amount { amount } } } }
            }
            ... on DiscountCodeFreeShipping { title startsAt endsAt }
            ... on DiscountAutomaticFreeShipping { title startsAt endsAt }
          }
        }
      }
    }
  }
`;

function discountValue(discount: any): { valueType: string; value: string } {
  const value = discount.customerGets?.value;
  if (value?.__typename === "DiscountPercentage") {
    return { valueType: "percentage", value: (Number(value.percentage) * 100).toFixed(1) };
  }
  if (value?.__typename === "DiscountAmount") {
    return { valueType: "fixed_amount", value: Number(value.amount?.amount ?? 0).toFixed(2) };
  }
  if (discount.__typename === "DiscountCodeFreeShipping" || discount.__typename === "DiscountAutomaticFreeShipping") {
    return { valueType: "free_shipping", value: "0.00" };
  }
  return { valueType: "unknown", value: "—" };
}

export async function listShopifyDiscounts(orgId: string): Promise<ShopifyDiscount[]> {
  const data = await adminGraphql<{ discountNodes: { edges: { node: any }[] } }>(orgId, DISCOUNTS_QUERY);
  return data.discountNodes.edges
    .filter(({ node }) => node.discount?.title)
    .map(({ node }) => {
      const { discount } = node;
      return {
        id: idFromGid(node.id),
        title: discount.title,
        ...discountValue(discount),
        startsAt: discount.startsAt,
        endsAt: discount.endsAt ?? null,
        status: discountStatus(discount.startsAt, discount.endsAt ?? null),
      };
    });
}

export interface ShopifyBlogPost {
  id: number; blogId: number; blogTitle: string; title: string; author: string; publishedAt: string | null;
}

const BLOG_POSTS_QUERY = `
  query ListBlogPosts {
    blogs(first: 25) {
      edges {
        node {
          id title
          articles(first: 25) { edges { node { id title author { name } publishedAt } } }
        }
      }
    }
  }
`;

export async function listShopifyBlogPosts(orgId: string): Promise<ShopifyBlogPost[]> {
  const data = await adminGraphql<{ blogs: { edges: { node: any }[] } }>(orgId, BLOG_POSTS_QUERY);
  return data.blogs.edges.flatMap(({ node: b }) =>
    b.articles.edges.map(({ node: a }: { node: any }) => ({
      id: idFromGid(a.id),
      blogId: idFromGid(b.id),
      blogTitle: b.title,
      title: a.title,
      author: a.author?.name || "",
      publishedAt: a.publishedAt ?? null,
    })),
  );
}

export interface ShopifyCatalogEntry {
  id: number; kind: "custom" | "smart"; title: string; handle: string; updatedAt: string | null;
}

// A collection with a rule-based source ("CollectionConditionsSource") is
// "smart" (auto-populated); one with only manual sources is "custom" — REST's
// two separate resources collapse into this one distinction.
const CATALOG_QUERY = `
  query ListCollections {
    collections(first: 50) {
      edges { node { id title handle updatedAt sources { __typename } } }
    }
  }
`;

export async function listShopifyCatalog(orgId: string): Promise<ShopifyCatalogEntry[]> {
  const data = await adminGraphql<{ collections: { edges: { node: any }[] } }>(orgId, CATALOG_QUERY);
  return data.collections.edges.map(({ node: c }) => ({
    id: idFromGid(c.id),
    kind: c.sources?.some((s: any) => s.__typename === "CollectionConditionsSource") ? "smart" : "custom",
    title: c.title,
    handle: c.handle,
    updatedAt: c.updatedAt ?? null,
  }));
}

/** Shopify's policy body is merchant-authored HTML; strip it to plain text so
 *  the console can show it directly without injecting HTML from the store. */
function htmlToPlainText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface ShopifyPolicy {
  title: string; url: string; body: string; updatedAt: string | null;
}

const POLICIES_QUERY = `
  query ListPolicies {
    shop { shopPolicies { title body url updatedAt } }
  }
`;

export async function listShopifyPolicies(orgId: string): Promise<ShopifyPolicy[]> {
  const data = await adminGraphql<{ shop: { shopPolicies: any[] } }>(orgId, POLICIES_QUERY);
  return (data.shop.shopPolicies ?? []).map((p) => ({
    title: p.title,
    url: p.url || "",
    body: htmlToPlainText(p.body || ""),
    updatedAt: p.updatedAt ?? null,
  }));
}
