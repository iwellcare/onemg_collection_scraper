# 1mg Collection Scraper

Collects medicine data from 1mg product pages into MongoDB.

It works in two steps:

1. **Download the sitemaps:** `download-sitemaps.js` fetches the root sitemap and every nested sitemap into `./sitemaps`.
2. **Scrape the medicines:** `index.js` reads the product URLs from those sitemaps, opens each page, extracts the product data and saves one document per medicine into MongoDB.

The scraper is lightweight: plain Node.js with two dependencies (`mongodb` and `fast-xml-parser`). It needs no browser and no build step.

---

## Requirements

- **Node.js 20.12 or newer.** Node 24 is recommended. The scripts use the built-in `fetch` and `process.loadEnvFile`.
- **A MongoDB database:** local or hosted, such as Atlas.

## Setup

```bash
npm install
cp .env.example .env        # Windows PowerShell: Copy-Item .env.example .env
```

Then open `.env` and set at least:

- `SITEMAP_URL`: the root sitemap to download.
- `MONGODB_URI`: your MongoDB connection string.

All settings are described in [Configuration](#configuration).

## Usage

### 1. Download the sitemaps

```bash
npm run download:sitemaps
```

This saves `sitemap.xml` and every sitemap it links to into `./sitemaps`. Run it from the project folder. Re-run it whenever you want a fresh list of products.

The scraper only reads these files:

| Files | Contents | Used |
|---|---|---|
| `sitemap_drugs_N.xml` | Prescription and generic medicines (`/drugs/…`) | Yes, all of them |
| `sitemap_otc_N.xml` | Over-the-counter products (`/otc/…`) | Yes, filtered to medicines (see [OTC filtering](#otc-filtering)) |
| `sitemap_hi_*`, `sitemap_generics_*`, `sitemap_ayurveda_*`, others | Hindi duplicates, salt pages, articles | No |

### Choosing the sitemaps folder

`index.js` takes the sitemaps folder as its first argument. The path is relative to where you run the command, or absolute.

```bash
node index.js sitemaps
node index.js D:/data/my-sitemaps
npm start -- sitemaps            # with npm, pass arguments after --
```

If you don't pass a folder, the scraper asks for one:

```
Sitemaps folder name (Enter for "sitemaps"):
```

If the folder doesn't exist, the scraper stops with an error.

### 2. Try it without MongoDB

```bash
node index.js sitemaps --test    # or: npm test -- sitemaps
```

This scrapes the first 2 medicines of the first sitemap and writes them to `test-output.json`. MongoDB is not used. Use it to check that pages are still parsed correctly before a long run.

### 3. Run the scraper

```bash
node index.js sitemaps           # or: npm start -- sitemaps
```

The scraper prints a progress line every 15 seconds:

```
[1200/684419] saved=1100 skipped=80 failed=2 gone=18 | 4.1/s | ETA 46.3h
```

| Counter | Meaning |
|---|---|
| `saved` | Medicine saved to MongoDB |
| `skipped` | OTC product that is not a medicine (recorded, not saved as a medicine) |
| `failed` | Network or parse error; the page is retried on the next run |
| `gone` | The page no longer exists (404/410) |

**Stopping and resuming:**
- Press **Ctrl+C** to stop. Requests already in progress finish and are saved first.
- Press Ctrl+C a second time to force-quit.
- When you run the scraper again, the scraper skips pages it already saved or skipped and carries on with the rest. Failed pages are tried again.

**How long it takes:** there are roughly 680k product URLs. At the defaults (`CONCURRENCY=4`, `DELAY_MS=250`) a full run takes about 2 days. Raising `CONCURRENCY` makes it faster but makes the site more likely to rate-limit or block you. Increase it in small steps and watch the `failed` count.

### Override a setting for one run

Variables set in the shell take priority over `.env`:

```bash
LIMIT=50 TYPES=drugs node index.js sitemaps                  # bash
$env:LIMIT=50; $env:TYPES="drugs"; node index.js sitemaps    # PowerShell
```

---

## Configuration

All settings live in `.env`. See `.env.example` for a commented template.

| Variable | Default | Description |
|---|---|---|
| `SITEMAP_URL` | none | Root sitemap URL for `download-sitemaps.js` |
| `MONGODB_URI` | none (**required**) | MongoDB connection string |
| `DB_NAME` | `onemg` | Database name |
| `COLLECTION` | `medicines` | Collection for medicines |
| `SKIPPED_COLLECTION` | `skipped_otc` | Collection where filtered-out OTC products are recorded |
| `CONCURRENCY` | `4` | Number of pages fetched in parallel |
| `DELAY_MS` | `250` | Pause (ms) each worker takes between requests |
| `LIMIT` | `0` | Maximum URLs per run (`0` = all) |
| `TYPES` | `drugs,otc` | Which sitemaps to read |
| `OTC_CATEGORIES` | `OTX Medicine,Ayurveda,Homeopathy` | OTC top-level categories to keep |
| `OTC_EXCLUDED_SUBCATEGORIES` | `Personal Care` | Second-level categories to drop inside the kept ones |
| `REFRESH` | `false` | `true` re-scrapes pages that are already saved |
| `TEST_COUNT` | `2` | Number of medicines written by `--test` |

List values are comma-separated, for example `TYPES=drugs`.

### OTC filtering

The OTC sitemaps mix medicines with general retail products, such as protein powder, shampoo, devices, snacks and pet food. Every **drug** page is saved. An **OTC** page is saved only when both of these are true:

- its top-level category is in `OTC_CATEGORIES`;
- its second-level category is not in `OTC_EXCLUDED_SUBCATEGORIES`.

These are all the top-level OTC categories the site uses:

| Kept by default | Dropped by default |
|---|---|
| OTX Medicine, Ayurveda, Homeopathy | Vitamin & Supplements, Devices, Personal Care, Food & Nutrition, Pet Care |

A page's category is only known after it is fetched, so every OTC page is fetched once. Products that don't pass the filter are written to `SKIPPED_COLLECTION` (URL, name and category) and are not fetched again. If you later add a category to `OTC_CATEGORIES`, the pages skipped under it are fetched again on the next run.

To leave out OTC products entirely, set `TYPES=drugs`.

---

## Data saved

The collection holds one document per product page. Its `_id` is the page URL, so re-running updates documents instead of duplicating them.

```js
{
  _id: "https://…/drugs/dermikill-ct-cream-820575",
  url: "https://…/drugs/dermikill-ct-cream-820575",
  type: "drug",                         // "drug" | "otc"
  skuId: 820575,
  name: "Dermikill-CT Cream",
  manufacturer: { name, address },      // also: marketer, importer
  composition: "Ofloxacin (0.75% w/w) + Ornidazole (2.0% w/w) + …",
  genericUrl: "https://…/generics/…",
  packSize: "15 gm Cream",
  packForm: "tube",
  mrp: 70.31,
  sellingPrice: 62.9,
  discount: "11% off",
  inStock: false,
  availability: "sold_out",
  rxOtc: "rx",
  prescriptionRequired: true,
  category: ["RX", "DERMA"],
  therapeuticClass: "DERMA",
  storage: "Store below 30°C",
  images: ["https://…"],
  facts: [{ label: "Habit Forming", value: "No" }, …],
  sections: [                           // uses, benefits, side effects, how to use, safety advice, …
    { key: "productUses", title: "Uses of Dermikill-CT Cream", text: "• Skin infections" }, …
  ],
  faqs: [{ question, answer }, …],
  substitutes: [{ name, manufacturer }, …],
  breadcrumbs: ["Derma", "Topical Antibiotics …", "Dermikill-CT Cream"],
  lastmod: "2026-12-18",                // from the sitemap
  scrapedAt: ISODate("…"),
  httpStatus: 200,
  error: null                           // error message if the page failed
}
```

These fields are indexed: `skuId` and `name`.

Some useful queries:

```js
db.medicines.countDocuments({ error: null })                       // medicines saved
db.medicines.find({ error: { $ne: null } }, { error: 1 })          // failed or gone pages
db.medicines.find({ composition: /Paracetamol/i }, { name: 1, mrp: 1 })
db.skipped_otc.aggregate([{ $group: { _id: "$categoryL1", n: { $sum: 1 } } }])
```

---

## Notes

- **Prices are not for your PIN code.** MRP and selling price are what the page shows by default. Selling prices can depend on location and change often, so the page's default delivery PIN is not your PIN.
- **Throttling:** requests that get rate-limited (HTTP 429/403) or hit server errors (5xx) are retried up to 3 times with increasing waits. If `failed` keeps rising, lower `CONCURRENCY` or raise `DELAY_MS`.
- **Parsing:** product data is read from the JSON state embedded in each page (`window.__INITIAL_STATE__`). If the site changes its page structure, run `node index.js sitemaps --test` and check `test-output.json`.
- **Responsible use:** keep the request rate polite. Respect the site's robots.txt and terms of use, and how you may use the collected data.

## Project structure

```
.
├── download-sitemaps.js   # step 1: download sitemaps into ./sitemaps
├── index.js               # step 2: node index.js <sitemaps-folder> [--test]
├── sitemaps/              # downloaded sitemap XML files
├── .env.example           # configuration template (copy to .env)
└── package.json
```
