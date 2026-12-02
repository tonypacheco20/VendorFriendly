#!/usr/bin/env node
/**
 * VendorFriendly price sync (no dependencies, Node 18+).
 *
 * Downloads the Pokémon (TCGplayer category 3) data from tcgcsv.com, a free public mirror of
 * TCGplayer's catalog and daily market prices, and writes compact same-origin JSON the app can read:
 *   prices/index.json     every set (group) that has cards: id, name, abbreviation, published date, card count
 *   prices/<groupId>.json every card in that set with its prices per printing (Normal, Holofoil, ...)
 *
 * Being polite to tcgcsv.com (see https://tcgcsv.com/faq):
 *   - one request at a time, 250 ms apart, identifying User-Agent, retries with back-off
 *   - exits immediately when their "last-updated.txt" matches what we already have (they refresh once a day)
 *   - a set's product list (names, numbers) is only re-downloaded when TCGplayer says the set changed
 * Prices are integer cents. Sealed products and anything without a card number are skipped.
 *
 * Usage: node scripts/fetch-prices.mjs [--force] [--out=prices] [--only=2377,2464] [--delay=250]
 */
import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, "").split("="); return [k, v === undefined ? true : v]; }));
const OUT = String(args.out || "prices");
const DELAY = Number(args.delay || 250);
const ONLY = args.only ? new Set(String(args.only).split(",").map(Number)) : null;
const BASE = "https://tcgcsv.com";
const CATEGORY = 3;
const UA = "VendorFriendly-price-sync/1.0 (+https://github.com/tonypacheco20/VendorFriendly; hobby inventory app, one run a day)";
const MAX_FAILED_GROUPS = 5;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastReq = 0;
async function get(path, { text = false } = {}) {
  let err;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const wait = lastReq + DELAY - Date.now();
    if (wait > 0) await sleep(wait);
    lastReq = Date.now();
    try {
      const res = await fetch(BASE + path, { headers: { "user-agent": UA, accept: text ? "text/plain" : "application/json" } });
      if (res.status === 429 || res.status >= 500) throw new Error("HTTP " + res.status);
      if (!res.ok) throw new Error("HTTP " + res.status + " for " + path);
      return text ? (await res.text()).trim() : await res.json();
    } catch (e) {
      err = e;
      await sleep(1000 * attempt * attempt);
    }
  }
  throw new Error("giving up on " + path + ": " + (err && err.message));
}

const cents = (x) => (x === null || x === undefined || !Number.isFinite(Number(x)) ? null : Math.round(Number(x) * 100));
const ext = (p, name) => { const e = (p.extendedData || []).find((x) => x.name === name); return e ? String(e.value).trim() : ""; };
const readJson = async (p) => { try { return JSON.parse(await readFile(p, "utf8")); } catch { return null; } };
const isoZ = (s) => String(s).replace(/\+0000$/, "Z").replace(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)$/, "$1Z");

/** One product per line keeps git diffs readable and gzip effective. */
function stringifyGroup(g) {
  const head = JSON.stringify({ ...g, c: undefined }).slice(0, -1);
  return head + ',"c":[\n' + g.c.map((r) => JSON.stringify(r)).join(",\n") + "\n]}\n";
}

function buildCards(products, prices) {
  const byId = new Map();
  for (const p of prices) {
    const key = p.subTypeName || "Normal";
    const row = [cents(p.marketPrice), cents(p.lowPrice), cents(p.midPrice), cents(p.highPrice), cents(p.directLowPrice)];
    if (row.every((v) => v === null)) continue;
    if (!byId.has(p.productId)) byId.set(p.productId, {});
    byId.get(p.productId)[key] = row;
  }
  const cards = [];
  for (const pr of products) {
    const number = ext(pr, "Number");
    if (!number) continue;
    const px = byId.get(pr.productId);
    if (!px) continue;
    cards.push([pr.productId, pr.name, number, ext(pr, "Rarity"), px]);
  }
  cards.sort((a, b) => a[0] - b[0]);
  return cards;
}

async function main() {
  await mkdir(OUT, { recursive: true });
  const index = await readJson(join(OUT, "index.json"));
  const updated = isoZ(await get("/last-updated.txt", { text: true }));
  if (!args.force && !ONLY && index && index.updated === updated) {
    console.log("tcgcsv data is still from " + updated + ", nothing to do.");
    return;
  }
  const groups = (await get(`/tcgplayer/${CATEGORY}/groups`)).results || [];
  console.log(groups.length + " groups, tcgcsv updated " + updated);
  const prevIdx = new Map(((index && index.groups) || []).map((g) => [g.id, g]));
  const outGroups = [];
  const failed = [];
  let fetchedProducts = 0;
  for (const g of groups) {
    if (ONLY && !ONLY.has(g.groupId)) { if (prevIdx.has(g.groupId)) outGroups.push(prevIdx.get(g.groupId)); continue; }
    const file = join(OUT, g.groupId + ".json");
    try {
      const prev = await readJson(file);
      const prices = (await get(`/tcgplayer/${CATEGORY}/${g.groupId}/prices`)).results || [];
      let cards;
      const sameSet = prev && prev.m === g.modifiedOn && !args.force;
      const known = sameSet && Array.isArray(prev.o) ? new Set(prev.c.map((r) => r[0]).concat(prev.o)) : null;
      let others = [];
      if (known && prices.every((p) => known.has(p.productId))) {
        // product list unchanged: refresh only the prices of the cards we already know
        const byId = new Map();
        for (const p of prices) {
          const row = [cents(p.marketPrice), cents(p.lowPrice), cents(p.midPrice), cents(p.highPrice), cents(p.directLowPrice)];
          if (row.every((v) => v === null)) continue;
          (byId.get(p.productId) || byId.set(p.productId, {}).get(p.productId))[p.subTypeName || "Normal"] = row;
        }
        cards = prev.c.filter((r) => byId.has(r[0])).map((r) => [r[0], r[1], r[2], r[3], byId.get(r[0])]);
        others = prev.o;
      } else {
        const products = (await get(`/tcgplayer/${CATEGORY}/${g.groupId}/products`)).results || [];
        fetchedProducts++;
        cards = buildCards(products, prices);
        const cardIds = new Set(cards.map((r) => r[0]));
        others = [...new Set(products.map((p) => p.productId))].filter((id) => !cardIds.has(id)).sort((a, b) => a - b);
      }
      if (!cards.length) continue; // sealed-only or empty set
      const rec = { g: g.groupId, n: g.name, a: g.abbreviation || "", u: updated, m: g.modifiedOn, o: others, c: cards };
      await writeFile(file, stringifyGroup(rec));
      outGroups.push({ id: g.groupId, n: g.name, a: g.abbreviation || "", p: String(g.publishedOn || "").slice(0, 10), c: cards.length, m: g.modifiedOn });
    } catch (e) {
      console.error("FAILED group " + g.groupId + " " + g.name + ": " + e.message);
      failed.push(g.groupId);
      if (prevIdx.has(g.groupId)) outGroups.push(prevIdx.get(g.groupId)); // keep yesterday's file for it
      if (failed.length > MAX_FAILED_GROUPS) throw new Error("too many failures, not updating the index");
    }
  }
  outGroups.sort((a, b) => (a.p < b.p ? 1 : a.p > b.p ? -1 : b.id - a.id));
  const idx = {
    v: 1,
    source: "tcgcsv.com (TCGplayer market prices, USD cents)",
    updated,
    generated: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    product: "https://www.tcgplayer.com/product/",
    fields: ["market", "low", "mid", "high", "directLow"],
    groups: outGroups,
  };
  await writeFile(join(OUT, "index.json"), JSON.stringify(idx).replace(/\{"id":/g, "\n{\"id\":") + "\n");
  // drop files of sets that no longer exist
  const keep = new Set(outGroups.map((g) => g.id + ".json").concat("index.json"));
  for (const f of await readdir(OUT)) if (/^\d+\.json$/.test(f) && !keep.has(f) && !ONLY) { const { unlink } = await import("node:fs/promises"); await unlink(join(OUT, f)); }
  console.log(`wrote ${outGroups.length} sets (${fetchedProducts} product lists refreshed, ${failed.length} failed)`);
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });
