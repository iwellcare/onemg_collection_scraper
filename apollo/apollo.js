import { createFlightResolver, extractFlightData, flightProps, parseFlightRows } from "../extraction/flight.js";
import { normalizeRupeeAmount, reconcileMrp } from "../extraction/mrp.js";
import { reconcileSellingPrice } from "../extraction/selling-price.js";
import { missingProductData } from "../extraction/page.js";
import { formatStrength, parseMedicineText } from "../matching/normalize.js";
import { getSourceDefinition } from "./registry.js";
import { createSitemapAdapter, lastPathSegment, slugToName } from "./sitemap-adapter.js";

/**
 * Apollo Pharmacy (https://www.apollopharmacy.in) — Next.js App Router product pages.
 *
 * Discovery: /sitemap/sitemap-master.xml → sitemap-pharma-{rx,otc}.xml → sitemap-pharmacy-pharma-{rx,otc}-N.xml
 *            (English medicine sitemaps only; FMCG and Hindi/Tamil/Telugu duplicates are skipped). robots.txt
 *            allows /medicine/ and /otc/ product pages; /search/ and /medicine/search-medicines/ are never fetched.
 * Evidence:  the server-rendered React flight payload (decoded with ../extraction/flight.js, ported from the
 *            owner's apollo-api) holds `parsedState`. The main product's own price card is the widget keyed
 *            `pharma_pdp-<SKU>--<n>:<widget>` whose card carries `ssrPdpPriceInfo` — Apollo's PDP price info with
 *            an explicitly named `mrp` field (`embedded_mrp_field`). It must be the only MRP for that SKU and
 *            must agree with the catalogue `productDetails.price`; otherwise the result is a conflict (never
 *            guessed). `ssrPdpPriceInfo.price`/`sellingPrice` and `productDetails.special_price` are selling
 *            prices and are ignored, as are substitute and carousel products (other SKUs).
 * Selling:   the same own-SKU price card's `sellingPrice`, which must agree with the catalogue `productDetails.special_price`.
 *            Below MRP, the card's `discountMessage` first sentence ("This offer price is valid on orders above ₹800.") is kept
 *            as the condition. Circle membership prices (`dualPriceInfo.circlePrice`) and coupons are never used.
 * Search:    Apollo's own storefront search for logged-out visitors (apigateway.apollo247.in: anonymous guest token,
 *            then POST /search-service/v5/fullSearch with PIN 360001), ported from the owner's apollo-api. It only
 *            supplies product URLs (it finds products missing from the sitemaps); prices in search rows are ignored.
 * Location:  the server-rendered page carries no resolved delivery PIN → location_unverified.
 */

const SOURCE_HOST = "https://www.apollopharmacy.in";
const STATE_MARKER = '"parsedState":{';
const PRODUCT_KEY = /^pdp_(.+)_$/;

/** "dolo-650mg-tablet-15-s" → "dolo 650mg tablet 15 s" (the normalizer reads "15 s" as a count of 15). */
const nameFromUrl = (url) => {
  const slug = lastPathSegment(url);
  return slug ? slugToName(slug) : null;
};

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Finds Apollo's `parsedState` and the main product slice (`pdp_<SKU>_`) in the page's flight data.
 * @param {string} html
 * @returns {{ state: Record<string, any>, sku: string, details: Record<string, any>, resolve: (value: any) => any }}
 */
export const findApolloProductState = (html) => {
  const rows = parseFlightRows(extractFlightData(html));
  if (rows.size === 0) throw missingProductData("Apollo flight data");
  const { row, resolve } = createFlightResolver(rows);

  for (const [id, entry] of rows) {
    if (!("json" in entry) || !entry.json.includes(STATE_MARKER)) continue;
    const state = flightProps(row(id))?.parsedState;
    if (!isPlainObject(state)) continue;
    const key = Object.keys(state).find((name) => PRODUCT_KEY.test(name) && isPlainObject(state[name]?.productDetails));
    if (!key) continue;
    const details = resolve(state[key].productDetails);
    if (!isPlainObject(details) || !details.name) continue;
    const sku = String(details.sku ?? PRODUCT_KEY.exec(key)[1]);
    return { state, sku, details, resolve };
  }
  throw missingProductData("Apollo product state (parsedState.pdp_<SKU>_)");
};

/**
 * The main product's PDP price cards: widgets keyed `pharma_pdp-<SKU>--…` holding `ssrPdpPriceInfo`.
 * @returns {Array<{ amount: string, raw: unknown, path: string, selling: unknown, message: string | null }>}
 */
export const findApolloPriceInfo = (state, sku, resolve) => {
  const ownWidget = new RegExp(`^pharma_pdp-${escapeRegExp(sku)}--\\d+:`);
  const hits = [];
  for (const [key, widget] of Object.entries(state)) {
    if (!ownWidget.test(key) || !Array.isArray(widget?.cards)) continue;
    widget.cards.forEach((card, index) => {
      const info = isPlainObject(card) ? resolve(card.ssrPdpPriceInfo) : null;
      if (!isPlainObject(info) || info.mrp === undefined || info.mrp === null) return;
      const amount = normalizeRupeeAmount(info.mrp);
      const path = `parsedState["${key}"].cards[${index}].ssrPdpPriceInfo`;
      if (amount) {
        hits.push({ amount, raw: info.mrp, path: `${path}.mrp`, selling: info.sellingPrice, message: typeof info.discountMessage === "string" ? info.discountMessage : null });
      }
    });
  }
  return hits;
};

/** "15" → "pack of 15"; "60" + "ml" → "60 ml"; anything else is passed through. */
const packText = (details) => {
  const size = String(details.pack_size ?? "").trim();
  const unit = String(details.unit_of_measurement ?? "").trim();
  if (!size) return null;
  if (unit) return `${size} ${unit}`;
  return /^\d+$/.test(size) ? `pack of ${size}` : size;
};

export const extractApollo = (html, page) => {
  const { state, sku, details, resolve } = findApolloProductState(html);
  const name = String(details.name).replace(/\s+/g, " ").trim();

  const priceHits = findApolloPriceInfo(state, sku, resolve);
  const distinct = [...new Set(priceHits.map((hit) => hit.amount))];
  const catalogPrice = normalizeRupeeAmount(details.price);

  let reconciled = { conflict: distinct.length > 1 };
  if (distinct.length === 1) {
    const [hit] = priceHits;
    if (catalogPrice && catalogPrice !== hit.amount) {
      reconciled = { conflict: true };
    } else {
      reconciled = reconcileMrp({ labelHits: [], field: { amount: hit.raw, path: hit.path } });
      if (reconciled.evidence && catalogPrice) {
        reconciled.evidence.snippet = `${hit.path} = ${hit.raw} (matches catalogue productDetails.price for SKU ${sku})`.slice(0, 200);
      }
    }
  }

  const selling = reconcileSellingPrice({
    fields: [
      ...priceHits.map((hit) => ({ amount: hit.selling, path: hit.path.replace(/\.mrp$/, ".sellingPrice") })),
      { amount: details.special_price, path: `parsedState.pdp_${sku}_.productDetails.special_price` },
    ],
    mrp: reconciled.mrp ?? null,
    condition: priceHits.find((hit) => hit.message)?.message?.split(/(?<=\.)\s/)[0] ?? null,
  });

  // Use Apollo's strength field only when the product name carries none (avoids double counting).
  const nameHasStrength = parseMedicineText(name).strength.length > 0;
  const strengthText = !nameHasStrength && details.strength ? formatStrength(parseMedicineText(`item ${details.strength}`).strength) : null;

  return {
    product: {
      url: page.url,
      name,
      manufacturer: details.manufacturer ? String(details.manufacturer).trim() : null,
      strengthText: strengthText || null,
      formText: details.product_form ?? details.dosage_forms ?? null,
      packText: packText(details),
    },
    mrp: reconciled.mrp ?? null,
    evidence: reconciled.evidence ?? null,
    mrpConflict: Boolean(reconciled.conflict),
    ...selling,
    locationVerification: "unverified",
    locationNote: "Apollo product pages do not state a delivery PIN; the MRP is Apollo's catalogue value for this SKU.",
    confirmedPincode: null,
    fetchedAt: page.fetchedAt,
  };
};

/* ─── Live catalogue search (Apollo's own storefront search, as used by its pages for logged-out visitors) ─── */

const GATEWAY = "https://apigateway.apollo247.in";
export const APOLLO_TOKEN_URL = `${GATEWAY}/auth-service/accessToken`;
export const APOLLO_SEARCH_URL = `${GATEWAY}/search-service/v5/fullSearch`;
const SITE_HEADERS = { Origin: SOURCE_HOST, Referer: `${SOURCE_HOST}/` };
const TOKEN_MARGIN_MS = 60_000;
const SEARCH_PAGE_SIZE = 24;

const tokenState = (globalThis.__mrpApolloGuestToken ??= { token: null, pending: null });

/** Test hook: forget the cached guest token. */
export const resetApolloGuestToken = () => {
  tokenState.token = null;
  tokenState.pending = null;
};

const parseJson = (text, what) => {
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error(`Apollo ${what} did not return JSON.`), { code: "parse_error" });
  }
};

const requestGuestToken = async (ctx, allowedHosts) => {
  const url = `${APOLLO_TOKEN_URL}?_nonce=${crypto.randomUUID()}`;
  const deviceHeader = tokenState.token ? { "x-device-id": tokenState.token.deviceId } : {};
  const page = await ctx.fetcher.fetchText(url, { allowedHosts, signal: ctx.signal, priority: "high", kind: "api", headers: { ...SITE_HEADERS, ...deviceHeader } });
  const payload = parseJson(page.text, "guest token");
  const ttlMinutes = Number(payload?.ttlInMinutes);
  if (typeof payload?.accessToken !== "string" || typeof payload?.deviceId !== "string" || !payload.accessToken || !payload.deviceId) {
    throw Object.assign(new Error("Apollo's guest-token response had no accessToken/deviceId."), { code: "parse_error" });
  }
  tokenState.token = {
    accessToken: payload.accessToken,
    deviceId: payload.deviceId,
    expiresAt: Date.now() + (Number.isFinite(ttlMinutes) && ttlMinutes > 0 ? ttlMinutes * 60_000 : 0),
  };
  return tokenState.token;
};

const guestToken = (ctx, allowedHosts) => {
  if (tokenState.token && Date.now() < tokenState.token.expiresAt - TOKEN_MARGIN_MS) return Promise.resolve(tokenState.token);
  tokenState.pending ??= requestGuestToken(ctx, allowedHosts).finally(() => {
    tokenState.pending = null;
  });
  return tokenState.pending;
};

/** Search text for Apollo: the medicine name plus an explicit strength, if given. */
export const buildApolloQuery = (input) =>
  [input?.medicineName, input?.strength]
    .filter(Boolean)
    .join(" ")
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}\s.%/+-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);

/**
 * Turns Apollo search rows into candidates (product page URLs only — the MRP always comes from the live page).
 * @returns {Array<{ url: string, title: string }>}
 */
export const parseApolloSearchRows = (payload) => {
  const rows = payload?.data?.productDetails?.products;
  if (!Array.isArray(rows)) return [];
  const seen = new Set();
  const candidates = [];
  for (const row of rows) {
    const urlKey = String(row?.urlKey ?? row?.url_key ?? "").trim();
    if (!urlKey || !/^[a-z0-9][a-z0-9-]*$/i.test(urlKey) || !row?.name) continue;
    const link = String(row.redirectUrl ?? row.redirect_url ?? "");
    const prescription = ["1", "yes", "true"].includes(String(row.isPrescriptionRequired ?? row.is_prescription_required ?? "").toLowerCase());
    const section = /^\/(medicine|otc)\//.test(link) ? link.split("/")[1] : prescription ? "medicine" : "otc";
    const url = `${SOURCE_HOST}/${section}/${urlKey.toLowerCase()}`;
    if (seen.has(url)) continue;
    seen.add(url);
    candidates.push({ url, title: String(row.name).replace(/\s+/g, " ").trim() });
  }
  return candidates;
};

const searchApolloCatalog = async (ctx, allowedHosts) => {
  const query = buildApolloQuery(ctx.input);
  if (query.length < 2) return [];
  const body = { query, page: 1, productsPerPage: SEARCH_PAGE_SIZE, selSortBy: "relevance", filters: [], pincode: ctx.location?.pincode ?? "" };

  const post = async () => {
    const token = await guestToken(ctx, allowedHosts);
    return ctx.fetcher.fetchText(APOLLO_SEARCH_URL, {
      allowedHosts,
      signal: ctx.signal,
      priority: "high",
      method: "POST",
      kind: "api",
      body: JSON.stringify(body),
      headers: {
        ...SITE_HEADERS,
        "Content-Type": "application/json",
        Authorization: token.accessToken,
        "x-device-id": token.deviceId,
        "x-app-os": "web",
        "x-unique-session-id": "",
        "x-source-service": "PHARMA_AP_IN",
      },
    });
  };

  let page;
  try {
    page = await post();
  } catch (error) {
    // A token Apollo rejected early is worth exactly one fresh one.
    if (error?.code !== "http_403") throw error;
    tokenState.token = null;
    page = await post();
  }
  return parseApolloSearchRows(parseJson(page.text, "search"));
};

const sitemapAdapter = createSitemapAdapter({
  sourceId: "apollo",
  discovery: {
    roots: [`${SOURCE_HOST}/sitemap/sitemap-master.xml`],
    includeSitemap: (url) => /\/sitemap\/sitemap-pharma-(rx|otc)\.xml$/.test(url) || /\/sitemap\/sitemap-pharmacy-pharma-(rx|otc)-\d+\.xml$/.test(url),
    includeProduct: (url) => /^https:\/\/www\.apollopharmacy\.in\/(medicine|otc)\/[^/?#]+$/.test(url),
    nameFromUrl,
  },
  extract: extractApollo,
  webSearch: "off", // Apollo's own storefront search already covers what the sitemaps miss
});

/**
 * Candidates come from Apollo's live storefront search (finds products missing from the sitemaps) merged with the
 * sitemap index; either one alone is enough. The coordinator ranks them with the deterministic matcher.
 */
export const apolloAdapter = {
  ...sitemapAdapter,
  search: async (ctx) => {
    const allowedHosts = getSourceDefinition("apollo").allowedHosts;
    const [live, indexed] = await Promise.allSettled([searchApolloCatalog(ctx, allowedHosts), sitemapAdapter.search(ctx)]);
    if (live.status === "rejected") {
      console.warn(JSON.stringify({ event: "apollo.search_api_failed", code: live.reason?.code ?? null, message: live.reason?.message }));
    }
    const liveCandidates = live.status === "fulfilled" ? live.value : [];
    const indexCandidates = indexed.status === "fulfilled" ? indexed.value.candidates : [];
    const seen = new Set();
    const candidates = [...liveCandidates, ...indexCandidates].filter((candidate) => !seen.has(candidate.url) && seen.add(candidate.url));
    if (candidates.length > 0) return { candidates };
    if (indexed.status === "fulfilled") return indexed.value;
    throw live.status === "rejected" ? live.reason : indexed.reason;
  },
};
