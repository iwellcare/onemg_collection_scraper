const fs = require("node:fs/promises");
const path = require("node:path");
const { XMLParser } = require("fast-xml-parser");

const envFile = path.join(__dirname, ".env");
if (require("node:fs").existsSync(envFile)) process.loadEnvFile(envFile);

const sitemapUrl = process.env.SITEMAP_URL?.trim() || "https://www.1mg.com/sitemap.xml";
const outputDir = "./sitemaps";

const parser = new XMLParser();
const visited = new Set();

async function downloadSitemap(url) {
    if (visited.has(url)) return;
    visited.add(url);

    try {
        const response = await fetch(url);

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        const xml = await response.text();
        const filename = path.basename(new URL(url).pathname);

        await fs.writeFile(path.join(outputDir, filename), xml);

        console.log(`Downloaded: ${filename}`);

        const data = parser.parse(xml);

        if (data.sitemapindex) {
            let sitemaps = data.sitemapindex.sitemap;

            if (!Array.isArray(sitemaps)) {
                sitemaps = [sitemaps];
            }

            for (const sitemap of sitemaps) {
                await downloadSitemap(sitemap.loc);
            }
        }
    } catch (error) {
        console.error(`Failed: ${url}`, error.message);
    }
}

async function main() {
    await fs.mkdir(outputDir, { recursive: true });
    await downloadSitemap(sitemapUrl);
}

main();