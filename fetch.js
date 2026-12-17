// Searches retailers, price aggregators and second-hand markets for the products in config.json
// and writes data.json / data.js next to this script. No dependencies; needs Node 18+.
//
//   node fetch.js                 full run
//   node fetch.js --only=walmart  run one source, print samples, write nothing
//
// Sites that refuse automated requests (eBay without an API key, Newegg, Amazon, B&H,
// Micro Center, Mercari, Facebook, StockX) are not scraped; their stock is picked up
// indirectly through NVIDIA's store API, NowInStock and Bing Shopping.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = __dirname;
const cfg = JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8'));
const ONLY = (process.argv.find((a) => a.startsWith('--only=')) || '').slice(7) || null;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const DAY = 86400000;

// A product can carry "caveats": notes for one configuration (matched on the parsed spec), with an optional price floor of its own.
const PRODUCTS = cfg.products.map((p) => ({
  ...p, matchRe: new RegExp(p.match, 'i'), looseRe: new RegExp(p.matchLoose || p.match, 'i'), excludeRe: new RegExp(p.exclude, 'i'), tier: p.tier || 'consumer',
  floors: (p.floors || []).map((f) => ({ ...f, specRe: new RegExp(f.specMatch, 'i') })),
  caveats: (p.caveats || []).map((c) => ({ ...c, specRe: new RegExp(c.specMatch, 'i'), floors: (c.floors || []).map((f) => ({ ...f, specRe: new RegExp(f.specMatch, 'i') })) })),
}));
// Which sources search which products: stores that never carry workstation or data-center parts are skipped for them.
const TIER_SKIP = { consumer: [], workstation: ['bestbuy'], datacenter: ['bestbuy', 'slickdeals'] };
const forSource = (name) => PRODUCTS.filter((p) => !(p.skip || TIER_SKIP[p.tier] || []).includes(name));
const LOOSE_EXCLUDE = /laptop|notebook|pre-?built|gaming pc|desktop|water ?block|box only|empty box|\bscar\b|zephyrus|legion|alienware|razer blade|\d{3}HX\b/i;

// ---------- helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
const enc = encodeURIComponent;
const clean = (s) => decodeEntities(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

function decodeEntities(s) {
  return s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}

function money(v) {
  if (typeof v === 'number') return v > 0 ? v : null;
  const m = /([\d,]+(?:\.\d{1,2})?)/.exec(String(v || '').replace(/\s/g, ''));
  const n = m ? parseFloat(m[1].replace(/,/g, '')) : NaN;
  return n > 0 ? n : null;
}

async function get(url, { headers = {}, json = false, timeout = 25000, method = 'GET', body } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        method, body,
        headers: { 'User-Agent': UA, Accept: json ? 'application/json' : 'text/html,application/xhtml+xml,application/xml,*/*', 'Accept-Language': 'en-US,en;q=0.9', ...headers },
        signal: AbortSignal.timeout(timeout),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return json ? await res.json() : await res.text();
    } catch (e) {
      lastErr = e;
      if (/HTTP 4\d\d/.test(e.message)) break; // blocked or missing: retrying will not help
      await sleep(1500);
    }
  }
  throw lastErr;
}

// Run async jobs with limited concurrency; failures are returned, not thrown.
async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const n = i++;
      try { out[n] = { ok: true, value: await fn(items[n], n) }; } catch (e) { out[n] = { ok: false, error: e }; }
    }
  }));
  return out;
}

// Parse the JSON object or array that starts at str[idx].
function jsonAt(str, idx) {
  const open = str[idx], close = open === '{' ? '}' : ']';
  let depth = 0, inStr = false;
  for (let i = idx; i < str.length; i++) {
    const c = str[i];
    if (inStr) { if (c === '\\') i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) return JSON.parse(str.slice(idx, i + 1));
  }
  throw new Error('unterminated JSON');
}

function nextData(html) {
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error('page had no data (likely a bot check)');
  return JSON.parse(m[1]);
}

// Strip affiliate wrappers and tracking so links are direct and stable between runs.
function tidyUrl(u) {
  try {
    let url = new URL(u);
    for (const k of ['murl', 'url', 'u', 'ued', 'urllink', 'ds_dest_url']) {
      const inner = url.searchParams.get(k);
      if (inner && /^https?:/i.test(inner) && /linksynergy|skimresources|redirectingat|clickcease|dartsearch|pxf\.io|anrdoezrs|jdoqocy|dpbolvw|tkqlhce|kqzyfj|pntra|sjv\.io|howl\.me|7tiv\.net|goto\.|awin1|shareasale|pjtra|pjatr/i.test(url.hostname)) url = new URL(inner);
    }
    if (/redbrain\.shop$/.test(url.hostname) && url.searchParams.get('url')) {
      const dec = Buffer.from(url.searchParams.get('url'), 'base64').toString('utf8');
      if (/^https?:\/\//.test(dec)) url = new URL(dec);
    }
    if (/(^|\.)ebay\.com$/.test(url.hostname) && /^\/itm\//.test(url.pathname)) return `https://www.ebay.com${url.pathname}`;
    if (/amazon\./.test(url.hostname)) {
      const dp = url.pathname.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/);
      if (dp) return `https://www.amazon.com/dp/${dp[1]}`;
    }
    for (const k of [...url.searchParams.keys()]) if (/^(utm_|tag$|linkCode|ref_?$|ascsubtag|irclickid|cjevent|msclkid|gclid|hv|athbdg|psc$|th$|aod$|m$|xcust|sharedid|u1$|subId)/i.test(k)) url.searchParams.delete(k);
    return url.toString();
  } catch { return u; }
}

const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };

// Which tracked product (if any) is this title? `loose` is for forum posts that list several items.
function classify(title, price, { loose = false, hint = null } = {}) {
  const t = String(title || '');
  for (const p of PRODUCTS) {
    if (hint && p.id !== hint) continue;
    if (!(loose ? p.looseRe : p.matchRe).test(t)) continue;
    if ((loose ? LOOSE_EXCLUDE : p.excludeRe).test(t)) continue;
    if (price != null && (price < p.minPrice || price > p.maxPrice)) continue;
    return p;
  }
  return null;
}

// Pull chip / memory / storage out of a title so listings can be compared.
function spec(title, productId) {
  const t = String(title || '');
  const bits = [];
  if (productId === 'macstudio') {
    const chip = t.match(/\bM([1-9])\s*(Ultra|Max)\b/i);
    if (chip) bits.push(`M${chip[1]} ${chip[2][0].toUpperCase()}${chip[2].slice(1).toLowerCase()}`);
    const RAM = [16, 24, 32, 36, 48, 64, 96, 128, 192, 256, 512];
    const gbs = [...t.matchAll(/(\d{2,4})\s?GB/gi)].map((m) => +m[1]);
    const tbs = [...t.matchAll(/(\d{1,2})\s?TB/gi)].map((m) => +m[1]);
    // With a TB figure present every GB figure is memory; otherwise the larger GB figure is usually the SSD.
    const explicit = t.match(/(\d{2,3})\s?(?:GB)?\s*(?:of\s*)?(?:unified\s*)?(?:memory|ram)\b/i);
    let ram = explicit && RAM.includes(+explicit[1]) ? +explicit[1] : null;
    if (!ram) { const c = gbs.filter((n) => RAM.includes(n)); ram = c.length ? (tbs.length || c.length === 1 ? Math.max(...c) : Math.min(...c)) : null; }
    if (ram) bits.push(`${ram} GB RAM`);
    const ssd = tbs.length ? `${Math.max(...tbs)} TB` : gbs.filter((n) => n !== ram && [256, 512, 1000].includes(n)).map((n) => `${n} GB`)[0];
    if (ssd) bits.push(`${ssd} SSD`);
  } else {
    const vram = (t.match(/\b(24|32|48|72|80|84|94|96|141|180|192|288)\s?GB\b/i) || [])[1];
    if (vram && productId !== 'rtx5090') bits.push(`${vram} GB`);
    if (/\bSXM\d?\b/i.test(t)) bits.push('SXM module (needs a server board)');
    if (/\b(hgx|dgx|rackmount|rack server|ai server|gpu server|supercomputer|supermicro|poweredge|proliant|\dU)\b|\b\d{1,2}\s?x\s?(nvidia|gpu|blackwell|h100|h200|b200|b300|l40)/i.test(t)) bits.push('Server / system');
    if (/5090\s*-?D\b/i.test(t)) bits.push('5090 D (24 GB China model)');
    if (/founders|\bFE\b/i.test(t)) bits.push('Founders');
    if (/max-?q/i.test(t)) bits.push('Max-Q');
    if (/server edition/i.test(t)) bits.push('Server (passive)');
    if (/liquid|aio|waterforce|hydro/i.test(t)) bits.push('Liquid');
  }
  return bits.join(' · ');
}

// ---------- sources ----------
// Each source returns raw listings: { seller, title, price, url, availability, condition, location, posted, note }
// availability: in_stock | out_of_stock | preorder | listed (an active ad or offer; stock not confirmed) | unknown
// location: where the item physically is, when the site says; otherwise "Online".

const SOURCES = [];
const source = (name, market, label, fn) => SOURCES.push({ name, market, label, fn });

source('nvidia', 'retail', 'NVIDIA store finder', async () => {
  const out = [];
  const j = await get(`https://api.nvidia.partners/edge/product/search?page=1&limit=60&locale=en-us&category=GPU&gpu=${enc('RTX 5090')}`, { json: true });
  const sp = j.searchedProducts || {};
  for (const p of [sp.featuredProduct, ...(sp.productDetails || [])].filter(Boolean)) {
    for (const r of p.retailers || []) {
      const url = r.purchaseLink || r.directPurchaseLink;
      if (!url) continue;
      out.push({
        seller: host(r.retailerName || url) || 'NVIDIA partner', title: p.productTitle, price: money(r.salePrice), url,
        // The API marks an offer as live without reporting a unit count, so only a positive count is treated as confirmed stock.
        availability: p.prdStatus === 'out_of_stock' || r.isAvailable === false ? 'out_of_stock' : r.stock > 0 ? 'in_stock' : 'listed', condition: 'new',
        note: money(p.mrp) ? `List price $${money(p.mrp).toLocaleString()}` : '',
      });
    }
  }
  return out;
});

source('nowinstock', 'retail', 'NowInStock tracker (Amazon, Newegg, Best Buy, B&H, Micro Center and others)', async () => {
  const html = await get('https://www.nowinstock.net/computers/videocards/nvidia/rtx5090/');
  const out = [];
  for (const m of html.matchAll(/<tr id="tr\d+"[^>]*>([\s\S]*?)<\/tr>/g)) {
    const row = m[1];
    const a = row.match(/<a href="([^"]+)"[^>]*>([^<]+)<\/a>/);
    if (!a) continue;
    const [name, retailer] = clean(a[2]).split(/\s+:\s+(?=[^:]+$)/);
    const status = clean((row.match(/<td class="stockStatus\w*"[^>]*>([\s\S]*?)<\/td>/) || [])[1]);
    const price = money((row.match(/<td class="trackerPrice[^"]*"[^>]*>([\s\S]*?)<\/td>/) || [])[1]);
    const last = clean((row.match(/<td class="d-none d-sm-table-cell"[^>]*>([\s\S]*?)<\/td>/) || [])[1]);
    out.push({
      seller: retailer || host(a[1]), title: name, price, url: decodeEntities(a[1]),
      availability: /in stock/i.test(status) ? 'in_stock' : /pre-?order/i.test(status) ? 'preorder' : /out of stock|not tracking|sold/i.test(status) ? 'out_of_stock' : 'unknown',
      condition: 'new', note: last ? `Last in stock: ${last}` : '', keepUnpriced: true,
    });
  }
  return out;
});

source('bing', 'aggregator', 'Bing Shopping (offers from many stores, including eBay and Amazon sellers)', async () => {
  const jobs = PRODUCTS.flatMap((p) => p.queries);
  const out = [];
  const res = await pool(jobs, 2, async (q) => {
    const html = await get(`https://www.bing.com/shop?q=${enc(q)}&FORM=SHOPTB`);
    const parts = html.split('<div class="br-offCnt">');
    for (let i = 1; i < parts.length; i++) {
      const hrefs = parts[i - 1].slice(-6000).match(/href="([^"]+)"/g);
      const body = parts[i].slice(0, 6000);
      const title = clean((body.match(/class="br-offTtl[^"]*"[^>]*><span title="([^"]+)"/) || body.match(/class="br-offTtl[^"]*"[^>]*>([\s\S]*?)<\/div>/) || [])[1]);
      const price = money((body.match(/class="br-price[^"]*"[^>]*>([^<]+)</) || [])[1]);
      const seller = clean((body.match(/class="br-offSlrTxt"[^>]*>([^<]+)</) || [])[1]);
      if (!title || !hrefs) continue;
      let url = decodeEntities(hrefs[hrefs.length - 1].slice(6, -1));
      const u = url.match(/[?&]u=([^&]+)/);
      if (u) {
        try {
          let dec = Buffer.from(u[1].replace(/^a1/, '').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
          if (/^https?%3a/i.test(dec)) dec = decodeURIComponent(dec);
          if (/^https?:\/\//i.test(dec)) url = dec;
        } catch { /* keep the Bing link */ }
      }
      url = tidyUrl(url);
      const shop = seller || host(url);
      out.push({ seller: /awin1|linksynergy|skimresources/i.test(shop) ? 'Store shown on click (affiliate link)' : shop, title, price, url, availability: 'listed', condition: 'new' });
    }
  });
  if (res.every((r) => !r.ok)) throw res[0].error;
  return out;
});

source('walmart', 'retail', 'Walmart (including marketplace sellers)', async () => {
  const jobs = forSource('walmart').flatMap((p) => p.queries.slice(0, p.tier === 'consumer' ? 2 : 1));
  const out = [];
  const res = await pool(jobs, 1, async (q) => {
    const j = nextData(await get(`https://www.walmart.com/search?q=${enc(q)}`));
    const sr = (((j.props || {}).pageProps || {}).initialData || {}).searchResult;
    for (const st of (sr && sr.itemStacks) || []) for (const it of st.items || []) {
      if (it.__typename !== 'Product' || !it.canonicalUrl) continue;
      const av = (it.availabilityStatusV2 || {}).value;
      out.push({
        seller: it.sellerName ? `Walmart · ${it.sellerName}` : 'Walmart', title: it.name, price: money(it.price),
        url: 'https://www.walmart.com' + it.canonicalUrl.split('?')[0],
        availability: it.isOutOfStock || av === 'OUT_OF_STOCK' ? 'out_of_stock' : av === 'IN_STOCK' ? 'in_stock' : 'unknown', condition: 'new',
      });
    }
    await sleep(1200);
  });
  if (res.every((r) => !r.ok)) throw res[0].error;
  return out;
});

source('bestbuy', 'retail', 'Best Buy (including marketplace sellers)', async () => {
  const out = [];
  const res = await pool(forSource('bestbuy').map((p) => p.queries[0]), 1, async (q) => {
    const html = (await get(`https://www.bestbuy.com/site/searchpage.jsp?st=${enc(q)}`, { timeout: 35000 })).replace(/\\"/g, '"');
    const seen = new Set();
    for (const m of html.matchAll(/"skuSpecificUrl":"(https:\/\/www\.bestbuy\.com\/product\/[^"]+)"/g)) {
      if (seen.has(m[1])) continue; seen.add(m[1]);
      const chunk = html.slice(m.index, m.index + 14000);
      const title = (chunk.match(/"name":\{"short":"((?:[^"\\]|\\.)*)"/) || [])[1];
      const btn = (chunk.match(/"buttonState":"([A-Z_]+)"/) || [])[1] || '';
      const priceM = chunk.match(/"customerPrice":([\d.]+)/) || chunk.match(/"(?:currentPrice|regularPrice)":([\d.]+)/);
      if (!title) continue;
      out.push({
        seller: /"classification":"3P"/.test(chunk.slice(0, 1500)) ? 'Best Buy · marketplace seller' : 'Best Buy', title: title.replace(/\\u0026/g, '&'), price: priceM ? money(+priceM[1]) : null, url: m[1],
        availability: /ADD_TO_CART/.test(btn) ? 'in_stock' : /PRE_ORDER/.test(btn) ? 'preorder' : /SOLD_OUT|COMING_SOON|UNAVAILABLE|CHECK_STORES/.test(btn) ? 'out_of_stock' : 'unknown',
        condition: 'new', keepUnpriced: true,
      });
    }
    await sleep(1200);
  });
  if (res.every((r) => !r.ok)) throw res[0].error;
  return out;
});

source('centralcomputer', 'retail', 'Central Computers', async () => {
  const out = [];
  const res = await pool(forSource('centralcomputer').map((p) => p.queries[0]), 1, async (q) => {
    const html = await get(`https://www.centralcomputer.com/catalogsearch/result/?q=${enc(q)}&product_list_limit=36`, { timeout: 35000 });
    for (const b of html.split(/<li class="item product product-item"/).slice(1)) {
      const a = b.match(/class="product-item-link"[\s\S]*?href="([^"]+)"[\s\S]*?title="([^"]+)"/);
      if (!a) continue;
      const price = money((b.match(/data-price-amount="([\d.]+)"/) || [])[1]);
      const text = b.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, '');
      const oos = /out of stock|sold out|stock unavailable/i.test(text);
      out.push({ seller: 'Central Computers', title: clean(a[2]), price, url: a[1], availability: oos ? 'out_of_stock' : /tocart|add to cart/i.test(text) ? 'in_stock' : 'unknown', condition: 'new', location: 'Online · stores in SF Bay Area, CA' });
    }
  });
  if (res.every((r) => !r.ok)) throw res[0].error;
  return out;
});

source('apple', 'retail', 'Apple Store (new and certified refurbished)', async () => {
  const out = [];
  const [buy, refurb] = await pool(['https://www.apple.com/shop/buy-mac/mac-studio', 'https://www.apple.com/shop/refurbished/mac/mac-studio'], 2, (u) => get(u, { timeout: 35000 }));
  if (buy.ok) {
    const buyUrl = 'https://www.apple.com/shop/buy-mac/mac-studio';
    let top = null, low = null;
    for (const m of buy.value.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
      try {
        const j = JSON.parse(m[1]);
        const offer = j['@type'] === 'Product' && [].concat(j.offers || [])[0];
        if (offer) { top = money(offer.highPrice); low = money(offer.lowPrice || offer.price); }
      } catch { /* not the product block */ }
    }
    const upTo = top ? `Fully upgraded builds run up to $${top.toLocaleString()}` : '';
    let added = 0;
    try {
      // The buy page embeds each chip option with its starting price and the memory sizes on offer.
      const k = buy.value.indexOf('productSelectionData:');
      const d = jsonAt(buy.value, buy.value.indexOf('{', k));
      const prices = (d.mainDisplayValues || {}).prices || {};
      const cores = (d.mainDisplayValues || {})['processor-dimensionChip-cpuCoreCount-gpuCoreCount'] || {};
      const mem = (((d.configDisplayValues || {})['memory-dimensionMemory'] || {}).variantOrder || []).map((x) => x.toUpperCase().replace('GB', ' GB'));
      for (const p of d.products || []) {
        const pr = (JSON.stringify(prices[p.priceKey] || {}).match(/"raw_amount":"([\d.]+)"/) || [])[1];
        const c = (cores[p.priceKey] || {}).dimensionComponents || {};
        const chip = String(c.dimensionChip || (p.dimensions || {})['processor-dimensionChip'] || '').replace(/^m(\d)(max|ultra)$/i, (_, n, t) => `M${n} ${t[0].toUpperCase()}${t.slice(1)}`);
        if (!pr || !chip) continue;
        out.push({
          seller: 'Apple', title: `Mac Studio ${chip}${c.cpuCoreCount ? ` (${c.cpuCoreCount}-core CPU, ${c.gpuCoreCount}-core GPU)` : ''}, new, starting configuration`, price: money(pr), url: `${buyUrl}#${p.priceKey}`,
          availability: p.isComingSoon ? 'preorder' : 'in_stock', condition: 'new',
          note: [mem.length ? `Memory options on the page: ${mem.join(', ')} (not every size on every chip)` : '', upTo, 'Delivery time depends on the build'].filter(Boolean).join('. '),
        });
        added++;
      }
    } catch { /* fall back to the single summary row below */ }
    if (!added && low) out.push({ seller: 'Apple', title: 'Mac Studio, new, base configuration', price: low, url: buyUrl, availability: 'in_stock', condition: 'new', note: upTo });
  }
  if (refurb.ok) {
    const i = refurb.value.indexOf('REFURB_GRID_BOOTSTRAP');
    if (i >= 0) {
      const j = jsonAt(refurb.value, refurb.value.indexOf('{', i));
      for (const t of j.tiles || []) {
        const model = ((t.filters || {}).dimensions || {}).refurbClearModel || '';
        if (!/macstudio/i.test(model) && !/mac studio/i.test(t.title || '')) continue;
        const pr = (t.price || {}).currentPrice || {};
        out.push({ seller: 'Apple Certified Refurbished', title: clean(t.title), price: money(pr.raw_amount || pr.amount), url: 'https://www.apple.com' + String(t.productDetailsUrl || '').split('?')[0], availability: 'in_stock', condition: 'refurbished' });
      }
    }
  }
  if (!buy.ok && !refurb.ok) throw buy.error;
  return out;
});

source('craigslist', 'local', `Craigslist (${cfg.craigslistCities.length} metro areas)`, async () => {
  const major = cfg.craigslistMajor || cfg.craigslistCities;
  const jobs = forSource('craigslist').flatMap((p) => (p.tier === 'datacenter' ? major : cfg.craigslistCities).map((city) => ({ city, p })));
  const out = [];
  let blocked = 0;
  const res = await pool(jobs, 4, async ({ city, p }) => {
    if (blocked > 8) throw new Error('rate limited');
    let html;
    try { html = await get(`https://${city}.craigslist.org/search/sss?query=${enc(p.queries[0])}`, { timeout: 20000 }); }
    catch (e) { if (/HTTP 4/.test(e.message)) blocked++; throw e; }
    for (const m of html.matchAll(/<li class="cl-static-search-result"[^>]*>([\s\S]*?)<\/li>/g)) {
      const b = m[1];
      const url = (b.match(/<a href="([^"]+)"/) || [])[1];
      const title = clean((b.match(/<div class="title">([\s\S]*?)<\/div>/) || [])[1]);
      if (!url || !title) continue;
      const place = clean((b.match(/<div class="location">([\s\S]*?)<\/div>/) || [])[1]);
      out.push({ seller: 'Craigslist', title, price: money((b.match(/<div class="price">([^<]+)</) || [])[1]), url, availability: 'listed', condition: 'used', location: place ? `${place} (${city} craigslist)` : `${city} craigslist` });
    }
    await sleep(350);
  });
  const okCount = res.filter((r) => r.ok).length;
  if (!okCount) throw res[0].error;
  out.partial = okCount < res.length ? `${res.length - okCount} of ${res.length} city searches failed` : '';
  return out;
});

source('reddit', 'forum', 'Reddit r/hardwareswap, r/homelabsales, r/appleswap (via Arctic Shift archive)', async () => {
  const after = Math.floor((Date.now() - cfg.redditDays * DAY) / 1000);
  const SUBS = { consumer: ['hardwareswap', 'homelabsales'], workstation: ['hardwareswap', 'homelabsales'], datacenter: ['homelabsales'] };
  // Products on the shopping list ("want" above 0) are searched first, since the archive rejects more requests the more it gets.
  const jobs = forSource('reddit').filter((p) => p.reddit && p.reddit.term).sort((a, b) => (b.want ? 1 : 0) - (a.want ? 1 : 0))
    .flatMap((p) => (p.reddit.subs || SUBS[p.tier]).map((sub) => [sub, p.reddit.term, p.id]));
  const out = [];
  let streak = 0;
  const res = await pool(jobs, 1, async ([sub, term, id]) => {
    const p = PRODUCTS.find((x) => x.id === id);
    // The archive answers HTTP 422 ("Timeout. Maybe slow down a bit") when its own search is slow, so retry with a pause
    // and a smaller page. After three searches in a row fail, the rest are skipped rather than adding minutes to the run.
    if (streak >= 3) throw new Error('skipped: the archive was timing out');
    let j;
    const tries = p.want ? [50, 50, 25, 25] : [50, 25];
    for (let t = 0; t < tries.length; t++) {
      try { j = await get(`https://arctic-shift.photon-reddit.com/api/posts/search?subreddit=${sub}&title=${enc(term)}&after=${after}&limit=${tries[t]}&sort=desc`, { json: true, timeout: 40000 }); break; }
      catch (e) { if (t === tries.length - 1) { streak++; throw e; } await sleep(2500 * (t + 1)); }
    }
    streak = 0;
    await sleep(1500);
    for (const post of j.data || []) {
      if (post.created_utc < after) continue;
      const title = clean(post.title);
      const hw = title.match(/\[H\]([\s\S]*?)\[W\]/i);
      const selling = /sell/i.test(post.link_flair_text || '') || /\[(FS|FS\/FT|SELLING)\]/i.test(title);
      const have = hw ? hw[1] : selling ? title : null;
      if (!have || !p.looseRe.test(have)) continue;
      if (/buy|closed|sold/i.test(post.link_flair_text || '')) continue;
      const text = String(post.selftext || '');
      const gone = /^\[?(removed|deleted)/.test(text);
      const prices = [...text.matchAll(/\$\s?(\d[\d,]{2,6})(?!\d)/g)].map((m) => money(m[1])).filter((n) => n >= p.minPrice && n <= p.maxPrice);
      const loc = (title.match(/\[\s*([A-Z]{2,3}\s?-\s?[A-Z]{2})\s*\]/i) || [])[1] || '';
      out.push({
        seller: `r/${sub}`, title, matchOn: have, hint: id, price: prices[0] || null, url: 'https://www.reddit.com' + post.permalink,
        availability: gone ? 'unknown' : 'listed', condition: 'used', location: loc ? loc.replace(/\s/g, '').toUpperCase() : 'Not stated',
        posted: new Date(post.created_utc * 1000).toISOString().slice(0, 10), loose: true, keepUnpriced: true,
        note: gone ? 'Post text removed; may be sold' : prices.length ? 'Price read from the post text; check the post' : 'No price found in the post',
      });
    }
  });
  if (res.every((r) => !r.ok)) throw res[0].error;
  const failed = res.filter((r) => !r.ok).length;
  out.partial = failed ? `${failed} of ${res.length} subreddit searches were rejected or skipped because the archive was timing out this run` : '';
  return out;
});

source('slickdeals', 'deal', 'Slickdeals deal posts', async () => {
  const out = [];
  const res = await pool(forSource('slickdeals'), 1, async (p) => {
    const xml = await get(`https://slickdeals.net/newsearch.php?q=${enc(p.queries[0])}&searcharea=deals&searchin=first&rss=1`);
    for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
      const title = clean((m[1].match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/) || [])[1]);
      const url = clean((m[1].match(/<link>([\s\S]*?)<\/link>/) || [])[1]);
      const date = new Date(clean((m[1].match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1]));
      if (!title || !url || (date.getTime() && Date.now() - date > 45 * DAY)) continue;
      const pm = [...title.matchAll(/\$([\d,]+(?:\.\d\d)?)/g)].pop();
      out.push({ seller: 'Slickdeals', title, price: pm ? money(pm[1]) : null, url, availability: 'unknown', condition: 'new', posted: date.getTime() ? date.toISOString().slice(0, 10) : '', note: 'Deal post; may have expired' });
    }
  });
  if (res.every((r) => !r.ok)) throw res[0].error;
  return out;
});

source('ebay', 'marketplace', 'eBay (official Browse API)', async () => {
  // Keys live in ebay.local.json (kept out of git), never in config.json, because the repository is public.
  let local = {};
  try { local = JSON.parse(fs.readFileSync(path.join(DIR, 'ebay.local.json'), 'utf8')); } catch { /* not set up */ }
  const { clientId, clientSecret } = local;
  if (!clientId || !clientSecret) { const e = new Error('Not set up: eBay blocks scraping, so it needs a free eBay developer key in ebay.local.json'); e.skip = true; throw e; }
  const tok = await get('https://api.ebay.com/identity/v1/oauth2/token', {
    json: true, method: 'POST', body: 'grant_type=client_credentials&scope=' + enc('https://api.ebay.com/oauth/api_scope'),
    headers: { Authorization: 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  const out = [];
  for (const p of PRODUCTS) for (const q of p.queries.slice(0, 2)) for (const offset of [0, 200]) {
    const j = await get(`https://api.ebay.com/buy/browse/v1/item_summary/search?q=${enc(q)}&limit=200&offset=${offset}&filter=${enc(`price:[${p.minPrice}..${p.maxPrice}],priceCurrency:USD,itemLocationCountry:US`)}`, {
      json: true, headers: { Authorization: `Bearer ${tok.access_token}`, 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US' },
    });
    for (const it of j.itemSummaries || []) {
      const auction = (it.buyingOptions || []).includes('AUCTION') && !(it.buyingOptions || []).includes('FIXED_PRICE');
      const il = it.itemLocation || {};
      out.push({
        seller: `eBay · ${(it.seller || {}).username || 'seller'}`, title: it.title, price: money((it.price || it.currentBidPrice || {}).value), url: (it.itemWebUrl || '').split('?')[0], availability: 'listed',
        condition: (it.condition || 'used').toLowerCase(), location: [il.city, il.stateOrProvince, il.country].filter(Boolean).join(', ') || 'Not stated',
        note: [auction ? 'Auction: current bid' : '', (it.seller || {}).feedbackPercentage ? `Seller feedback ${it.seller.feedbackPercentage}% (${it.seller.feedbackScore})` : ''].filter(Boolean).join('; '),
      });
    }
    if ((j.itemSummaries || []).length < 200) break;
  }
  return out;
});

// ---------- run ----------
function normalize(raw, src) {
  const price = raw.price == null ? null : Math.round(raw.price * 100) / 100;
  const p = classify(raw.matchOn || raw.title, price, { loose: raw.loose, hint: raw.hint });
  if (!p) return null;
  if (price == null && !raw.keepUnpriced) return null;
  const url = tidyUrl(raw.url);
  // Stores often list refurbished or open-box units alongside new ones; the title is the only place that says so.
  let condition = raw.condition || '';
  if (condition === 'new' || !condition) {
    const t = String(raw.title);
    condition = /restored|refurb|renewed|recertified|certified pre-?owned/i.test(t) ? 'refurbished' : /open[- ]box/i.test(t) ? 'open box' : /\bused\b|pre-?owned|second[- ]hand/i.test(t) ? 'used' : condition;
  }
  const sp = spec(raw.title, p.id);
  const cv = p.caveats.find((c) => c.specRe.test(sp));
  return {
    id: hash(src.name + '|' + url), product: p.id, source: src.name, market: src.market, seller: raw.seller || src.label, site: host(url), title: clean(raw.title).slice(0, 220),
    spec: sp, caveat: cv ? cv.label : '', price, availability: raw.availability || 'unknown', condition, location: raw.location || 'Online', posted: raw.posted || '', note: raw.note || '', url,
  };
}

async function runSource(src) {
  const t0 = Date.now();
  try {
    const raw = await src.fn();
    const seen = new Set();
    const listings = raw.map((r) => normalize(r, src)).filter((l) => l && !seen.has(l.id) && seen.add(l.id));
    return { status: { name: src.name, label: src.label, market: src.market, ok: true, found: raw.length, kept: listings.length, ms: Date.now() - t0, note: raw.partial || '' }, listings };
  } catch (e) {
    const msg = e.name === 'TimeoutError' ? 'timed out' : e.message;
    return { status: { name: src.name, label: src.label, market: src.market, ok: false, skipped: !!e.skip, found: 0, kept: 0, ms: Date.now() - t0, note: msg }, listings: null };
  }
}

const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const AVAILABLE = new Set(['in_stock', 'listed', 'preorder']);

(async () => {
  const sources = ONLY ? SOURCES.filter((s) => s.name === ONLY) : SOURCES;
  if (!sources.length) { console.error(`No source named "${ONLY}". Sources: ${SOURCES.map((s) => s.name).join(', ')}`); process.exit(1); }
  const results = await Promise.all(sources.map(runSource));

  if (ONLY) {
    const { status, listings } = results[0];
    console.log(JSON.stringify(status));
    const show = +((process.argv.find((a) => a.startsWith('--show=')) || '').slice(7)) || 40;
    const byProduct = {};
    for (const l of listings || []) byProduct[l.product] = (byProduct[l.product] || 0) + 1;
    console.log('kept by product:', JSON.stringify(byProduct));
    for (const l of (listings || []).slice(0, show)) console.log(`${l.product.padEnd(11)} ${String(l.price ?? '-').padStart(9)}  ${l.availability.padEnd(12)} ${l.seller.slice(0, 26).padEnd(26)} ${l.location.slice(0, 22).padEnd(22)} ${l.title.slice(0, 64)}${l.spec ? '  [' + l.spec + ']' : ''}`);
    if (listings && listings[0]) console.log('\nsample url:', listings[0].url);
    return;
  }

  const file = path.join(DIR, 'data.json');
  let prev = { listings: [], history: {} };
  try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first run */ }
  const prevById = new Map((prev.listings || []).map((l) => [l.id, l]));
  const firstRun = !(prev.listings || []).length;
  const now = new Date().toISOString(), day = today();

  let listings = [];
  for (const { status, listings: ls } of results) {
    if (ls) { listings.push(...ls); continue; }
    // Source failed this run: keep what it found within the last 4 days, marked stale, so one blocked request does not wipe its rows.
    // Rows that no longer pass the product's current rule (for example a Mac Studio chip that is no longer tracked) are dropped.
    const wanted = (l) => { const p = PRODUCTS.find((x) => x.id === l.product); return !!p && p.looseRe.test(l.title); };
    const old = (prev.listings || []).filter((l) => l.source === status.name && Date.now() - Date.parse(l.lastSeen) < 4 * DAY && wanted(l));
    for (const l of old) listings.push({ ...l, stale: true, isNew: false });
    if (old.length) status.note += ` (showing ${old.length} listings from the last good run)`;
  }

  listings = listings.map((l) => {
    if (l.stale) return l;
    const o = prevById.get(l.id);
    const out = { ...l, firstSeen: o ? o.firstSeen : now, lastSeen: now, isNew: !o && !firstRun };
    if (o && o.price != null && l.price != null && o.price !== l.price) { out.prevPrice = o.price; out.priceChangedAt = now; }
    else if (o && o.prevPrice != null && o.priceChangedAt && Date.now() - Date.parse(o.priceChangedAt) < 3 * DAY) { out.prevPrice = o.prevPrice; out.priceChangedAt = o.priceChangedAt; }
    if (o && o.availability !== l.availability) out.prevAvailability = o.availability;
    return out;
  });

  const summary = {}, history = prev.history || {};
  for (const p of PRODUCTS) {
    const mine = listings.filter((l) => l.product === p.id);
    const med = median(mine.filter((l) => ['retail', 'aggregator'].includes(l.market) && l.price && AVAILABLE.has(l.availability) && l.condition === 'new').map((l) => l.price));
    // Flag prices under the product's "suspectBelow" floor in config.json: usually a scam, a parts-only item or a misread.
    // A fixed floor is used rather than a share of the store median, because genuine used prices sit well below new retail.
    // Titles spelled with spaced-out letters ("r t x 5090") are written to dodge site filters, a common scam tell.
    for (const l of mine) {
      const cv = l.caveat && p.caveats.find((c) => c.label === l.caveat);
      const floor = Math.max(p.suspectBelow || 0, ...p.floors.filter((f) => f.specRe.test(l.spec)).map((f) => f.suspectBelow), (cv && cv.suspectBelow) || 0, ...(cv ? cv.floors.filter((f) => f.specRe.test(l.spec)).map((f) => f.suspectBelow) : []));
      l.lowFlag = !!(floor && l.price && l.price <= floor) || (l.market !== 'retail' && /(?:\b[a-z]\s){3,}/i.test(l.title));
    }
    const avail = mine.filter((l) => l.price && AVAILABLE.has(l.availability) && !l.lowFlag && !l.stale);
    const confirmed = avail.filter((l) => l.availability === 'in_stock');
    const best = (arr) => arr.reduce((a, b) => (!a || b.price < a.price ? b : a), null);
    const pick = (l) => l && { price: l.price, seller: l.seller, url: l.url, title: l.title, id: l.id };
    summary[p.id] = {
      total: mine.length, available: avail.length, inStock: confirmed.length, medianStorePrice: med,
      bestInStock: pick(best(confirmed)), bestNew: pick(best(avail.filter((l) => l.condition === 'new'))), bestUsed: pick(best(avail.filter((l) => l.condition !== 'new'))),
      newToday: mine.filter((l) => l.isNew).length,
      caveats: p.caveats.map((c) => {
        const all = mine.filter((l) => l.caveat === c.label), ok = avail.filter((l) => l.caveat === c.label);
        return { label: c.label, total: all.length, available: ok.length, flagged: all.filter((l) => l.lowFlag).length, best: pick(best(ok)), bestNew: pick(best(ok.filter((l) => l.condition === 'new'))) };
      }),
    };
    const s = summary[p.id];
    const h = (history[p.id] || []).filter((d) => d.date !== day);
    h.push({ date: day, lowInStock: s.bestInStock ? s.bestInStock.price : null, lowNew: s.bestNew ? s.bestNew.price : null, lowUsed: s.bestUsed ? s.bestUsed.price : null, median: med, inStock: confirmed.length, available: avail.length });
    history[p.id] = h.slice(-180);
  }

  const data = {
    generatedAt: now, firstRun,
    products: cfg.products.map(({ id, name, want, queries, suspectBelow, caveats, family, tier, note }) => ({
      id, name, want, query: queries[0], suspectBelow: suspectBelow || 0, family: family || '', tier: tier || 'consumer', note: note || '',
      caveats: (caveats || []).map((c) => ({ label: c.label, suspectBelow: c.suspectBelow || 0, notes: c.notes || [] })),
    })),
    sources: results.map((r) => r.status), summary, history, listings,
  };
  fs.writeFileSync(file, JSON.stringify(data));
  fs.writeFileSync(path.join(DIR, 'data.js'), 'window.TRACKER_DATA = ' + JSON.stringify(data).replace(/</g, '\\u003c') + ';\n');
  const line = `${now}  ${listings.length} listings  ` + results.map((r) => `${r.status.name}:${r.status.ok ? r.status.kept : r.status.skipped ? 'skip' : 'FAIL'}`).join(' ');
  fs.appendFileSync(path.join(DIR, 'fetch.log'), line + '\n');
  console.log(line);
  for (const r of results) if (!r.status.ok || r.status.note) console.log(`  ${r.status.name}: ${r.status.note}`);
  for (const p of PRODUCTS) { const s = summary[p.id]; console.log(`  ${p.name}: ${s.total} listings, ${s.inStock} confirmed in stock, best in stock ${s.bestInStock ? '$' + s.bestInStock.price + ' at ' + s.bestInStock.seller : 'none'}`); }

  // Publish: when this folder is a git checkout and "publish" is on in config.json, push the refreshed data.js
  // so the GitHub Pages copy of the dashboard stays current. Only data.js is committed.
  if (cfg.publish && !process.argv.includes('--no-publish') && fs.existsSync(path.join(DIR, '.git'))) {
    const { execFileSync } = require('child_process');
    const git = (...args) => execFileSync('git', args, { cwd: DIR, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 }).toString().trim();
    try {
      git('add', 'data.js');
      if (git('status', '--porcelain', 'data.js')) {
        git('commit', '-m', `Data refresh ${day}`, '--', 'data.js');
        git('push', 'origin', 'HEAD');
        fs.appendFileSync(path.join(DIR, 'fetch.log'), `${now}  published to GitHub\n`);
        console.log('  published to GitHub');
      }
    } catch (e) {
      const msg = String((e.stderr && e.stderr.toString()) || e.message).trim().split('\n').pop();
      fs.appendFileSync(path.join(DIR, 'fetch.log'), `${now}  publish FAILED: ${msg}\n`);
      console.log('  publish failed: ' + msg);
    }
  }
})();
