// Node.js 18+
// Usage:
//   node rendered-crawler.js --url https://example.com --out dist --depth 2 --concurrency 3 --wait networkidle2 --strip-scripts
//
// Flags:
//   --url <string>              Start URL (required)
//   --out <folder>              Output folder (default: dist)
//   --depth <number>            Max crawl depth (default: 2)
//   --concurrency <number>      Parallel tabs (default: 3)
//   --wait <event>              'load' | 'domcontentloaded' | 'networkidle0' | 'networkidle2' (default: networkidle2)
//   --same-origin               Restrict to same origin (default: on)
//   --no-same-origin            Allow off-origin links
//   --include <regex>           Only crawl URLs that match (optional)
//   --exclude <regex>           Skip URLs that match (optional)
//   --strip-scripts             Remove <script> tags before saving (optional)
//   --timeout <ms>              Nav timeout per page (default: 60000)

import fs from "node:fs/promises";
import path from "node:path";
import * as cheerio from "cheerio";
import puppeteer from "puppeteer";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, cur, i, arr) => {
    if (cur.startsWith("--")) {
      const key = cur.replace(/^--/, "");
      const val =
        arr[i + 1]?.startsWith("--") || arr[i + 1] === undefined
          ? true
          : arr[i + 1];
      acc.push([key, val]);
    }
    return acc;
  }, [])
);

const START_URL = args.url;
if (!START_URL) {
  console.error("Error: --url is required");
  process.exit(1);
}
const OUT_DIR = args.out || "dist";
const MAX_DEPTH = Number(args.depth ?? 2);
const CONCURRENCY = Number(args.concurrency ?? 3);
const WAIT_UNTIL = String(args.wait || "networkidle2");
const SAME_ORIGIN_ONLY = args["no-same-origin"] ? false : true;
const INCLUDE = args.include ? new RegExp(String(args.include)) : null;
const EXCLUDE = args.exclude ? new RegExp(String(args.exclude)) : null;
const STRIP_SCRIPTS = Boolean(args["strip-scripts"]);
const TIMEOUT = Number(args.timeout ?? 60000);

const start = new URL(START_URL);
const origin = start.origin;

const visited = new Set();
const queue = [{ url: start, depth: 0 }];

function isHtmlLike(url) {
  // skip obvious binary/static assets by extension
  return !/\.(png|jpe?g|gif|svg|webp|ico|pdf|zip|rar|7z|mp3|wav|ogg|mp4|webm|avi|mov|wmv|mkv|css|js|woff2?|ttf|eot|map)$/i.test(
    url.pathname
  );
}

function shouldVisit(u) {
  if (!u) return false;
  if (!isHtmlLike(u)) return false;
  if (SAME_ORIGIN_ONLY && u.origin !== origin) return false;
  if (INCLUDE && !INCLUDE.test(u.href)) return false;
  if (EXCLUDE && EXCLUDE.test(u.href)) return false;
  return true;
}

function outputPathFor(u) {
  let outPath = u.pathname;
  if (outPath.endsWith("/")) {
    outPath = path.join(outPath, "index.html");
  } else if (!path.extname(outPath)) {
    outPath = path.join(outPath, "index.html");
  }
  if (u.search) {
    const safe = u.search.replace(/[^\w-]+/g, "_").slice(0, 100);
    const dir = path.dirname(outPath);
    const base = path.basename(outPath, ".html");
    outPath = path.join(dir, `${base}${safe}.html`);
  }
  return path.join(OUT_DIR, outPath);
}

async function saveFile(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
}

function extractLinks(html, baseUrl) {
  const $ = cheerio.load(html);
  const urls = new Set();
  $("a[href]").each((_, el) => {
    const href = $(el).attr("href");
    if (!href) return;
    try {
      const u = new URL(href, baseUrl);
      u.hash = "";
      urls.add(u.href);
    } catch {}
  });
  // Optional canonical/prev/next discovery:
  $(
    "link[rel='canonical'][href], link[rel='next'][href], link[rel='prev'][href]"
  ).each((_, el) => {
    const href = $(el).attr("href");
    if (!href) return;
    try {
      const u = new URL(href, baseUrl);
      u.hash = "";
      urls.add(u.href);
    } catch {}
  });
  return [...urls].map((href) => new URL(href));
}

async function getRenderedHtml(page, stripScripts) {
  if (stripScripts) {
    await page.evaluate(() => {
      // remove inline & external scripts
      document.querySelectorAll("script").forEach((s) => s.remove());
      // optional: remove noscript (uncomment if you don't want it)
      // document.querySelectorAll("noscript").forEach((n) => n.remove());
    });
  }
  // get the post-DOM-manipulation HTML
  return await page.evaluate(() => document.documentElement.outerHTML);
}

async function crawlWorker(browser) {
  while (queue.length > 0) {
    const item = queue.shift();
    if (!item) break;
    const { url, depth } = item;
    const key = url.href;
    if (visited.has(key)) continue;
    visited.add(key);

    const page = await browser.newPage();
    try {
      const resp = await page.goto(url.href, {
        waitUntil: WAIT_UNTIL,
        timeout: TIMEOUT,
      });
      await page.waitForNetworkIdle({ idleTime: 15000, timeout: TIMEOUT });
      const ct = resp?.headers()["content-type"] || "";
      if (ct && !ct.includes("text/html")) {
        await page.close();
        continue;
      }

      const html = await getRenderedHtml(page, STRIP_SCRIPTS);
      const outPath = outputPathFor(url);
      await saveFile(outPath, html);
      console.log(`Saved: ${url.href} -> ${path.relative(OUT_DIR, outPath)}`);

      if (depth < MAX_DEPTH) {
        const links = extractLinks(html, url);
        for (const link of links) {
          if (shouldVisit(link) && !visited.has(link.href)) {
            queue.push({ url: link, depth: depth + 1 });
          }
        }
      }
    } catch (err) {
      console.warn(`Skip ${url.href}: ${err.message}`);
    } finally {
      await page.close();
    }
  }
}

async function main() {
  await fs.mkdir(OUT_DIR, { recursive: true });
  const browser = await puppeteer.launch({ headless: false }); // "new" is the default, but we can set it to false to see the browser in action
  try {
    const workers = Array.from({ length: CONCURRENCY }, () =>
      crawlWorker(browser)
    );
    await Promise.all(workers);
    console.log(`\nDone. Pages saved to: ${path.resolve(OUT_DIR)}`);
  } finally {
    await browser.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
