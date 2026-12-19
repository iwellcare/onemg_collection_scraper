/**
 * 1mg medicine collector.
 *
 * Reads every product URL from a sitemaps folder (sitemap_drugs_N.xml + sitemap_otc_N.xml, Hindi variants excluded),
 * fetches each page, reads `window.__INITIAL_STATE__` (same approach as pharma-scraper's tata1mg adapter) and
 * upserts one document per URL into MongoDB.
 *
 * Usage: copy .env.example to .env and fill it in, then `node index.js <sitemaps-folder>` (or `npm start -- <folder>`).
 *        Without a folder argument it asks for one.
 *        `node index.js <sitemaps-folder> --test` scrapes only the first 2 medicines of the first sitemap into
 *        test-output.json (MongoDB is not used).
 *
 * What is kept: every /drugs/ page, plus /otc/ pages whose 1mg top-level category is in OTC_CATEGORIES.
 * The category is only known after fetching the page, so other OTC pages are fetched once, then recorded in
 * SKIPPED_COLLECTION (url, name, category) and never fetched again — unless you add their category later.
 *
 * Resumable: a URL already saved without an error is skipped; failed URLs are retried on the next run.
 */

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline/promises");
const { MongoClient } = require("mongodb");

/* ------------------------------ config ------------------------------ */
// All settings come from .env (see .env.example); real environment variables override it.

const envFile = path.join(__dirname, ".env");
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const env = (name, fallback) => (process.env[name] ?? "").trim() || fallback;
const list = (name, fallback) => env(name, fallback).split(",").map((v) => v.trim()).filter(Boolean);

const MONGODB_URI = env("MONGODB_URI");
const DB_NAME = env("DB_NAME", "onemg");
const COLLECTION = env("COLLECTION", "medicines");
const SKIPPED_COLLECTION = env("SKIPPED_COLLECTION", "skipped_otc");
const CONCURRENCY = Number(env("CONCURRENCY", "4"));
const DELAY_MS = Number(env("DELAY_MS", "250"));
const LIMIT = Number(env("LIMIT", "0")) || Infinity;
const TYPES = list("TYPES", "drugs,otc");
const OTC_CATEGORIES = list("OTC_CATEGORIES", "OTX Medicine,Ayurveda,Homeopathy");
const OTC_EXCLUDED_SUBCATEGORIES = list("OTC_EXCLUDED_SUBCATEGORIES", "Personal Care");
const REFRESH = env("REFRESH", "false") === "true";
const TEST_COUNT = Number(env("TEST_COUNT", "2"));
const TEST_OUTPUT = path.join(__dirname, "test-output.json");

let SITEMAP_DIR; // set at startup from the first argument, or asked for
const BATCH_SIZE = 100;
const MAX_RETRIES = 3;

const HEADERS = {
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "en-IN,en-GB;q=0.9,en;q=0.8",
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ----------------------------- sitemaps ----------------------------- */

/** Adds every medicine URL in one sitemap file to `entries` (url → lastmod). */
function readSitemapFile(file, entries = new Map()) {
  const xml = fs.readFileSync(path.join(SITEMAP_DIR, file), "utf8");
  for (const block of xml.split("<url>").slice(1)) {
    const url = /<loc>\s*([^<\s]+)\s*<\/loc>/.exec(block)?.[1];
    if (!url || !/\/(drugs|otc)\//.test(url)) continue;
    entries.set(url, /<lastmod>([^<]+)<\/lastmod>/.exec(block)?.[1] ?? null);
  }
  return entries;
}

function readSitemapUrls() {
  const pattern = new RegExp(`^sitemap_(${TYPES.join("|")})_\\d+\\.xml$`);
  const files = fs.readdirSync(SITEMAP_DIR).filter((f) => pattern.test(f));
  const entries = new Map();
  for (const file of files) readSitemapFile(file, entries);
  console.log(`Sitemaps: ${files.length} files, ${entries.size} unique medicine URLs`);
  return entries;
}

/* ----------------------------- parsing ------------------------------ */

/** JSON object literal after `marker`, found by string-aware brace matching (never evaluated). */
function extractJsonAfterMarker(html, marker) {
  const at = html.indexOf(marker);
  if (at === -1) return null;
  const start = html.indexOf("{", at + marker.length);
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}" && --depth === 0) {
      try {
        return JSON.parse(html.slice(start, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** HTML fragment → plain text (block tags become line breaks). */
function text(value) {
  if (value === null || value === undefined) return null;
  const out = String(value)
    .replace(/<\s*(br|\/p|\/li|\/h\d|\/div|\/tr)\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, code) => {
      if (code[0] !== "#") return ENTITIES[code.toLowerCase()] ?? m;
      const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    })
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .replace(/•\n/g, "• ")
    .trim();
  return out || null;
}

/** "₹70.31" → 70.31 */
const rupees = (value) => {
  if (typeof value === "number") return value;
  const n = parseFloat(String(value ?? "").replace(/[^\d.]/g, ""));
  return Number.isFinite(n) ? n : null;
};

/** "A)MICRO LABS LIMITED" → "MICRO LABS LIMITED" */
const stripListLetter = (v) => v?.replace(/(^|[\s,;])[A-Z]\)\s*/g, "$1").trim() || null;
const company = (c) => (c?.name ? { name: stripListLetter(text(c.name)), address: stripListLetter(text(c.address)) } : null);

const images = (...lists) =>
  [...new Set(lists.flat().filter(Boolean).map((img) => (typeof img === "string" ? img : (img.high ?? img.mediumhigh ?? img.medium ?? img.url))).filter((s) => typeof s === "string" && s.startsWith("http")))];

const attributes = (widget) => (Array.isArray(widget?.attributesData) ? widget.attributesData : []).map((a) => ({ label: text(a?.label), value: text(a?.value) })).filter((a) => a.label && a.value);

function faqs(faq) {
  const items = Array.isArray(faq) ? faq : (faq?.questionsData ?? faq?.values ?? []);
  return (Array.isArray(items) ? items : [])
    .map((q) => ({
      question: text(q?.label ?? q?.question),
      answer: Array.isArray(q?.responses) ? q.responses.map((r) => text(r?.displayText ?? r?.value)).filter(Boolean).join("\n") : text(q?.answer ?? q?.displayText),
    }))
    .filter((q) => q.question);
}

const OTC_FIELDS = ["product_summary", "product_description", "product_spec_and_feature", "key_ingredients", "usage", "key_benefits", "directions_for_use", "dosage", "how_it_works", "side_effects", "precautions_warnings", "symptoms_deficiency", "quick_tips", "storage_handling"];

function otcFieldText(value) {
  if (typeof value === "string") return text(value);
  if (Array.isArray(value)) return value.map((v) => text(typeof v === "string" ? v : (v?.display_text ?? v?.displayText ?? v?.value))).filter(Boolean).join("\n") || null;
  return text(value?.display_text ?? value?.content ?? value?.displayText ?? value?.value);
}

function parseMedicine(html) {
  const state = extractJsonAfterMarker(html, "window.__INITIAL_STATE__");
  const isDrug = Boolean(state?.drugPageReducer);
  const reducer = state?.drugPageReducer ?? state?.otcPageReducer;
  const staticData = reducer?.staticData;
  const dynamic = reducer?.dynamicData ?? {};
  const sku = staticData?.sku;
  if (!sku?.name) throw new Error("product state not found on page");

  const price = dynamic.priceBox?.priceList?.[0] ?? {};
  const mixpanel = dynamic.mixpanelData ?? {};
  const sections = [];

  if (isDrug) {
    for (const [key, widget] of Object.entries(staticData)) {
      if (!widget || typeof widget !== "object" || Array.isArray(widget)) continue;
      if (key === "safetyAdvice" && Array.isArray(widget.warnings)) {
        sections.push({
          key,
          title: text(widget.header) || "Safety advice",
          items: widget.warnings.map((w) => ({ label: text(w?.imageCaption ?? w?.displayText), status: text(w?.tag?.label ?? w?.label) ?? undefined, text: text(w?.description) })).filter((w) => w.label),
        });
      } else if (key === "interactionWithDrugs") {
        sections.push({ key, title: text(widget.header), items: (widget.attributesData ?? []).map((i) => ({ drug: text(i?.header), severity: text(i?.severity), text: text(i?.actionExperience) })) });
      } else if (widget.header && typeof widget.content === "string") {
        const body = text(widget.content);
        // some widgets (e.g. interactionWithOthers) re-publish an earlier one; keep it once
        if (body && !sections.some((s) => s.text === body)) sections.push({ key, title: text(widget.header), text: body });
      }
    }
  } else {
    const general = staticData.generalDescriptionData;
    if (general?.content || sku.description) sections.push({ key: "description", title: text(general?.header ?? sku.description?.header) || "Product information", text: text(general?.content ?? sku.description?.display_text) });
    for (const key of OTC_FIELDS) {
      const body = sku[key] && otcFieldText(sku[key]);
      if (body) sections.push({ key, title: text(sku[key]?.header) || key.replace(/_/g, " "), text: body });
    }
  }

  const compositionHtml = sku.summary?.salt_composition?.display_text;
  const genericPath = typeof compositionHtml === "string" ? /href=['"]([^'"]+)['"]/i.exec(compositionHtml)?.[1] : null;

  return {
    type: isDrug ? "drug" : "otc",
    skuId: sku.id ?? dynamic.skuId ?? null,
    name: text(sku.name),
    slug: sku.slug ?? null,
    manufacturer: company(sku.manufacturer),
    marketer: company(sku.marketer),
    importer: company(sku.importer),
    composition: text(staticData.pageTitleData?.composition?.displayText ?? compositionHtml),
    genericUrl: genericPath ? new URL(genericPath, "https://www.1mg.com").href : null,
    packSize: dynamic.priceData?.packSizes ?? null,
    packForm: text(sku.pack_form?.display_text ?? sku.pack_form) ?? null,
    mrp: rupees(price.mrp?.price) ?? rupees(mixpanel.mrp),
    sellingPrice: rupees(price.discount?.price),
    discount: text(price.discount?.displayText),
    inStock: dynamic.priceData?.isSkuInStock ?? null,
    availability: mixpanel.sku_availability_status ?? null,
    rxOtc: mixpanel.rx_otc_type ?? null,
    prescriptionRequired: mixpanel.rx_otc_type ? mixpanel.rx_otc_type === "rx" : null,
    category: [mixpanel.category_l1, mixpanel.category_l2, mixpanel.category_l3].filter(Boolean),
    therapeuticClass: sku.therapeutic_class ?? null,
    storage: text(sku.storage_condition?.display_text),
    images: images(sku.images ?? [], staticData.pageTitleData?.imagesUrl ?? []),
    facts: [...attributes(staticData.generalInformation), ...attributes(staticData.factBoxData)],
    sections,
    faqs: [...faqs(staticData.faq), ...faqs(sku.faqs)],
    substitutes: (dynamic.productSubstitutes?.attributesData ?? []).map((s) => ({ name: text(s?.header), manufacturer: text(s?.subtitle)?.replace(/^by\s+/i, "") })).filter((s) => s.name),
    breadcrumbs: (Array.isArray(staticData.breadcrumbs) ? staticData.breadcrumbs : []).map((b) => text(b?.header ?? b?.name)).filter((b) => b && b !== "Home"),
  };
}

/* ----------------------------- fetching ----------------------------- */

async function fetchHtml(url) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(30_000) });
      if (res.ok) return { status: res.status, html: await res.text() };
      if (res.status === 404 || res.status === 410) return { status: res.status, html: null };
      if (attempt > MAX_RETRIES || (res.status < 500 && res.status !== 429 && res.status !== 403)) throw new Error(`HTTP ${res.status}`);
      // 429 / 403 / 5xx: back off harder each time (rate limiting)
      await sleep((res.status === 429 || res.status === 403 ? 30_000 : 3_000) * attempt);
    } catch (err) {
      if (attempt > MAX_RETRIES || /^HTTP/.test(err.message)) throw err;
      await sleep(2_000 * attempt);
    }
  }
}

/* ------------------------------- main ------------------------------- */

/** Drugs are always kept; OTC products only when their top-level category is in OTC_CATEGORIES. */
const isMedicine = (doc) =>
  doc.type === "drug" || (OTC_CATEGORIES.includes(doc.category?.[0]) && !OTC_EXCLUDED_SUBCATEGORIES.includes(doc.category?.[1]));

/** --test: first TEST_COUNT medicines of the first sitemap → TEST_OUTPUT (no MongoDB). */
async function runTest() {
  const file = `sitemap_${TYPES[0]}_1.xml`;
  const entries = readSitemapFile(file);
  const urls = [...entries.keys()].slice(0, TEST_COUNT);
  console.log(`Test: ${urls.length} medicines from ${file}`);
  const results = [];
  for (const url of urls) {
    const doc = { _id: url, url, lastmod: entries.get(url), scrapedAt: new Date() };
    try {
      const { status, html } = await fetchHtml(url);
      Object.assign(doc, html ? { ...parseMedicine(html), error: null } : { error: `HTTP ${status}` }, { httpStatus: status });
    } catch (err) {
      doc.error = err.message;
    }
    if (!doc.error && !isMedicine(doc)) {
      console.log(`  skipped  ${doc.name} (OTC category: ${doc.category[0] ?? "none"})`);
      continue;
    }
    console.log(`  ${doc.error ? "FAILED" : "ok"}  ${doc.name ?? url}${doc.error ? ` (${doc.error})` : ""}`);
    results.push(doc);
    if (DELAY_MS) await sleep(DELAY_MS);
  }
  fs.writeFileSync(TEST_OUTPUT, JSON.stringify(results, null, 2));
  console.log(`Saved ${results.length} medicines to ${TEST_OUTPUT}`);
}

async function main() {
  if (!MONGODB_URI) {
    console.error("MONGODB_URI is not set: copy .env.example to .env and fill it in.");
    process.exit(1);
  }
  const sitemap = readSitemapUrls();
  const client = new MongoClient(MONGODB_URI);
  await client.connect();
  const db = client.db(DB_NAME);
  const col = db.collection(COLLECTION);
  await col.createIndex({ skuId: 1 });
  await col.createIndex({ name: 1 });
  const skippedCol = db.collection(SKIPPED_COLLECTION);
  console.log(`MongoDB: ${db.databaseName}.${COLLECTION} (OTC kept: ${OTC_CATEGORIES.join(", ")})`);

  const done = new Set();
  let skippedBefore = 0;
  if (!REFRESH) {
    for await (const doc of col.find({ error: null }, { projection: { _id: 1 } })) done.add(doc._id);
    // OTC pages filtered out earlier are not fetched again, unless the filter now keeps their category
    for await (const doc of skippedCol.find({}, { projection: { category: 1 } })) {
      if (isMedicine({ type: "otc", category: doc.category })) continue;
      done.add(doc._id);
      skippedBefore += 1;
    }
  }
  const queue = [...sitemap.keys()].filter((u) => !done.has(u)).slice(0, LIMIT);
  console.log(`Already saved: ${done.size - skippedBefore}, already skipped (non-medicine OTC): ${skippedBefore}, to scrape now: ${queue.length}`);
  done.clear();

  const buffers = new Map([[col, []], [skippedCol, []]]);
  const stats = { ok: 0, skipped: 0, failed: 0, gone: 0 };
  const startedAt = Date.now();
  const total = queue.length;

  const flush = async (target) => {
    const batch = buffers.get(target);
    if (batch.length === 0) return;
    buffers.set(target, []);
    await target.bulkWrite(batch, { ordered: false });
  };
  const save = async (target, url, fields) => {
    const batch = buffers.get(target);
    batch.push({ updateOne: { filter: { _id: url }, update: { $set: { url, scrapedAt: new Date(), ...fields } }, upsert: true } });
    if (batch.length >= BATCH_SIZE) await flush(target);
  };

  const progress = setInterval(() => {
    const n = stats.ok + stats.skipped + stats.failed + stats.gone;
    const rate = n / ((Date.now() - startedAt) / 1000);
    const eta = rate > 0 ? ((total - n) / rate / 3600).toFixed(1) : "?";
    console.log(`[${n}/${total}] saved=${stats.ok} skipped=${stats.skipped} failed=${stats.failed} gone=${stats.gone} | ${rate.toFixed(1)}/s | ETA ${eta}h`);
  }, 15_000);

  let stopping = false;
  process.on("SIGINT", () => {
    if (stopping) process.exit(1);
    stopping = true;
    console.log("\nStopping after in-flight requests (Ctrl+C again to force)...");
  });

  let next = 0;
  const worker = async () => {
    while (!stopping && next < queue.length) {
      const url = queue[next++];
      try {
        const { status, html } = await fetchHtml(url);
        if (!html) {
          stats.gone += 1;
          await save(col, url, { lastmod: sitemap.get(url), error: `HTTP ${status}`, httpStatus: status });
          continue;
        }
        const medicine = parseMedicine(html);
        if (isMedicine(medicine)) {
          await save(col, url, { lastmod: sitemap.get(url), ...medicine, error: null, httpStatus: status });
          stats.ok += 1;
        } else {
          await save(skippedCol, url, { name: medicine.name, categoryL1: medicine.category[0] ?? null, category: medicine.category });
          stats.skipped += 1;
        }
      } catch (err) {
        stats.failed += 1;
        await save(col, url, { lastmod: sitemap.get(url), error: err.message });
      } finally {
        if (DELAY_MS) await sleep(DELAY_MS);
      }
    }
  };

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  clearInterval(progress);
  await flush(col);
  await flush(skippedCol);
  await client.close();
  console.log(`Done. saved=${stats.ok} skipped=${stats.skipped} failed=${stats.failed} gone=${stats.gone} in ${((Date.now() - startedAt) / 60000).toFixed(1)} min`);
}

/** Sitemaps folder from the first non-flag argument; asks for it when none is given. */
async function resolveSitemapDir() {
  let dir = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
  if (!dir) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    dir = (await rl.question("Sitemaps folder name (Enter for \"sitemaps\"): ")).trim() || "sitemaps";
    rl.close();
  }
  const resolved = path.resolve(dir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    console.error(`Sitemaps folder not found: ${resolved}`);
    process.exit(1);
  }
  return resolved;
}

async function start() {
  SITEMAP_DIR = await resolveSitemapDir();
  console.log(`Sitemaps folder: ${SITEMAP_DIR}`);
  await (process.argv.includes("--test") ? runTest() : main());
}

start().catch((err) => {
  console.error(err);
  process.exit(1);
});
