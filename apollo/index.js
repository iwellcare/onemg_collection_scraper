/**
 * Apollo Pharmacy medicine collector.
 *
 * Reads every product URL from a sitemaps folder (sitemap-pharmacy-pharma-rx-N.xml + sitemap-pharmacy-pharma-otc-N.xml),
 * fetches each page, decodes Next.js App Router React Flight payload (`self.__next_f.push(...)`) following the same
 * approach as apollo.js (`parsedState.pdp_<SKU>_` + own-SKU `pharma_pdp-<SKU>--<n>:<widget>` `ssrPdpPriceInfo`),
 * and upserts one document per URL into MongoDB using the EXACT same JSON key structure as 1mg's index.js.
 *
 * Usage:
 *   node apollo/index.js apollo/apollo/1
 *   node apollo/index.js apollo/apollo/1 --test
 *
 * Env:
 *   Loads apollo/.env if present, otherwise falls back to ../.env. Real environment variables override .env.
 *   Apollo-specific overrides (optional):
 *     APOLLO_TYPES=rx,otc
 *     APOLLO_CONCURRENCY=4             (defaults to CONCURRENCY / 4)
 *     APOLLO_DELAY_MS=100              (defaults to DELAY_MS / 100; adaptive backoff raises it on 429)
 *     APOLLO_OTC_CATEGORIES=           (empty = keep all OTC pages in the sitemap folder)
 *     APOLLO_OTC_EXCLUDED_SUBCATEGORIES=
 *     APOLLO_COLLECTION=apollo_medicines
 *     APOLLO_SKIPPED_COLLECTION=apollo_skipped_otc
 *     RETRY_FAILED=false               (false = skip ALL URLs that already exist in DB, even failed ones)
 *
 * Resumable: any URL already present in MongoDB is skipped/ignored (never overwritten when REFRESH=false).
 * Also checks MongoDB before each batch so multiple instances sharing one DB skip each other's URLs.
 */

const dns = require("node:dns");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline/promises");
const { MongoClient } = require("mongodb");

/* ------------------------------ config ------------------------------ */

const localEnvFile = path.join(__dirname, ".env");
const parentEnvFile = path.join(__dirname, "..", ".env");
if (fs.existsSync(localEnvFile)) process.loadEnvFile(localEnvFile);
else if (fs.existsSync(parentEnvFile)) process.loadEnvFile(parentEnvFile);

const env = (name, fallback) => (process.env[name] ?? "").trim() || fallback;
const list = (name, fallback = "") => env(name, fallback).split(",").map((v) => v.trim()).filter(Boolean);

const MONGODB_URI = "mongodb+srv://iwellnessai:Z47zIz4FHSm4U5m2@cluster0.gh31p.mongodb.net";
const DB_NAME = env("DB_NAME", "onemg");
const COLLECTION = env("APOLLO_COLLECTION", "apollo_medicines");
const SKIPPED_COLLECTION = env("APOLLO_SKIPPED_COLLECTION", "apollo_skipped_otc");
const CONCURRENCY = Number(env("APOLLO_CONCURRENCY") || env("CONCURRENCY", "4"));
const BASE_DELAY_MS = Number(env("APOLLO_DELAY_MS") || env("DELAY_MS", "100"));
const MAX_DELAY_MS = 2_500;
const LIMIT = Number(env("LIMIT", "0")) || Infinity;
const TYPES = list("APOLLO_TYPES", "rx,otc");
// Default empty so Apollo categories (different from 1mg's category names) are not accidentally skipped.
const OTC_CATEGORIES = list("APOLLO_OTC_CATEGORIES", "");
const OTC_EXCLUDED_SUBCATEGORIES = list("APOLLO_OTC_EXCLUDED_SUBCATEGORIES", "");
const REFRESH = env("REFRESH", "false") === "true";
const RETRY_FAILED = env("RETRY_FAILED", "false") === "true";
const TEST_COUNT = Number(env("TEST_COUNT", "2"));
const TEST_OUTPUT = path.join(__dirname, "test-output.json");

const SOURCE_HOST = "https://www.apollopharmacy.in";
const IMAGE_CDN = "https://images.apollo247.in/pub/media";
const STATE_MARKER = '"parsedState":{';
const PRODUCT_KEY = /^pdp_(.+)_$/;

let SITEMAP_DIR; // set at startup from the first argument, or asked for
const BATCH_SIZE = 50;
const DB_CHECK_BATCH = 200;
const MAX_RETRIES = 4;

const HEADERS = {
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "en-IN,en-GB;q=0.9,en;q=0.8",
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/* ----------------------------- sitemaps ----------------------------- */

function sitemapFilePattern() {
  return new RegExp(`^sitemap-pharmacy-pharma-(${TYPES.join("|")})-\\d+\\.xml$`);
}

/** Adds every product URL in one sitemap file to `entries` (url → lastmod). */
function readSitemapFile(file, entries = new Map()) {
  const xml = fs.readFileSync(path.join(SITEMAP_DIR, file), "utf8");
  for (const block of xml.split("<url>").slice(1)) {
    const url = /<loc>\s*([^<\s]+)\s*<\/loc>/.exec(block)?.[1];
    if (!url || !/\/(medicine|otc)\//.test(url)) continue;
    entries.set(url, /<lastmod>([^<]+)<\/lastmod>/.exec(block)?.[1] ?? null);
  }
  return entries;
}

function readSitemapUrls() {
  const pattern = sitemapFilePattern();
  const files = fs.readdirSync(SITEMAP_DIR).filter((f) => pattern.test(f)).sort((a, b) => {
    const pad = (s) => s.replace(/\d+/g, (n) => n.padStart(6, "0"));
    return pad(a).localeCompare(pad(b));
  });
  const entries = new Map();
  for (const file of files) readSitemapFile(file, entries);
  console.log(`Sitemaps: ${files.length} files, ${entries.size} unique medicine URLs`);
  return entries;
}

/* --------------------- Next.js Flight decoding ---------------------- */

/** Concatenates all `self.__next_f.push([1, "..."])` text chunks from a Next.js App Router HTML page. */
function extractFlightData(html) {
  const chunks = [];
  const re = /self\.__next_f\.push\(\[\s*1\s*,\s*("(?:\\.|[^"\\])*")\s*\]\)/g;
  let match;
  while ((match = re.exec(html)) !== null) {
    try {
      chunks.push(JSON.parse(match[1]));
    } catch {
      // skip malformed chunk
    }
  }
  return chunks.join("");
}

/** Parses React Flight lines (`<id>:<payload>`) into a Map keyed by hex row id. Uses byte offsets for `T` rows. */
function parseFlightRows(data) {
  const rows = new Map();
  const buf = Buffer.from(data, "utf8");
  let i = 0;

  while (i < buf.length) {
    const colon = buf.indexOf(0x3a /* : */, i);
    if (colon === -1) break;

    const id = buf.toString("ascii", i, colon);
    if (!/^[0-9a-f]+$/.test(id)) {
      const nl = buf.indexOf(0x0a /* \n */, i);
      if (nl === -1) break;
      i = nl + 1;
      continue;
    }

    const typeByte = buf[colon + 1];
    if (typeByte === 0x54 /* T */) {
      const comma = buf.indexOf(0x2c /* , */, colon + 2);
      if (comma === -1) break;
      const byteLen = parseInt(buf.toString("ascii", colon + 2, comma), 16);
      if (!Number.isFinite(byteLen) || byteLen < 0) {
        const nl = buf.indexOf(0x0a, colon + 1);
        if (nl === -1) break;
        i = nl + 1;
        continue;
      }
      const start = comma + 1;
      const end = Math.min(start + byteLen, buf.length);
      rows.set(id, { text: buf.toString("utf8", start, end) });
      i = end;
    } else if (typeByte === 0x49 /* I */ || typeByte === 0x48 /* H */ || typeByte === 0x44 /* D */ || typeByte === 0x57 /* W */ || typeByte === 0x45 /* E */) {
      const nl = buf.indexOf(0x0a, colon + 1);
      if (nl === -1) break;
      i = nl + 1;
    } else {
      const nl = buf.indexOf(0x0a, colon + 1);
      const end = nl === -1 ? buf.length : nl;
      rows.set(id, { json: buf.toString("utf8", colon + 1, end) });
      if (nl === -1) break;
      i = nl + 1;
    }
  }

  return rows;
}

function createFlightResolver(rows) {
  const parsed = new Map();
  const row = (id) => {
    if (parsed.has(id)) return parsed.get(id);
    const entry = rows.get(id);
    if (!entry) return undefined;
    let val;
    if ("json" in entry) {
      try {
        val = JSON.parse(entry.json);
      } catch {
        val = undefined;
      }
    } else if ("text" in entry) {
      val = entry.text;
    }
    parsed.set(id, val);
    return val;
  };

  const resolve = (value, depth = 0) => {
    if (depth > 12) return value;
    if (typeof value === "string") {
      if (value === "$undefined") return undefined;
      if (value.startsWith("$$")) return value.slice(1);
      const m = /^\$(?:L|@)?([0-9a-f]+)$/.exec(value);
      if (m && rows.has(m[1])) return resolve(row(m[1]), depth + 1);
      return value;
    }
    if (Array.isArray(value)) return value.map((v) => resolve(v, depth + 1));
    if (isPlainObject(value)) {
      const out = {};
      for (const [k, v] of Object.entries(value)) out[k] = resolve(v, depth + 1);
      return out;
    }
    return value;
  };

  return { row, resolve };
}

function findPropsWithParsedState(node) {
  if (!node || typeof node !== "object") return null;
  if (isPlainObject(node.parsedState)) return node;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findPropsWithParsedState(item);
      if (found) return found;
    }
    return null;
  }
  for (const v of Object.values(node)) {
    const found = findPropsWithParsedState(v);
    if (found) return found;
  }
  return null;
}

/** Finds Apollo's `parsedState`, own PDP slice (`pdp_<SKU>_`), SKU, and productDetails (mirrors apollo.js). */
function findApolloProductState(html) {
  const data = extractFlightData(html);
  const rows = parseFlightRows(data);
  if (rows.size === 0) throw new Error("Apollo flight data not found on page");
  const { row, resolve } = createFlightResolver(rows);

  for (const [id, entry] of rows) {
    if (!("json" in entry) || !entry.json.includes(STATE_MARKER)) continue;
    const state = findPropsWithParsedState(row(id))?.parsedState;
    if (!isPlainObject(state)) continue;
    for (const name of Object.keys(state)) {
      if (!PRODUCT_KEY.test(name)) continue;
      const pdp = resolve(state[name]);
      const details = isPlainObject(pdp?.productDetails) ? resolve(pdp.productDetails) : null;
      if (!isPlainObject(details) || !details.name) continue;
      const sku = String(details.sku ?? PRODUCT_KEY.exec(name)[1]);
      return { state, pdp, sku, details, resolve };
    }
  }
  throw new Error("Apollo product state (parsedState.pdp_<SKU>_) not found on page");
}

/** Own-SKU PDP price cards: widgets keyed `pharma_pdp-<SKU>--<n>:<widget>` carrying `ssrPdpPriceInfo` (mirrors apollo.js). */
function findApolloPriceInfo(state, sku, resolve) {
  const ownWidget = new RegExp(`^pharma_pdp-${escapeRegExp(sku)}--\\d+:`);
  const hits = [];
  for (const [key, widget] of Object.entries(state)) {
    if (!ownWidget.test(key) || !Array.isArray(widget?.cards)) continue;
    for (const card of widget.cards) {
      const info = isPlainObject(card) ? resolve(card.ssrPdpPriceInfo) : null;
      if (!isPlainObject(info) || info.mrp === undefined || info.mrp === null) continue;
      const mrp = rupees(info.mrp);
      if (mrp !== null) {
        hits.push({
          mrp,
          sellingPrice: rupees(info.sellingPrice),
          discount: info.discount ?? null,
        });
      }
    }
  }
  return hits;
}

/* ----------------------------- parsing ------------------------------ */

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeEntities(str) {
  return str.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, code) => {
    if (code[0] !== "#") return ENTITIES[code.toLowerCase()] ?? m;
    const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
    return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
  });
}

/** HTML fragment (including Apollo's double-encoded HTML strings) → plain text (block tags become line breaks). */
function text(value) {
  if (value === null || value === undefined) return null;
  // Decode once first so double-encoded tags like `&lt;p&gt;` become `<p>` before stripping.
  let raw = String(value);
  if (/&(?:amp;)?(?:lt|gt);/i.test(raw)) raw = decodeEntities(decodeEntities(raw));
  const out = decodeEntities(
    raw
      .replace(/<\s*(br|\/p|\/li|\/h\d|\/div|\/tr)\s*\/?>/gi, "\n")
      .replace(/<li[^>]*>/gi, "• ")
      .replace(/<[^>]*>/g, "")
  )
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .replace(/•\n/g, "• ")
    .trim();
  return out || null;
}

/** "₹70.31" or 70.31 → 70.31 */
const rupees = (value) => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const n = parseFloat(String(value ?? "").replace(/[^\d.]/g, ""));
  return Number.isFinite(n) ? n : null;
};

const toAbsoluteImage = (img) => {
  const raw = typeof img === "string" ? img : (img?.imageUrl ?? img?.url ?? img?.high ?? img?.medium);
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) return trimmed;
  if (trimmed.startsWith("/")) return `${IMAGE_CDN}${trimmed}`;
  return null;
};

const images = (...lists) => [...new Set(lists.flat().filter(Boolean).map(toAbsoluteImage).filter(Boolean))];

/** "15" + "ml" → "15 ml"; "10" + "Tablet" → "10 Tablet"; matches 1mg's packSize style. */
function formatPackSize(details) {
  const size = text(details.pack_size);
  if (!size) return null;
  const unit = text(details.unit_of_measurement);
  if (unit) return `${size} ${unit}`;
  const form = text(details.product_form ?? details.dosage_forms);
  if (form && /^\d+(?:\.\d+)?$/.test(size)) return `${size} ${form}`;
  return size;
}

function parseJsonMaybe(value) {
  if (!value) return null;
  if (typeof value === "object") return value;
  if (typeof value !== "string") return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function buildSafetyItems(npo) {
  const defs = [
    ["Alcohol", npo.AlcoholTag, null],
    ["Pregnancy", npo.PregnancyTag, null],
    ["Breast feeding", npo.BreastfeedingMothersTag, null],
    ["Driving", npo.DrivingTag, null],
    ["Kidney", npo.KidneyTag, null],
    ["Liver", npo.LiverTag, null],
    ["Heart", npo.HeartTag, npo.HeartContent],
    ["Geriatrics", npo.GeriatricsTag, npo.GeriatricsContent],
    ["Children (<12 yrs)", npo.SafeForChildrenBelow12yearsTag, null],
  ];
  return defs
    .map(([label, tag, content]) => {
      const status = text(tag);
      const body = text(content);
      if (!status && !body) return null;
      const item = { label };
      if (status) item.status = status;
      item.text = body ?? status;
      return item;
    })
    .filter(Boolean);
}

function buildDrugInteractions(npo) {
  const parsed = parseJsonMaybe(npo.drugDrugInteraction);
  const items = Array.isArray(parsed?.interactions) ? parsed.interactions : [];
  return {
    title: text(parsed?.title) || "Drug-Drug Interactions",
    items: items
      .map((i) => ({
        drug: text(i?.rightHeader ?? i?.drug),
        severity: text(i?.severity ?? i?.severityLabel ?? i?.interactionType),
        text: text(i?.description ?? i?.message ?? i?.text ?? i?.actionExperience),
      }))
      .filter((i) => i.drug),
    saltUrl: items.find((i) => typeof i?.pdpSaltNameLeftUrl === "string")?.pdpSaltNameLeftUrl ?? null,
    message: text(parsed?.message),
  };
}

function buildFaqs(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    const items = Array.isArray(list) ? list : (parseJsonMaybe(list) ?? []);
    if (!Array.isArray(items)) continue;
    for (const q of items) {
      const question = text(q?.field_question ?? q?.question ?? q?.label);
      const answer = text(q?.field_answer ?? q?.answer ?? q?.displayText);
      if (!question || seen.has(question.toLowerCase())) continue;
      seen.add(question.toLowerCase());
      out.push({ question, answer });
    }
  }
  return out;
}

function formatDiscount(mrp, sellingPrice, rawDiscount) {
  if (rawDiscount !== null && rawDiscount !== undefined && String(rawDiscount).trim()) {
    const s = text(rawDiscount);
    if (s && s !== "0" && s !== "0%") return s;
  }
  if (mrp !== null && sellingPrice !== null && mrp > 0 && sellingPrice < mrp) {
    const pct = Math.round(((mrp - sellingPrice) / mrp) * 100);
    if (pct > 0) return `${pct}% off`;
  }
  return null;
}

function parseMedicine(html, pageUrl) {
  const { state, pdp, sku, details, resolve } = findApolloProductState(html);
  const npo = isPlainObject(details.PharmaOverview?.NewPharmaOverview) ? details.PharmaOverview.NewPharmaOverview : {};
  const isPrescription =
    String(details.is_prescription_required) === "1" ||
    String(details.is_prescription_required).toLowerCase() === "true" ||
    String(npo.PrescriptionRequired ?? "").toLowerCase() === "yes";
  const isDrug = new URL(pageUrl).pathname.startsWith("/medicine/");

  // Price reconciliation mirrors apollo.js: own-SKU ssrPdpPriceInfo vs catalogue productDetails.price / special_price.
  // Circle membership prices (`dualPriceInfo.circlePrice`) and coupons are intentionally never used.
  const priceHits = findApolloPriceInfo(state, sku, resolve);
  const distinctMrps = [...new Set(priceHits.map((h) => h.mrp))];
  const catalogMrp = rupees(details.price);

  let mrp = null;
  if (distinctMrps.length === 1) {
    mrp = catalogMrp !== null && catalogMrp !== distinctMrps[0] ? null : distinctMrps[0];
  } else if (distinctMrps.length === 0) {
    mrp = catalogMrp;
  }

  const sellingCandidates = [
    ...priceHits.map((h) => h.sellingPrice).filter((v) => v !== null),
    ...(rupees(details.special_price) !== null ? [rupees(details.special_price)] : []),
  ];
  const distinctSelling = [...new Set(sellingCandidates)];
  let sellingPrice = distinctSelling.length === 1 ? distinctSelling[0] : (sellingCandidates[0] ?? null);
  if (mrp !== null && sellingPrice !== null && sellingPrice > mrp) sellingPrice = mrp;
  const rawDiscount = priceHits.find((h) => h.discount !== null)?.discount ?? null;

  // Sections (exact 1mg shape: `{ key, title, text }` or `{ key, title, items }`)
  const sections = [];
  const pushTextSection = (key, title, value) => {
    const body = text(value);
    if (body && !sections.some((s) => s.text === body)) sections.push({ key, title, text: body });
  };

  const drugInteractions = buildDrugInteractions(npo);

  if (isDrug) {
    pushTextSection("productIntroduction", "Product introduction", npo.AboveTheFoldContent ?? details.product_information);
    pushTextSection("productUses", "Uses", npo.Uses ?? details.uses);
    pushTextSection("key_benefits", "Key benefits", details.key_benefits);
    pushTextSection("sideEffect", "Side effects", npo.SideEffects ?? npo.sideEffects?.message ?? details.side_effects);
    pushTextSection("howToUse", "How to use", npo.HowToTake ?? npo.directionForUse?.message ?? details.direction_for_use_dosage ?? details.dosage);
    pushTextSection("missedDose", "Missed dose", npo.missedDose);
    const safetyItems = buildSafetyItems(npo);
    if (safetyItems.length > 0) sections.push({ key: "safetyAdvice", title: "Safety advice", items: safetyItems });
    if (drugInteractions.items.length > 0) {
      sections.push({ key: "interactionWithDrugs", title: drugInteractions.title, items: drugInteractions.items });
    } else if (drugInteractions.message) {
      pushTextSection("interactionWithDrugs", drugInteractions.title, drugInteractions.message);
    }
    const foodInt = parseJsonMaybe(npo.drugFoodInteraction);
    pushTextSection("drugFoodInteraction", text(foodInt?.title) || "Drug-Food Interactions", npo.drugFoodInteractionSum ?? foodInt?.message);
    const diseaseInt = parseJsonMaybe(npo.drugDiseaseInteraction);
    pushTextSection("drugDiseaseInteraction", text(diseaseInt?.title) || "Drug-Diseases Interactions", npo.drugDiseaseInteractionSum ?? diseaseInt?.message);
    pushTextSection("precautions_warnings", "Precautions and warnings", details.precautions_and_warnings ?? details.safety_information);
    pushTextSection("quickTips", "Quick tips", details.quick_tips);
  } else {
    pushTextSection("description", "Product information", details.product_information);
    pushTextSection("key_ingredients", "Key ingredients", details.key_ingredient);
    pushTextSection("key_benefits", "Key benefits", details.key_benefits);
    pushTextSection("directions_for_use", "Directions for use", details.direction_for_use_dosage);
    pushTextSection("dosage", "Dosage", details.dosage);
    pushTextSection("safety_information", "Safety information", details.safety_information);
    pushTextSection("side_effects", "Side effects", details.side_effects);
    pushTextSection("precautions_warnings", "Precautions and warnings", details.precautions_and_warnings);
    pushTextSection("quick_tips", "Quick tips", details.quick_tips);
    const safetyItems = buildSafetyItems(npo);
    if (safetyItems.length > 0) sections.push({ key: "safetyAdvice", title: "Safety advice", items: safetyItems });
  }

  // Composition & genericUrl
  const moleculeName = text(npo.MoleculeName);
  const strength = text(details.strength);
  let composition = text(details.generic_name) ?? moleculeName ?? text(details.key_ingredient) ?? text(npo.synonym) ?? null;
  if (composition && strength && !composition.toLowerCase().includes(strength.toLowerCase()) && details.generic_name) {
    composition = `${composition} (${strength})`;
  }
  const saltPath = drugInteractions.saltUrl ?? (moleculeName ? `/salt/${encodeURIComponent(moleculeName)}` : null);
  const genericUrl = saltPath ? new URL(saltPath, SOURCE_HOST).href : null;

  // Company objects (exact 1mg `{ name, address } | null` shape)
  const mfgName = text(details.manufacturer);
  const marketerAddr = text(details.marketer_address);
  const importerName = text(details.importer_name);
  const importerAddr = text(details.importer_address);

  const manufacturer = mfgName ? { name: mfgName, address: null } : null;
  const marketer = marketerAddr ? { name: mfgName, address: marketerAddr } : null;
  const importer = importerName ? { name: importerName, address: importerAddr } : null;

  // Storage
  const storage = text(npo.StoragePlace) ?? text(details.storage_temp_range) ?? text(npo.Storage) ?? null;

  // Facts (exact 1mg `{ label, value }` array shape)
  const facts = [];
  const pushFact = (label, value) => {
    const v = text(value);
    if (label && v && !facts.some((f) => f.label.toLowerCase() === label.toLowerCase())) {
      facts.push({ label, value: v });
    }
  };
  pushFact("Contains", composition);
  pushFact("Manufacturer", mfgName);
  pushFact("Storage", storage);
  if (Array.isArray(npo.ImportantFacts)) {
    for (const f of npo.ImportantFacts) pushFact(text(f?.title), f?.content);
  }
  pushFact("Habit Forming", npo.HabitForming);
  pushFact("Therapeutic Class", details.subcategory ?? details.classifier_1);
  pushFact("Schedule", npo.ScheduleDrug ?? details.schedule_information);
  pushFact("Country of Origin", details.country_of_origin);

  // Stock & availability
  const isDiscontinued = String(details.is_discontinued) === "1" || details.is_discontinued === true;
  const inStock = isDiscontinued ? false : (typeof details.is_in_stock === "number" ? details.is_in_stock === 1 : (typeof pdp.isOutOfStock === "boolean" ? !pdp.isOutOfStock : null));
  const availability = isDiscontinued ? "discontinued" : (inStock === true ? "in_stock" : inStock === false ? "sold_out" : null);

  // Substitutes (exact 1mg `{ name, manufacturer }` shape)
  const subList = Array.isArray(pdp.productSubstitutes?.products) ? pdp.productSubstitutes.products : [];
  const substitutes = subList
    .map((s) => ({ name: text(s?.name), manufacturer: text(s?.manufacturer) }))
    .filter((s) => s.name);

  // Breadcrumbs (exact 1mg string[] shape)
  const breadcrumbs = (Array.isArray(details.breadcrumbs) ? details.breadcrumbs : [])
    .map((b) => text(typeof b === "string" ? b : (b?.title ?? b?.name)))
    .filter((b) => b && b !== "Home");

  // Category & slug
  const category = [...new Set([text(details.classifier_1), text(details.classifier_2), text(details.classifier_3)].filter(Boolean))];
  const slug = new URL(pageUrl).pathname;

  // Return EXACT same keys as 1mg's index.js
  return {
    type: isDrug ? "drug" : "otc",
    skuId: details.id ?? details.sku ?? sku ?? null,
    name: text(details.name),
    slug,
    manufacturer,
    marketer,
    importer,
    composition,
    genericUrl,
    packSize: formatPackSize(details),
    packForm: text(details.pack_form) ?? text(details.product_form) ?? null,
    mrp,
    sellingPrice,
    discount: formatDiscount(mrp, sellingPrice, rawDiscount),
    inStock,
    availability,
    rxOtc: isPrescription ? "rx" : "otc",
    prescriptionRequired: isPrescription,
    category,
    therapeuticClass: text(details.subcategory ?? details.classifier_1) ?? null,
    storage,
    images: images(details.image ?? [], details["images_&_videos"] ?? []),
    facts,
    sections,
    faqs: buildFaqs(details.faqs, npo.CompositionContentFAQs),
    substitutes,
    breadcrumbs,
  };
}

/* ----------------------------- fetching ----------------------------- */

// Shared adaptive rate-limit state across all workers so a single 429 doesn't cause
// every worker to pile on and trigger cascading 90s–180s stalls.
const rateState = {
  cooldownUntil: 0,
  delayMs: BASE_DELAY_MS,
  okStreak: 0,
  hits429: 0,
};

function parseRetryAfterMs(headerVal) {
  if (!headerVal) return null;
  const secs = Number(headerVal);
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  const dateMs = Date.parse(headerVal);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  return null;
}

async function waitForCooldown() {
  const wait = rateState.cooldownUntil - Date.now();
  if (wait > 0) await sleep(wait);
}

function recordRateLimit(attempt, retryAfterHeader) {
  rateState.hits429 += 1;
  rateState.okStreak = 0;
  // Smoothly slow down to avoid repeatedly hitting Apollo's /medicine/ burst cap.
  rateState.delayMs = Math.min(MAX_DELAY_MS, Math.max(BASE_DELAY_MS, rateState.delayMs) + 250);
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader);
  // Honor Retry-After if Apollo sends it; otherwise use compact backoff (5s → 10s → 20s → 30s).
  const backoffMs = retryAfterMs !== null
    ? Math.min(60_000, Math.max(1_000, retryAfterMs))
    : Math.min(30_000, 5_000 * 2 ** (attempt - 1));
  const until = Date.now() + backoffMs;
  if (until > rateState.cooldownUntil) rateState.cooldownUntil = until;
}

function recordSuccess() {
  rateState.okStreak += 1;
  if (rateState.okStreak >= 10 && rateState.delayMs > BASE_DELAY_MS) {
    rateState.okStreak = 0;
    rateState.delayMs = Math.max(BASE_DELAY_MS, rateState.delayMs - 25);
  }
}

async function fetchHtml(url) {
  for (let attempt = 1; ; attempt += 1) {
    await waitForCooldown();
    try {
      const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(30_000) });
      if (res.ok) {
        const html = await res.text();
        if (html.length < 5_000 && attempt <= MAX_RETRIES) {
          await sleep(1_500 * attempt);
          continue;
        }
        recordSuccess();
        return { status: res.status, html };
      }
      if (res.status === 404 || res.status === 410) return { status: res.status, html: null };
      if (attempt > MAX_RETRIES || (res.status < 500 && res.status !== 429 && res.status !== 403)) {
        throw new Error(`HTTP ${res.status}`);
      }
      if (res.status === 429 || res.status === 403) {
        recordRateLimit(attempt, res.headers.get("retry-after"));
      } else {
        await sleep(2_000 * attempt);
      }
    } catch (err) {
      if (attempt > MAX_RETRIES || /^HTTP/.test(err.message)) throw err;
      await sleep(1_500 * attempt);
    }
  }
}

/* ------------------------------- main ------------------------------- */

/** Keep all drugs; for OTC only filter when APOLLO_OTC_CATEGORIES is explicitly configured. */
const isMedicine = (doc) => {
  if (doc.type === "drug" || OTC_CATEGORIES.length === 0) return true;
  return OTC_CATEGORIES.includes(doc.category?.[0]) && !OTC_EXCLUDED_SUBCATEGORIES.includes(doc.category?.[1]);
};

/** --test: first TEST_COUNT medicines of the first matching sitemap → TEST_OUTPUT (no MongoDB). */
async function runTest() {
  const pattern = sitemapFilePattern();
  const files = fs.readdirSync(SITEMAP_DIR).filter((f) => pattern.test(f)).sort((a, b) => {
    const pad = (s) => s.replace(/\d+/g, (n) => n.padStart(6, "0"));
    return pad(a).localeCompare(pad(b));
  });
  if (files.length === 0) {
    console.error(`No matching Apollo sitemap files found in ${SITEMAP_DIR}`);
    process.exit(1);
  }
  const file = files[0];
  const entries = readSitemapFile(file);
  const urls = [...entries.keys()].slice(0, TEST_COUNT);
  console.log(`Test: ${urls.length} medicines from ${file}`);
  const results = [];
  for (const url of urls) {
    const doc = { _id: url, url, lastmod: entries.get(url), scrapedAt: new Date() };
    try {
      const { status, html } = await fetchHtml(url);
      Object.assign(doc, html ? { ...parseMedicine(html, url), error: null } : { error: `HTTP ${status}` }, { httpStatus: status });
    } catch (err) {
      doc.error = err.message;
    }
    if (!doc.error && !isMedicine(doc)) {
      console.log(`  skipped  ${doc.name} (OTC category: ${doc.category[0] ?? "none"})`);
      continue;
    }
    console.log(`  ${doc.error ? "FAILED" : "ok"}  ${doc.name ?? url}${doc.error ? ` (${doc.error})` : ""}`);
    results.push(doc);
    if (BASE_DELAY_MS) await sleep(BASE_DELAY_MS);
  }
  fs.writeFileSync(TEST_OUTPUT, JSON.stringify(results, null, 2));
  console.log(`Saved ${results.length} medicines to ${TEST_OUTPUT}`);
}

async function main() {
  if (!MONGODB_URI) {
    console.error("MONGODB_URI is not set: add it to apollo/.env or ../.env.");
    process.exit(1);
  }
  if (MONGODB_URI.startsWith("mongodb+srv://")) {
    try {
      dns.setServers(["8.8.8.8", "1.1.1.1"]);
    } catch {
      // keep system DNS if custom servers cannot be set
    }
  }
  const sitemap = readSitemapUrls();
  const client = new MongoClient(MONGODB_URI);
  await client.connect();
  const db = client.db(DB_NAME);
  const col = db.collection(COLLECTION);
  await col.createIndex({ skuId: 1 });
  await col.createIndex({ name: 1 });
  const skippedCol = db.collection(SKIPPED_COLLECTION);
  console.log(`MongoDB: ${db.databaseName}.${COLLECTION} (OTC filter: ${OTC_CATEGORIES.length ? OTC_CATEGORIES.join(", ") : "ALL"}, concurrency=${CONCURRENCY}, delay=${BASE_DELAY_MS}ms, retryFailed=${RETRY_FAILED})`);

  const done = new Set();
  let skippedBefore = 0;
  if (!REFRESH) {
    // Default: skip EVERY URL that already exists in DB (ignore duplicates & already-recorded rows).
    // Set RETRY_FAILED=true to only skip rows with error: null.
    const existingFilter = RETRY_FAILED ? { error: null } : {};
    for await (const doc of col.find(existingFilter, { projection: { _id: 1 } })) done.add(doc._id);
    for await (const doc of skippedCol.find({}, { projection: { category: 1 } })) {
      if (isMedicine({ type: "otc", category: doc.category })) continue;
      done.add(doc._id);
      skippedBefore += 1;
    }
  }
  const queue = [...sitemap.keys()].filter((u) => !done.has(u)).slice(0, LIMIT);
  console.log(`Already in DB: ${done.size - skippedBefore}, already skipped (non-medicine OTC): ${skippedBefore}, to scrape now: ${queue.length}`);
  done.clear();

  const buffers = new Map([[col, []], [skippedCol, []]]);
  const stats = { ok: 0, skipped: 0, existing: 0, failed: 0, gone: 0 };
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
    const payload = { url, scrapedAt: new Date(), ...fields };
    // Never overwrite already-existing records when REFRESH=false and RETRY_FAILED=false.
    const update = (!REFRESH && !RETRY_FAILED) ? { $setOnInsert: payload } : { $set: payload };
    batch.push({ updateOne: { filter: { _id: url }, update, upsert: true } });
    if (batch.length >= BATCH_SIZE) await flush(target);
  };

  const progress = setInterval(() => {
    const n = stats.ok + stats.skipped + stats.existing + stats.failed + stats.gone;
    const elapsedSec = Math.max(0.001, (Date.now() - startedAt) / 1000);
    const rate = n / elapsedSec;
    const eta = rate > 0 ? ((total - n) / rate / 3600).toFixed(1) : "?";
    console.log(`[${n}/${total}] saved=${stats.ok} existing=${stats.existing} skipped=${stats.skipped} failed=${stats.failed} gone=${stats.gone} 429s=${rateState.hits429} delay=${rateState.delayMs}ms | ${rate.toFixed(1)}/s | ETA ${eta}h`);
  }, 15_000);

  let stopping = false;
  process.on("SIGINT", () => {
    if (stopping) process.exit(1);
    stopping = true;
    console.log("\nStopping after in-flight requests (Ctrl+C again to force)...");
  });

  // Live batch loader: re-checks MongoDB before dispensing each chunk so parallel machines
  // sharing this DB skip URLs inserted by another instance after startup.
  let cursor = 0;
  let ready = [];
  let refillPromise = null;
  const nextUrl = async () => {
    while (!stopping) {
      if (ready.length > 0) return ready.shift();
      if (cursor >= queue.length) return null;
      if (!refillPromise) {
        refillPromise = (async () => {
          const chunk = queue.slice(cursor, cursor + DB_CHECK_BATCH);
          cursor += chunk.length;
          if (!REFRESH && chunk.length > 0) {
            const filter = RETRY_FAILED
              ? { _id: { $in: chunk }, error: null }
              : { _id: { $in: chunk } };
            const found = await col.find(filter, { projection: { _id: 1 } }).toArray();
            const exists = new Set(found.map((d) => d._id));
            if (exists.size > 0) {
              stats.existing += exists.size;
              ready.push(...chunk.filter((u) => !exists.has(u)));
              return;
            }
          }
          ready.push(...chunk);
        })().finally(() => {
          refillPromise = null;
        });
      }
      await refillPromise;
    }
    return null;
  };

  const worker = async () => {
    while (!stopping) {
      const url = await nextUrl();
      if (!url) break;
      try {
        const { status, html } = await fetchHtml(url);
        if (!html) {
          stats.gone += 1;
          await save(col, url, { lastmod: sitemap.get(url), error: `HTTP ${status}`, httpStatus: status });
          continue;
        }
        const medicine = parseMedicine(html, url);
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
        if (rateState.delayMs > 0) await sleep(rateState.delayMs);
      }
    }
  };

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  clearInterval(progress);
  await flush(col);
  await flush(skippedCol);
  await client.close();
  console.log(`Done. saved=${stats.ok} existing=${stats.existing} skipped=${stats.skipped} failed=${stats.failed} gone=${stats.gone} 429s=${rateState.hits429} in ${((Date.now() - startedAt) / 60000).toFixed(1)} min`);
}

/** Sitemaps folder from the first non-flag argument; asks for it when none is given. */
async function resolveSitemapDir() {
  let dir = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
  if (!dir) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    dir = (await rl.question("Sitemaps folder name (Enter for \"apollo\"): ")).trim() || "apollo";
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
