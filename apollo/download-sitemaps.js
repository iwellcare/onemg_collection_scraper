const fs = require("node:fs/promises");
const path = require("node:path");
const { XMLParser } = require("fast-xml-parser");

const envFile = path.join(__dirname, ".env");
if (require("node:fs").existsSync(envFile)) process.loadEnvFile(envFile);

const sitemapUrl = process.env.SITEMAP_URL?.trim() || "https://www.apollopharmacy.in/sitemap/sitemap-pharma-rx.xml";
const sitemapUrl2 = process.env.SITEMAP_URL_2?.trim() || "https://www.apollopharmacy.in/sitemap/sitemap-pharma-otc.xml";

// Add more URLs here, or set SITEMAP_URLS in apollo/.env (comma-separated).
const envUrls = process.env.SITEMAP_URLS?.split(",").map((u) => u.trim()).filter(Boolean);
const sitemapUrls = [...new Set(envUrls?.length ? envUrls : [sitemapUrl, sitemapUrl2].filter(Boolean))];

const outputDir = path.join(__dirname, "sitemaps");

const HEADERS = {
    "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
    accept: "application/xml,text/xml;q=0.9,*/*;q=0.8",
};

const parser = new XMLParser();
const visited = new Set();
const stats = { downloaded: 0, failed: 0 };

async function downloadSitemap(url) {
    const cleanUrl = String(url ?? "").trim();
    if (!cleanUrl || visited.has(cleanUrl)) return;
    visited.add(cleanUrl);

    try {
        const response = await fetch(cleanUrl, { headers: HEADERS });

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        const xml = await response.text();
        const filename = path.basename(new URL(cleanUrl).pathname) || "sitemap.xml";

        await fs.writeFile(path.join(outputDir, filename), xml, "utf8");
        stats.downloaded += 1;

        console.log(`Downloaded: ${filename}`);

        const data = parser.parse(xml);

        if (data.sitemapindex?.sitemap) {
            const sitemaps = Array.isArray(data.sitemapindex.sitemap)
                ? data.sitemapindex.sitemap
                : [data.sitemapindex.sitemap];

            for (const sitemap of sitemaps) {
                await downloadSitemap(sitemap?.loc);
            }
        }
    } catch (error) {
        stats.failed += 1;
        console.error(`Failed: ${cleanUrl}`, error.message);
    }
}

async function main() {
    if (sitemapUrls.length === 0) {
        console.error("No sitemap URLs configured.");
        process.exitCode = 1;
        return;
    }

    await fs.mkdir(outputDir, { recursive: true });
    console.log(`Saving to: ${outputDir}`);
    console.log(`Root sitemaps (${sitemapUrls.length}):`, sitemapUrls);

    for (const url of sitemapUrls) {
        await downloadSitemap(url);
    }

    console.log(`Done. downloaded=${stats.downloaded} failed=${stats.failed}`);
}

main();