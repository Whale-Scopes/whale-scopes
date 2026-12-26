// Whale Scopes – automatic update from SEC 13F filings.
// Reads config/investors.json, compares each investor's two latest 13F filings,
// finds the biggest buy and sell above that investor's threshold, and updates
// docs/trades.json. A card is only replaced by a move from a NEWER quarter that
// also clears the threshold – otherwise the old big move stays.
//
// Additionally (for Deep Scope and Wal-Radar) it saves every investor's complete
// portfolio of the two latest quarters to data/portfolios.json and keeps a cache
// of names, tickers, sectors and page addresses in data/securities.json.
//
// Files are only written when their content really changes, so Netlify only
// publishes the site when there is new data (saves credits).
//
// Needs Node 18+ (built-in fetch). No packages to install.
// Env: SEC_USER_AGENT (required, e.g. "Whale Scopes you@example.com")
//      OPENFIGI_KEY   (optional, only makes ticker lookups faster)

import { readFile, writeFile, mkdir } from 'node:fs/promises';

const ROOT = process.env.WS_ROOT ? new URL('file://' + process.env.WS_ROOT.replace(/\/?$/, '/')) : new URL('..', import.meta.url);
const CONFIG = new URL('config/investors.json', ROOT);
const OVERRIDES = new URL('config/name-overrides.json', ROOT);
const OUT = new URL('docs/trades.json', ROOT);
const PORTFOLIOS = new URL('data/portfolios.json', ROOT);
const SECURITIES = new URL('data/securities.json', ROOT);
const UA = process.env.SEC_USER_AGENT;
const BIG_MULTIPLE = 5;      // an increase/reduction this many times the threshold is labelled BIG BUY / BIG SELL
const RETRY_DAYS = 1;        // failed ticker/sector lookups are retried after this many days

const sleep = ms => new Promise(r => setTimeout(r, ms));
const pad = cik => String(cik).replace(/^0+/, '').padStart(10, '0');
const strip = cik => String(cik).replace(/^0+/, '');
const today = () => new Date().toISOString().slice(0, 10);

async function sec(url, as = 'json') {
  for (let attempt = 0; attempt < 4; attempt++) {
    await sleep(200); // SEC allows max 10 requests/second
    const res = await fetch(url, { headers: { 'User-Agent': UA } });
    if (res.ok) return as === 'json' ? res.json() : res.text();
    if (res.status === 429 || res.status >= 500) { await sleep(3000 * (attempt + 1)); continue; }
    throw new Error(`SEC ${res.status} for ${url}`);
  }
  throw new Error(`SEC kept failing for ${url}`);
}

async function readJson(url, fallback) {
  try { return JSON.parse(await readFile(url, 'utf8')); } catch { return fallback; }
}

// Write a JSON file only if its content changed. Returns true if written.
async function writeIfChanged(url, obj) {
  const text = JSON.stringify(obj, null, 2) + '\n';
  let old = '';
  try { old = await readFile(url, 'utf8'); } catch {}
  if (old === text) return false;
  await mkdir(new URL('.', url), { recursive: true });
  await writeFile(url, text);
  return true;
}

// ---------- reading filings ----------
async function listFilings(cik) {
  const sub = await sec(`https://data.sec.gov/submissions/CIK${pad(cik)}.json`);
  const r = sub.filings.recent;
  const out = [];
  for (let i = 0; i < r.form.length; i++) {
    if (r.form[i] === '13F-HR') out.push({ cik: strip(cik), acc: r.accessionNumber[i], filed: r.filingDate[i], period: r.reportDate[i] });
  }
  return out;
}

function tag(block, name) {
  const m = block.match(new RegExp(`<(?:\\w+:)?${name}>([\\s\\S]*?)</(?:\\w+:)?${name}>`, 'i'));
  return m ? m[1].trim() : '';
}
const unescapeXml = s => s.replace(/&amp;/g, '&').replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');

export function parseInfoTable(xml) {
  const rows = [];
  const re = /<(?:\w+:)?infoTable>([\s\S]*?)<\/(?:\w+:)?infoTable>/gi;
  let m;
  while ((m = re.exec(xml))) {
    const b = m[1];
    if (tag(b, 'sshPrnamtType').toUpperCase() !== 'SH') continue; // skip bonds
    rows.push({
      issuer: unescapeXml(tag(b, 'nameOfIssuer')),
      cusip: tag(b, 'cusip').toUpperCase(),
      value: Number(tag(b, 'value').replace(/,/g, '')) || 0,     // US$ (filings since 2023)
      shares: Number(tag(b, 'sshPrnamt').replace(/,/g, '')) || 0,
      putCall: tag(b, 'putCall').toLowerCase()                    // '', 'put' or 'call'
    });
  }
  return rows;
}

async function holdings(f) {
  const dir = f.acc.replace(/-/g, '');
  const base = `https://www.sec.gov/Archives/edgar/data/${f.cik}/${dir}/`;
  const idx = await sec(base + 'index.json');
  const xmls = idx.directory.item.map(i => i.name).filter(n => /\.xml$/i.test(n) && !/primary_doc/i.test(n));
  for (const name of xmls) {
    const txt = await sec(base + name, 'text');
    if (/infoTable>/i.test(txt)) return parseInfoTable(txt);
  }
  return [];
}

// Since 2023 values must be reported in whole dollars, but some filers still report in thousands.
// Then the price per share comes out far below $1 for most positions – multiply by 1,000.
export function fixThousands(rows) {
  const prices = rows.filter(r => r.shares > 0 && r.value > 0 && !r.putCall).map(r => r.value / r.shares).sort((a, b) => a - b);
  if (prices.length >= 3 && prices[Math.floor(prices.length / 2)] < 0.5) {
    for (const r of rows) r.value *= 1000;
    console.log('  (values reported in thousands – converted to dollars)');
  }
  return rows;
}

// Combine all share classes of one company (e.g. Alphabet A + C); options stay separate.
const normName = s => s.toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
// ETFs of one fund family share the first 6 CUSIP characters (e.g. all "iShares Inc." ETFs) – keep them apart
const isFund = s => /\b(ISHARES|SPDR|SELECT SECTOR|INVESCO|VANGUARD|PROSHARES|DIREXION|GLOBAL X|ETF|TRUST)\b/i.test(s || '');
export const secKey = r => isFund(r.issuer) ? r.cusip : r.cusip.slice(0, 6);
function aggregate(rows) {
  const g = new Map();
  for (const r of rows) {
    const k = secKey(r) + '|' + (r.putCall || 'sh');
    const x = g.get(k) || { issuer: r.issuer, putCall: r.putCall, cusips: new Set(), value: 0, shares: 0 };
    x.cusips.add(r.cusip); x.value += r.value; x.shares += r.shares;
    g.set(k, x);
  }
  return g;
}

async function portfolioFor(inv, filings, period) {
  // latest filing per CIK for that quarter, all CIKs added together
  const latest = new Map();
  for (const f of filings.filter(f => f.period === period)) {
    const cur = latest.get(f.cik);
    if (!cur || f.filed > cur.filed) latest.set(f.cik, f);
  }
  const rows = [];
  for (const f of latest.values()) rows.push(...fixThousands(await holdings(f)));
  const filedList = [...latest.values()];
  return { groups: aggregate(rows), filing: filedList.sort((a, b) => b.filed.localeCompare(a.filed))[0] };
}

// ---------- stock splits ----------
// 13F filings report shares after a split, so a 10:1 split would look like a huge buy.
// If the share count changed by roughly a common split ratio AND the price per share moved
// the opposite way, the previous share count is adjusted instead of reporting a trade.
const SPLIT_RATIOS = [1.5, 2, 3, 4, 5, 6, 8, 10, 15, 20, 25, 30, 40, 50, 1 / 2, 1 / 3, 1 / 4, 1 / 5, 1 / 8, 1 / 10, 1 / 20];
export function splitRatio(cur, prev) {
  if (!cur || !prev || !cur.shares || !prev.shares || !cur.value || !prev.value) return 1;
  const k = cur.shares / prev.shares;
  if (k > 0.7 && k < 1.45) return 1;
  const r = SPLIT_RATIOS.reduce((a, b) => Math.abs(Math.log(k / b)) < Math.abs(Math.log(k / a)) ? b : a);
  if (Math.abs(Math.log(k / r)) > Math.log(1.5)) return 1;               // share change not close to a split ratio
  const priceRatio = (cur.value / cur.shares) / (prev.value / prev.shares);
  return Math.abs(priceRatio * r - 1) < 0.4 ? r : 1;                      // price must have moved accordingly
}

// ---------- turning two quarters into moves ----------
const fmtShares = n => n >= 1e6
  ? (n / 1e6).toLocaleString('de-DE', { maximumFractionDigits: n >= 1e7 ? 0 : 1 }) + ' Mio.'
  : Math.round(n).toLocaleString('de-DE');

// Eigene Gesellschaften eines Investors (z. B. Pershing Square bei Ackman) sind keine Trades
export const isExcluded = (inv, name) => (inv.excludeIssuers || []).some(x => normName(name || '').includes(normName(x)));

export function findMoves(inv, curG, prevG) {
  const best = { buy: null, sell: null };
  for (const k of new Set([...curG.keys(), ...prevG.keys()])) {
    const c = curG.get(k), p = prevG.get(k);
    const pc = (c || p).putCall;
    const cs = c ? c.shares : 0, ps = p ? p.shares * (pc ? 1 : splitRatio(c, p)) : 0, d = Math.round(cs - ps);
    if (!d) continue;
    if (pc && !inv.options) continue;
    if (isExcluded(inv, (c || p).issuer)) continue;

    let side;
    if (!pc) side = d > 0 ? 'buy' : 'sell';
    else if (d > 0) side = pc === 'put' ? 'sell' : 'buy'; // only new/added options count
    else continue;

    const price = cs > 0 ? c.value / cs : p.value / p.shares;   // exits use last known price
    const amount = ps === 0 && !pc ? c.value : Math.abs(d) * price;
    const pct = ps ? Math.round((d / ps) * 100) : null;

    let label, note, valueType = pc ? 'notional' : 'estimate';
    if (pc === 'put') {
      label = 'BET AGAINST';
      note = `Put-Optionen auf ${fmtShares(cs)} Aktien – eine Wette auf fallende Kurse. Nominalwert, nicht der eingesetzte Betrag.`;
    } else if (ps === 0) {
      label = 'NEW POSITION';
      note = pc ? `Neue Call-Optionen auf ${fmtShares(cs)} Aktien. Nominalwert, nicht der eingesetzte Betrag.` : `Komplett neue Position mit ${fmtShares(cs)} Aktien.`;
      if (!pc) valueType = 'position';
    } else if (cs === 0) {
      label = 'BIG SELL';
      note = `Position komplett verkauft (${fmtShares(ps)} Aktien).`;
    } else if (d > 0) {
      label = amount >= BIG_MULTIPLE * inv.threshold ? 'BIG BUY' : 'POSITION INCREASE';
      note = `Gemeldeter Bestand um ${pct} % erhöht (+${fmtShares(d)} Aktien).` + (pc ? ' Nominalwert, nicht der eingesetzte Betrag.' : '');
    } else {
      label = amount >= BIG_MULTIPLE * inv.threshold ? 'BIG SELL' : 'POSITION REDUCTION';
      note = `Gemeldeter Bestand um ${-pct} % reduziert (−${fmtShares(-d)} Aktien).`;
    }

    if (amount < inv.threshold) continue;
    if (!best[side] || amount > best[side].value) {
      best[side] = { side, label, issuer: (c || p).issuer, putCall: pc, cusips: [...(c || p).cusips], value: Math.round(amount), valueType, note };
    }
  }
  return best;
}

// ---------- names, tickers, sectors ----------
const SMALL = { INC: 'Inc.', CORP: 'Corp.', CO: 'Co.', LTD: 'Ltd.', PLC: 'plc', HLDGS: 'Holdings', HLDG: 'Holding', GRP: 'Group', INTL: 'International', TECHNOLOGIES: 'Technologies', MFG: 'Manufacturing', SVCS: 'Services', COS: 'Cos.' };
const LOWER = new Set(['OF', 'AND', 'THE', 'DE', 'FOR']);
const KEEP = new Set(['US', 'USA', 'AG', 'SE', 'NV', 'SA', 'ETF', 'AI', 'IBM', 'AMD', 'UBS', 'HSBC', 'ASML', 'CVS', 'JPMORGAN']);
export function prettyName(s) {
  s = s.replace(/\s*-\s*(CL(ASS)?\b.*|[A-Z]|.*\bSHARES?)$/i, '');            // "-CL A", "-A", "-CLASS A SHARES"
  s = s.replace(/[\s]+(CL(ASS)?\s*[A-Z]|COM(MON)?(\s+STK|\s+STOCK)?|SHS|ADR|SPONSORED ADR|NEW)$/i, '').trim();
  return s.split(/\s+/).map((w, i) => {
    const u = w.toUpperCase().replace(/[.,]/g, '');
    if (SMALL[u]) return SMALL[u];
    if (i > 0 && LOWER.has(u)) return w.toLowerCase();
    if (/^[A-Z]{1,3}$/.test(u) && !/[AEIOU]/.test(u)) return u; // abbreviations like "NY", "JPM"
    if (KEEP.has(u)) return u;
    return w.split('-').map(p => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()).join('-');
  }).join(' ').replace(/\s*&\s*/g, ' & ');
}

// Remove listing suffixes from names: "Coca-Cola Co/the", "Baidu Inc - Spon", "Arm Holdings Plc-Adr", "CDW Corp/de"
export function cleanName(s) {
  s = String(s || '').trim();
  for (let i = 0; i < 4; i++) {
    const t = s
      .replace(/\s*\/\s*(the|new|[a-z]{2,3})\s*\/?$/i, '')
      .replace(/[\s-]+(sponsored|spon|adr|ads|ny|nv-ny|reg|registered)$/i, '')
      .replace(/\s+-\s*$/, '').trim();
    if (t === s) break;
    s = t;
  }
  s = s.replace(/\bS\s*&\s*P\b/gi, 'S&P').replace(/\bIshares\b/g, 'iShares').replace(/\bSpdr\b/g, 'SPDR')
    .replace(/\b(Msci|Ftse|Etf|Reit|Adr)\b/g, m => m.toUpperCase()).replace(/\bTr\b$/, 'Trust');
  return s.replace(/-(plc|inc|ltd)$/i, (m, x) => ' ' + (x.toLowerCase() === 'plc' ? 'plc' : x.charAt(0).toUpperCase() + x.slice(1).toLowerCase() + '.'));
}

// Short name for headlines and page addresses: "Bank of America Corp." -> "Bank of America"
const LEGAL = /[\s,]+(inc\.?|incorporated|corp\.?|corporation|co\.?|company|ltd\.?|limited|plc|holdings?|group|n\.?v\.?|s\.?a\.?|ag|se|l\.?\s?p\.?|llc|the|del|cos\.?|\/de\/?|new|&)$/i;
export function shortName(name) {
  let s = String(name || '').replace(/\s*\((Put|Call)-Optionen\)$/, '').trim();
  for (let i = 0; i < 4; i++) { const t = s.replace(LEGAL, '').trim(); if (t === s || !t) break; s = t; }
  return s.replace(/^The\s+/i, '') || String(name || '');
}

export function slugify(s) {
  return String(s).toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
}

// SEC industry code (SIC) -> broad sector, shown in German
export function sicToSector(sic, name = '') {
  const n = Number(sic);
  const nm = String(name).toUpperCase();
  if (!n) return /ETF|SPDR|ISHARES|INVESCO QQQ|VANGUARD|SELECT SECTOR|\bFUND\b/.test(nm) ? 'ETFs & Fonds' : 'Sonstige';
  if (n === 6189 || n === 6221 || n === 6726) return 'ETFs & Fonds';
  if ((n >= 1300 && n <= 1399) || n === 2911 || (n >= 2990 && n <= 2999) || (n >= 4610 && n <= 4619) || (n >= 4920 && n <= 4925) || n === 5171 || n === 5172) return 'Energie';
  if (n >= 4900 && n <= 4999) return 'Versorger';
  if ((n >= 2830 && n <= 2836) || (n >= 3841 && n <= 3851) || (n >= 8000 && n <= 8099) || n === 8731 || n === 5122 || n === 6324) return 'Gesundheit';
  if (n === 3559 || (n >= 3570 && n <= 3579) || (n >= 3600 && n <= 3699 && !(n >= 3630 && n <= 3639)) || (n >= 7370 && n <= 7379) || (n >= 3820 && n <= 3829)) return 'Technologie';
  if ((n >= 4800 && n <= 4899) || (n >= 2710 && n <= 2741) || (n >= 7810 && n <= 7841) || (n >= 7900 && n <= 7999)) return 'Kommunikation & Medien';
  if (n === 6798 || (n >= 6500 && n <= 6553)) return 'Immobilien';
  if (n >= 6000 && n <= 6799) return 'Finanzen';
  if ((n >= 2000 && n <= 2199) || (n >= 5140 && n <= 5149) || (n >= 5400 && n <= 5499) || n === 5912 || n === 2844) return 'Basiskonsum';
  if ((n >= 3710 && n <= 3716) || (n >= 5000 && n <= 5999) || (n >= 7000 && n <= 7099) || (n >= 2300 && n <= 2399) || (n >= 3630 && n <= 3639) || (n >= 3940 && n <= 3949) || (n >= 1520 && n <= 1531) || n === 2451 || n === 2452 || n === 3011 || (n >= 2500 && n <= 2599) || (n >= 7500 && n <= 7599)) return 'Zyklischer Konsum';
  if ((n >= 1000 && n <= 1499) || (n >= 2600 && n <= 2699) || (n >= 2800 && n <= 2899) || (n >= 3080 && n <= 3089) || (n >= 3300 && n <= 3399) || (n >= 2400 && n <= 2499) || (n >= 3200 && n <= 3299)) return 'Rohstoffe & Chemie';
  if ((n >= 7300 && n <= 7399) || (n >= 8700 && n <= 8799) || (n >= 8100 && n <= 8399)) return 'Dienstleistungen';
  if ((n >= 1500 && n <= 1799) || (n >= 3400 && n <= 3599) || (n >= 3700 && n <= 3799) || (n >= 4000 && n <= 4799) || (n >= 3800 && n <= 3899)) return 'Industrie';
  return 'Sonstige';
}

// ISIN = Länderkürzel + CUSIP + Prüfziffer (nur für US-Wertpapiere eindeutig ableitbar)
export function cusipToIsin(cusip) {
  if (!/^[0-9]{3}[0-9A-Z]{5}[0-9]$/.test(cusip)) return null;
  const body = 'US' + cusip;
  const digits = body.split('').map(c => /[0-9]/.test(c) ? c : String(c.charCodeAt(0) - 55)).join('');
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let n = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 0) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return body + ((10 - (sum % 10)) % 10);
}

const US_EXCH = new Set(['US', 'UN', 'UW', 'UQ', 'UA', 'UP', 'UR', 'UV', 'UF']);
async function lookupTickers(cusips, anyExchange = false) {
  const out = {};
  let waits = 0;
  for (let i = 0; i < cusips.length; i += 10) {
    const batch = cusips.slice(i, i + 10);
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (process.env.OPENFIGI_KEY) headers['X-OPENFIGI-APIKEY'] = process.env.OPENFIGI_KEY;
      const res = await fetch('https://api.openfigi.com/v3/mapping', {
        method: 'POST', headers,
        body: JSON.stringify(batch.map(c => anyExchange ? { idType: 'ID_CUSIP', idValue: c } : { idType: 'ID_CUSIP', idValue: c, exchCode: 'US' }))
      });
      if (res.status === 429 && waits < 6) { waits++; console.warn('OpenFIGI rate limit – waiting 60 s'); await sleep(60000); i -= 10; continue; }
      if (!res.ok) throw new Error('OpenFIGI ' + res.status);
      const data = await res.json();
      data.forEach((d, j) => {
        const list = (d.data || []).filter(x => x.ticker);
        const x = list.find(y => US_EXCH.has(y.exchCode)) || (anyExchange ? null : list[0]);
        if (x) out[batch[j]] = { ticker: x.ticker, name: x.name || '' };
      });
    } catch (e) { console.warn('Ticker lookup failed (names are still shown):', e.message); }
    await sleep(process.env.OPENFIGI_KEY ? 300 : 2600);
  }
  return out;
}

// Name from SEC and OpenFIGI: the longer one after cleaning (for funds the OpenFIGI name, e.g. "iShares MSCI Brazil ETF")
function bestName(e) {
  const a = cleanName(prettyName(e.secRaw || '')), b = cleanName(prettyName(e.figiRaw || ''));
  if (b && isFund(e.secRaw)) return b;
  return a.length >= b.length ? a : b;
}

// Fill the securities cache (one entry per company = first 6 CUSIP characters)
export async function updateSecurities(cache, issuers, overrides) {
  const by = cache.bySecurity || (cache.bySecurity = {});
  const retry = d => !d || (Date.now() - new Date(d).getTime()) / 864e5 >= RETRY_DAYS;
  const need = [...issuers.entries()].filter(([k]) => !by[k] || (!by[k].ticker && retry(by[k].checked)));

  // 1. tickers via OpenFIGI
  if (need.length) {
    const cusips = [...new Set(need.flatMap(([, v]) => [...v.cusips]))];
    console.log(`Looking up ${need.length} new companies (${cusips.length} CUSIPs) at OpenFIGI …`);
    const found = await lookupTickers(cusips);
    const missing = cusips.filter(c => !found[c]);
    if (missing.length) Object.assign(found, await lookupTickers(missing, true));
    for (const [k, v] of need) {
      const hits = [...v.cusips].map(c => found[c]).filter(Boolean);
      const tickers = [...new Set(hits.map(h => h.ticker))];
      const e = by[k] || {};
      e.secRaw = v.issuer || e.secRaw || '';
      e.figiRaw = (hits[0] && hits[0].name) || e.figiRaw || '';
      e.name = e.name || bestName(e);
      e.ticker = tickers.join(' · ') || e.ticker || '';
      if (v.cusips.size) e.isin = cusipToIsin([...v.cusips].sort()[0]);
      e.checked = today();
      by[k] = e;
    }
  }

  // 2. sector via SEC company data (ticker -> CIK -> industry code)
  const nameKey = s => shortName(cleanName(prettyName(String(s || '')))).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const noTicker = Object.entries(by).filter(([k, e]) => issuers.has(k) && !e.ticker);
  const noSector = Object.entries(by).filter(([k, e]) => issuers.has(k) && !e.sector && (e.ticker ? true : retry(e.sectorChecked)));
  if (noSector.length || noTicker.length) {
    let map = null, names = null;
    try {
      const all = Object.values(await sec('https://www.sec.gov/files/company_tickers.json'));
      map = new Map(all.map(x => [String(x.ticker).toUpperCase(), x.cik_str]));
      names = new Map();
      for (const x of all) { const key = nameKey(x.title); if (key.length >= 3 && !names.has(key)) names.set(key, x); }
    } catch (e) { console.warn('SEC company list not available:', e.message); }
    // companies OpenFIGI did not know: find them by name in the SEC list
    const fuzzy = key => {
      if (!names || key.length < 5) return null;
      for (const [n, x] of names) if (n.length >= 5 && (n.startsWith(key) || key.startsWith(n))) return x;
      let best = null, bestLen = 0;
      for (const [n, x] of names) { let i = 0; while (i < n.length && i < key.length && n[i] === key[i]) i++; if (i > bestLen) { bestLen = i; best = x; } }
      return bestLen >= 12 ? best : null;
    };
    for (const [k, e] of noTicker) {
      const fixed = overrides[k] && overrides[k].ticker;
      if (fixed) { e.ticker = fixed; delete e.sector; continue; }
      const hit = names && (names.get(nameKey(e.secRaw)) || names.get(nameKey(e.name)) || fuzzy(nameKey(e.secRaw)));
      if (hit) { e.ticker = String(hit.ticker).toUpperCase(); e.cik = String(hit.cik_str); delete e.sector; console.log(`Ticker by name: ${e.name} -> ${e.ticker}`); }
    }
    for (const [k, e] of Object.entries(by)) if (issuers.has(k) && !e.sector && e.ticker && !noSector.find(([kk]) => kk === k)) noSector.push([k, e]);
    for (const [, e] of noSector) {
      e.sectorChecked = today();
      const first = (e.ticker || '').split(' · ')[0].toUpperCase().replace(/[\/.]/g, '-');
      const byNm = names && (names.get(nameKey(e.secRaw)) || names.get(nameKey(e.name)));
      const cik = (map && (map.get(first) || map.get(first.replace(/-.*$/, '')))) || (byNm && byNm.cik_str);
      if (!cik) { e.sector = sicToSector(0, e.name); continue; }
      try {
        const s = await sec(`https://data.sec.gov/submissions/CIK${pad(cik)}.json`);
        e.cik = String(cik);
        e.sic = s.sic || '';
        e.sector = sicToSector(s.sic, e.name);
      } catch (err) { console.warn(`Sector for ${e.name} not found: ${err.message}`); }
    }
  }

  // 3. fixed names and permanent page addresses
  const used = new Set(Object.values(by).map(e => e.slug).filter(Boolean));
  for (const [k, e] of Object.entries(by)) {
    if (e.secRaw || e.figiRaw) e.name = bestName(e);
    const ov = overrides[k] || overrides[(e.ticker || '').split(' · ')[0]];
    if (ov) { e.name = ov.name || e.name; e.short = ov.short || shortName(e.name); if (ov.sector) e.sector = ov.sector; }
    else e.short = shortName(e.name);
    if ((!e.sector || e.sector === 'Sonstige') && isFund(e.secRaw || e.name)) e.sector = 'ETFs & Fonds';
    if (!e.slug && issuers.has(k)) {
      let s = slugify(e.short) || slugify((e.ticker || k).split(' · ')[0]);
      if (used.has(s)) s = s + '-' + slugify((e.ticker || k).split(' · ')[0]);
      while (used.has(s)) s += '-' + k.toLowerCase();
      e.slug = s; used.add(s);
    }
  }
  return cache;
}

// ---------- main ----------
async function main() {
  if (!UA) {
    console.error('SEC_USER_AGENT is missing. Set it to e.g. "Whale Scopes you@example.com".');
    process.exit(1);
  }
  const { investors } = JSON.parse(await readFile(CONFIG, 'utf8'));
  const overrides = await readJson(OVERRIDES, {});
  let state = { trades: [] };
  try { state = JSON.parse(await readFile(OUT, 'utf8')); } catch { /* first run */ }
  const oldSnap = await readJson(PORTFOLIOS, { investors: [] });
  const cache = await readJson(SECURITIES, { _info: 'Automatisch gepflegt vom Bot: Name, Ticker, Branche und Seitenadresse je Unternehmen (Schlüssel = erste 6 Stellen der CUSIP).', bySecurity: {} });
  const now = new Date().toISOString();
  const candidates = [];
  const errors = [];
  const snapshot = [];
  const issuers = new Map();   // cusip6 -> { issuer, cusips }

  const note = (k, g) => {
    const x = issuers.get(k) || { issuer: g.issuer, cusips: new Set() };
    for (const c of g.cusips) x.cusips.add(c);
    issuers.set(k, x);
  };

  for (const inv of investors) {
    try {
      const filings = [];
      for (const cik of inv.ciks) {
        try { filings.push(...await listFilings(cik)); }
        catch (e) { console.warn(`${inv.name}: CIK ${cik} skipped (${e.message})`); }
      }
      if (!filings.length) throw new Error('no filings found for any CIK');
      const periods = [...new Set(filings.map(f => f.period))].sort().reverse();
      if (periods.length < 2) { console.log(`${inv.name}: not enough filings yet`); continue; }
      const cur = await portfolioFor(inv, filings, periods[0]);
      const prev = await portfolioFor(inv, filings, periods[1]);
      const moves = findMoves(inv, cur.groups, prev.groups);
      const dir = cur.filing.acc.replace(/-/g, '');
      const source = `https://www.sec.gov/Archives/edgar/data/${cur.filing.cik}/${dir}/`;
      for (const m of Object.values(moves)) {
        if (!m) continue;
        candidates.push(Object.assign(m, { investor: inv.id, disclosed: cur.filing.filed, asOf: periods[0], source }));
      }
      console.log(`${inv.name}: quarter ${periods[0]} vs ${periods[1]} → buy ${moves.buy ? moves.buy.issuer : '–'}, sell ${moves.sell ? moves.sell.issuer : '–'}`);

      // complete portfolio of both quarters for Deep Scope and Wal-Radar
      const positions = [];
      for (const k of [...new Set([...cur.groups.keys(), ...prev.groups.keys()])].sort()) {
        const c = cur.groups.get(k), p = prev.groups.get(k);
        const g = c || p;
        if (g.putCall && !inv.options) continue;
        if (isExcluded(inv, g.issuer)) continue;
        const sec6 = k.split('|')[0];
        if (c) note(sec6, c);
        if (p) note(sec6, p);
        positions.push({ sec: sec6, pc: g.putCall || '', v: c ? c.value : 0, s: c ? c.shares : 0, pv: p ? p.value : 0, ps: p ? p.shares : 0 });
      }
      snapshot.push({ id: inv.id, period: periods[0], prevPeriod: periods[1], filed: cur.filing.filed, source, positions });
      console.log(`${inv.name}: ${positions.length} positions saved for Deep Scope / Wal-Radar`);
    } catch (e) {
      console.error(`${inv.name}: ${e.message} (keeping old data)`);
      errors.push(inv.id);
      const old = (oldSnap.investors || []).find(x => x.id === inv.id);
      if (old) {
        snapshot.push(old);
        for (const p of old.positions) if (!issuers.has(p.sec)) issuers.set(p.sec, { issuer: (cache.bySecurity[p.sec] || {}).name || p.sec, cusips: new Set() });
      }
    }
  }

  // names, tickers, sectors and page addresses (cached; only new companies are looked up)
  for (const c of candidates) for (const x of c.cusips) note(secKey({ issuer: c.issuer, cusip: x }), { issuer: c.issuer, cusips: [x] });
  await updateSecurities(cache, issuers, overrides);
  const by = cache.bySecurity;

  for (const c of candidates) {
    const e = by[secKey({ issuer: c.issuer, cusip: c.cusips[0] })] || {};
    const optWord = c.putCall === 'put' ? 'Put-Optionen' : 'Call-Optionen';
    c.ticker = e.ticker || '';
    c.company = (e.name || prettyName(c.issuer)) + (c.putCall ? ` (${optWord})` : '');
    c.isin = cusipToIsin(c.cusips[0]);
    if (e.slug) c.slug = e.slug;
    delete c.issuer; delete c.cusips; delete c.putCall;
  }

  // the rule: newer quarter AND above threshold replaces; same quarter refreshes quietly; else keep
  const byId = Object.fromEntries(investors.map(i => [i.id, i]));
  const cards = new Map();
  for (const t of state.trades || []) {
    const inv = byId[t.investor];
    if (inv && t.value >= inv.threshold && !isExcluded(inv, t.company)) cards.set(t.investor + ':' + t.side, t);
  }
  let changed = 0;
  for (const c of candidates) {
    const key = c.investor + ':' + c.side;
    const cur = cards.get(key);
    if (!cur || c.asOf > cur.asOf) { cards.set(key, Object.assign(c, { addedAt: now, auto: true })); changed++; }
    else if (c.asOf === cur.asOf) cards.set(key, Object.assign(c, { addedAt: cur.addedAt || null, auto: true }));
  }
  // older cards that stay: add their page address if the company is known (by ISIN or name)
  const byIsin = new Map(Object.values(by).filter(e => e.slug && e.isin).map(e => [e.isin, e.slug]));
  const byName = new Map(Object.values(by).filter(e => e.slug).map(e => [normName(e.name), e.slug]));
  const known = new Set(Object.values(by).map(e => e.slug));
  for (const t of cards.values()) {
    if (t.slug && known.has(t.slug)) continue;
    const s = (t.isin && byIsin.get(t.isin)) || byName.get(normName(String(t.company).replace(/\s*\((Put|Call)-Optionen\)$/, '')));
    if (s) t.slug = s; else delete t.slug;
  }

  const content = {
    investors: investors.map(({ id, name, sub, initials, threshold, photo }) => ({ id, name, sub, initials, threshold, ...(photo ? { photo } : {}) })),
    trades: [...cards.values()]
  };
  // Nur speichern, wenn sich an den Daten wirklich etwas geändert hat. Sonst bleibt die Datei
  // unverändert – und Netlify muss die Seite nicht neu veröffentlichen (spart Credits).
  const same = JSON.stringify(content) === JSON.stringify({ investors: state.investors, trades: state.trades });
  if (same) {
    console.log('No data changes – trades.json stays as it is.');
  } else {
    // lastChecked = Zeitpunkt der letzten Datenänderung
    await writeFile(OUT, JSON.stringify({ lastChecked: now, ...content }, null, 2) + '\n');
  }

  const order = Object.fromEntries(investors.map((i, n) => [i.id, n]));
  snapshot.sort((a, b) => order[a.id] - order[b.id]);
  if (await writeIfChanged(PORTFOLIOS, { _info: 'Automatisch vom Bot erzeugt: komplette 13F-Depots der zwei neuesten Quartale je Investor (v/s = Wert in $/Aktien aktuell, pv/ps = Vorquartal, pc = put/call).', investors: snapshot })) console.log('data/portfolios.json: updated');
  if (await writeIfChanged(SECURITIES, cache)) console.log('data/securities.json: updated');

  console.log(`Done. ${changed} new big move(s). ${errors.length ? 'Errors for: ' + errors.join(', ') : ''}`);
  if (errors.length === investors.length) process.exit(1);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) main();
