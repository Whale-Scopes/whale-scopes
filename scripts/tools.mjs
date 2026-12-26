// Whale Scopes – Deep Scope (Einzelaktien-Analyse) und Wal-Radar (Überschneidungen).
// Rechnet aus data/portfolios.json + data/securities.json alle Kennzahlen aus und
// schreibt fertige HTML-Seiten (gut für Google): docs/deep-scope/, docs/aktie/<name>/, docs/wal-radar/.
// Wird von scripts/prerender.mjs aufgerufen. Keine Pakete nötig.

import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { splitRatio } from './update.mjs';

const SITE = 'https://whale-scopes.com';
const SIGNIFICANT = 0.002;   // Veränderungen unter 0,2 % des Depots gelten als Rauschen (Wal-Radar)
const MIN_FLOW = 5e6;        // … und mindestens 5 Mio. $

/* ====================================================================
   1. Rechnen
   ==================================================================== */
const qIndex = d => { const [y, m] = String(d).split('-').map(Number); return y * 4 + Math.floor((m - 1) / 3); };
const escA = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const av = (p, extra = '', tag = 'div') => p.photo
  ? `<${tag} class="avatar photo${extra ? ' ' + extra : ''}" aria-hidden="true"><img src="${escA(p.photo)}" alt="" width="52" height="52" loading="lazy" decoding="async"></${tag}>`
  : `<${tag} class="avatar${extra ? ' ' + extra : ''}" aria-hidden="true">${escA(p.initials)}</${tag}>`;
export const qLabel = d => { const [y, m] = String(d).split('-').map(Number); return `Q${Math.floor((m - 1) / 3) + 1} ${y}`; };

export function analyze({ portfolios, securities, config, politicians }) {
  const by = (securities && securities.bySecurity) || {};
  const cfg = Object.fromEntries((config.investors || []).map(i => [i.id, i]));
  const snaps = (portfolios.investors || []).filter(s => cfg[s.id]);
  if (!snaps.length) return null;

  const newest = snaps.map(s => s.period).sort().pop();
  const invs = snaps.map(s => {
    const c = cfg[s.id];
    const lag = qIndex(newest) - qIndex(s.period);
    const shares = s.positions.filter(p => !p.pc);
    return {
      id: s.id, name: c.name, sub: c.sub, initials: c.initials, photo: c.photo, options: !!c.options,
      period: s.period, prevPeriod: s.prevPeriod, filed: s.filed, source: s.source,
      status: lag === 0 ? 'current' : lag === 1 ? 'pending' : 'stale',
      total: shares.reduce((a, p) => a + p.v, 0), prevTotal: shares.reduce((a, p) => a + p.pv, 0),
      positions: s.positions
    };
  });
  const active = invs.filter(i => i.status !== 'stale');

  // ---- je Aktie alle Wale ----
  const stocks = new Map();
  for (const inv of invs) {
    for (const p of inv.positions) {
      const e = by[p.sec];
      if (!e || !e.slug) continue;
      let st = stocks.get(e.slug);
      if (!st) {
        st = { slug: e.slug, sec: p.sec, name: e.name, short: e.short || e.name, ticker: e.ticker || '', isin: e.isin || null,
          sector: e.sector || 'Sonstige', rows: [], politicians: [] };
        stocks.set(e.slug, st);
      }
      const adj = p.pc ? 1 : splitRatio({ shares: p.s, value: p.v }, { shares: p.ps, value: p.pv });
      const ps = p.ps * adj;
      const d = p.s - ps;
      const price = p.s > 0 ? p.v / p.s : (p.ps > 0 ? p.pv / p.ps : 0);
      let status;
      if (p.s > 0 && p.ps === 0) status = 'new';
      else if (p.s === 0 && p.ps > 0) status = 'exit';
      else if (Math.abs(d) < Math.max(1, ps * 0.005)) status = 'hold';
      else status = d > 0 ? 'add' : 'reduce';
      const flow = status === 'new' ? p.v : status === 'exit' ? -p.pv : status === 'hold' ? 0 : d * price;
      st.rows.push({
        inv, kind: p.pc || 'shares', v: p.v, s: p.s, pv: p.pv, ps, d, status, flow,
        pct: ps > 0 ? d / ps : null,
        weight: !p.pc && inv.total ? p.v / inv.total : 0,
        prevWeight: !p.pc && inv.prevTotal ? p.pv / inv.prevTotal : 0,
        stale: inv.status === 'stale',
        significant: !p.pc && Math.abs(flow) >= MIN_FLOW && Math.abs(flow) >= SIGNIFICANT * (inv.total || inv.prevTotal || 1)
      });
    }
  }

  // ---- Politiker zuordnen (über ISIN oder Ticker) ----
  for (const t of (politicians && politicians.trades) || []) {
    const person = (politicians.politicians || []).find(p => p.id === t.politician);
    for (const st of stocks.values()) {
      const tick = st.ticker.split(' · ').map(x => x.toUpperCase());
      if ((t.isin && t.isin === st.isin) || (t.ticker && tick.includes(String(t.ticker).toUpperCase()))) st.politicians.push({ person, trade: t });
    }
  }

  // ---- Wal-Score (0–100), nur aus aktuellen Meldungen, nur Aktien (keine Optionen) ----
  const N = Math.max(1, active.length);
  for (const st of stocks.values()) {
    const live = st.rows.filter(r => !r.stale && r.kind === 'shares');
    const holders = live.filter(r => r.s > 0);
    const involved = live.filter(r => r.status !== 'hold' || r.s > 0);
    const breadth = holders.length / N;
    const conviction = Math.min(1, Math.max(0, ...holders.map(r => r.weight)) / 0.15);
    const dir = involved.length ? involved.reduce((a, r) => a + (r.status === 'new' || r.status === 'add' ? 1 : r.status === 'reduce' || r.status === 'exit' ? -1 : 0), 0) / involved.length : -1;
    const momentum = holders.length || involved.length ? (dir + 1) / 2 : 0;
    st.score = Math.round(100 * (0.40 * breadth + 0.35 * conviction + 0.25 * momentum));
    st.parts = { breadth, conviction, momentum };
    st.holders = holders;
    st.combined = holders.reduce((a, r) => a + r.v, 0);
    st.live = live;
    // nur Aktien mit nennenswertem Wal-Engagement bekommen eine Seite in der Suche (keine dünnen Seiten)
    st.indexable = live.length > 0 && (st.combined >= 25e6 || holders.length >= 2 || live.some(r => Math.abs(r.flow) >= 25e6));
    st.lastmod = [...live.map(r => r.inv.filed)].sort().pop() || st.rows.map(r => r.inv.filed).sort().pop();
    st.rows.sort((a, b) => (a.stale - b.stale) || ((b.s > 0) - (a.s > 0)) || (b.v - a.v) || (b.pv - a.pv));
  }

  // ---- Wal-Radar ----
  const list = [...stocks.values()];
  const sigBuys = st => st.live.filter(r => r.significant && (r.status === 'new' || r.status === 'add'));
  const sigSells = st => st.live.filter(r => r.significant && (r.status === 'reduce' || r.status === 'exit'));
  const sum = rows => rows.reduce((a, r) => a + Math.abs(r.flow), 0);

  const together = rowsOf => list.map(st => ({ st, rows: rowsOf(st) }))
    .filter(x => new Set(x.rows.map(r => r.inv.id)).size >= 2)
    .sort((a, b) => (b.rows.length - a.rows.length) || (sum(b.rows) - sum(a.rows)));
  const opposite = list.map(st => ({ st, buys: sigBuys(st), sells: sigSells(st) }))
    .filter(x => x.buys.length && x.sells.length)
    .sort((a, b) => (sum(b.buys) + sum(b.sells)) - (sum(a.buys) + sum(a.sells)));
  const conviction = list.flatMap(st => st.live.filter(r => r.significant && (r.status === 'new' || r.status === 'add')).map(r => ({ st, r, delta: r.weight - r.prevWeight })))
    .filter(x => x.delta > 0).sort((a, b) => b.delta - a.delta).slice(0, 10);
  const exits = list.flatMap(st => st.live.filter(r => r.significant && (r.status === 'exit' || r.status === 'reduce')).map(r => ({ st, r, delta: r.weight - r.prevWeight })))
    .filter(x => x.delta < 0).sort((a, b) => a.delta - b.delta).slice(0, 6);

  const sectors = new Map();
  for (const st of list) for (const r of st.live) {
    const x = sectors.get(st.sector) || { sector: st.sector, buy: 0, sell: 0, value: 0 };
    if (r.flow > 0) x.buy += r.flow; else x.sell -= r.flow;
    x.value += r.v;
    sectors.set(st.sector, x);
  }
  const flows = [...sectors.values()].map(x => ({ ...x, net: x.buy - x.sell })).filter(x => x.buy + x.sell >= 1e6)
    .sort((a, b) => b.net - a.net);
  const mostHeld = list.filter(st => st.holders.length >= 2)
    .sort((a, b) => (b.holders.length - a.holders.length) || (b.combined - a.combined)).slice(0, 12);

  return {
    invs, active, newest, stocks: list,
    radar: { buys: together(sigBuys), sells: together(sigSells), opposite, conviction, exits, flows, mostHeld },
    lastmod: invs.map(i => i.filed).sort().pop()
  };
}

/* ====================================================================
   2. Texte und Bausteine
   ==================================================================== */
function helpers(WS) {
  const esc = WS.esc;
  const money = v => (Math.abs(v) >= 1e6 ? WS.money(Math.abs(v)) : WS.short(Math.abs(v)));
  const pct = (x, d = 1) => (x * 100).toLocaleString('de-DE', { maximumFractionDigits: d }) + ' %';
  const pp = x => (x >= 0 ? '+' : '−') + Math.abs(x * 100).toLocaleString('de-DE', { maximumFractionDigits: 1 }) + ' Pp.';
  const shares = n => n >= 1e6 ? (n / 1e6).toLocaleString('de-DE', { maximumFractionDigits: n >= 1e7 ? 0 : 1 }) + ' Mio.' : Math.round(n).toLocaleString('de-DE');
  const scoreWord = s => s >= 75 ? 'sehr hoch' : s >= 50 ? 'hoch' : s >= 25 ? 'moderat' : 'gering';
  const join = arr => arr.length <= 1 ? (arr[0] || '') : arr.slice(0, -1).join(', ') + ' und ' + arr[arr.length - 1];
  const STATUS = {
    new: ['NEUE POSITION', 'buy'], add: ['AUFGESTOCKT', 'buy'], reduce: ['REDUZIERT', 'sell'],
    exit: ['KOMPLETT VERKAUFT', 'sell'], hold: ['UNVERÄNDERT', 'hold']
  };
  const VERB = { new: 'neu gekauft', add: 'aufgestockt', reduce: 'reduziert', exit: 'komplett verkauft', hold: 'gehalten' };
  const stockHref = st => `/aktie/${st.slug}/`;
  const firstTicker = st => (st.ticker || '').split(' · ')[0];
  return { esc, money, pct, pp, shares, scoreWord, join, STATUS, VERB, stockHref, firstTicker };
}

const ICON_LOGO = '<svg width="28" height="28" viewBox="0 0 32 32" fill="none" stroke-width="2.2" aria-hidden="true"><circle cx="16" cy="16" r="11"/><circle cx="16" cy="16" r="3.5"/><path d="M16 1v6M16 25v6M1 16h6M25 16h6"/></svg>';
const ARROW = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';

// Kopfzeile mit den zwei Tools (auch für die von Hand gepflegten Seiten in derselben Form)
export function toolsNav(current) {
  const a = (href, label, key, icon) => `<a class="tool-link" href="${href}"${current === key ? ' aria-current="page"' : ''}>${icon}<span>${label}</span></a>`;
  return `<button class="menu-toggle" type="button" aria-expanded="false" aria-controls="tools-menu" aria-label="Tools öffnen"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5.5l6.5 6.5L9 18.5"/></svg></button>
    <nav class="tools-nav" id="tools-menu" aria-label="Tools">
      ${a('/deep-scope/', 'Deep Scope', 'scope', '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>')}
      ${a('/wal-radar/', 'Wal-Radar', 'radar', '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.5"/><path d="M12 12l5-5"/></svg>')}
    </nav>`;
}

function pageShell(WS, o) {
  const esc = WS.esc;
  const crumbs = o.crumbs.map((c, i) => ({ '@type': 'ListItem', position: i + 1, name: c[0], item: SITE + c[1] }));
  const ld = [{ '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: crumbs }, ...(o.ld || [])];
  const crumbHtml = o.crumbs.map((c, i) => i === o.crumbs.length - 1
    ? `<span aria-current="page">${esc(c[0])}</span>` : `<a href="${c[1]}">${esc(c[0])}</a>`).join('<span class="sep" aria-hidden="true">›</span>');
  return `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(o.title)}</title>
<meta name="description" content="${esc(o.description)}">
${o.noindex ? '<meta name="robots" content="noindex, follow">\n' : ''}<meta name="theme-color" content="#F4F9FE">
<link rel="canonical" href="${SITE}${o.path}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Whale Scopes">
<meta property="og:locale" content="de_DE">
<meta property="og:url" content="${SITE}${o.path}">
<meta property="og:title" content="${esc(o.title)}">
<meta property="og:description" content="${esc(o.description)}">
<meta property="og:image" content="${SITE}/og-image.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png?v=2">
<link rel="manifest" href="/manifest.webmanifest?v=2">
<meta name="apple-mobile-web-app-title" content="Whale Scopes">
<link rel="preload" href="/fonts/inter-tight-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/styles.css">
<!-- Besucherstatistik ohne Cookies (Umami, siehe Datenschutzerklärung) -->
<script defer src="https://cloud.umami.is/script.js" data-website-id="475a2504-5ea3-425f-859b-b7cc82db88a3"></script>
<script src="/common.js"></script>
<script>document.documentElement.classList.add('js')</script>
<script type="application/ld+json">
${JSON.stringify(ld.length === 1 ? ld[0] : ld, null, 2).replace(/</g, '\\u003c')}
</script>
</head>
<body>

<header>
  <div class="wrap bar">
    <a class="logo" href="/">
      ${ICON_LOGO}
      WHALE SCOPES
    </a>
    ${toolsNav(o.nav)}
    <span class="status" role="status">${esc(o.status)}</span>
  </div>
</header>

<main class="wrap tool-page">
  <nav class="crumbs" aria-label="Brotkrümel">${crumbHtml}</nav>
${o.main}
</main>

<footer>
  <div class="wrap foot-inner">
    <div>
      <strong style="color:var(--text);letter-spacing:.06em">WHALE SCOPES</strong>
      <p class="disclaimer" style="margin:6px 0 0">Nur zur Information, keine Anlageberatung. Daten: SEC-Meldungen (Form 13F), ausgewertet und berechnet von Whale Scopes. Mit „Werbung“ gekennzeichnete Links sind Affiliate-Links: Eröffnest du darüber ein Depot, erhalten wir eventuell eine Provision. Für dich ändert sich am Preis nichts.</p>
    </div>
    <div class="foot-right">
      <button type="button" class="pin-card" data-umami-event="startbildschirm" hidden>
        <img src="/icon-192.png?v=2" alt="" width="46" height="46">
        <span class="pin-card-text"><strong>Whale Scopes als App</strong><small>Immer auf dem neuesten Stand</small></span>
        <span class="pin-card-cta">Hinzufügen</span>
      </button>
      <nav class="foot-links" aria-label="Rechtliches">
      <a href="/">Investoren-Trades</a>
      <a href="/politiker.html">Politiker-Trades</a>
      <a href="/faq.html">FAQ</a>
      <a href="/impressum.html">Impressum</a>
      <a href="/datenschutz.html">Datenschutz</a>
      <button type="button" id="pin-btn" class="pin-btn" data-umami-event="startbildschirm" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="2" width="14" height="20" rx="3"/><path d="M12 8v8M8 12h8"/></svg>Auf Startbildschirm</button>
    </nav>
      <p id="pin-hint" class="pin-hint" role="status" hidden></p>
      <a class="tp-badge" href="https://de.trustpilot.com/review/whale-scopes.com" target="_blank" rel="noopener">
        <span class="tp-stars" aria-hidden="true">${'<svg viewBox="0 0 24 24"><path d="M12 2l2.9 6.9 7.1.6-5.4 4.7 1.7 7-6.3-3.9-6.3 3.9 1.7-7L2 9.5l7.1-.6z"/></svg>'.repeat(5)}</span>
        <span class="tp-text"><strong>Bewerte uns auf Trustpilot</strong><small>Deine Meinung hilft uns</small></span>
      </a>
    </div>
  </div>
</footer>
${o.script || ''}<script src="/menu.js" defer></script>
<script src="/pin.js" defer></script>
</body>
</html>
`;
}

/* ====================================================================
   3. Deep Scope: eine Seite pro Aktie
   ==================================================================== */
function stockPage(WS, m, st, brokers, related) {
  const h = helpers(WS);
  const { esc, money, pct, shares, scoreWord, join, STATUS, VERB } = h;
  const live = st.live;
  const N = m.active.length;
  const tick = h.firstTicker(st);
  const holderNames = st.holders.map(r => r.inv.name);
  const recent = live.filter(r => r.status !== 'hold');
  const asOf = [...new Set(live.map(r => r.inv.period))].sort().pop();

  // Zusammenfassung in einem Satz (auch für Google)
  let summary;
  if (st.holders.length) {
    summary = `${st.holders.length} von ${N} beobachteten Walen ${st.holders.length === 1 ? 'hält' : 'halten'} ${st.short}: ${join(holderNames)}.`;
  } else if (live.length) {
    summary = `Derzeit hält keiner der ${N} beobachteten Wale ${st.short} – zuletzt komplett verkauft von ${join(live.filter(r => r.status === 'exit').map(r => r.inv.name))}.`;
  } else {
    summary = `Derzeit hält keiner der ${N} beobachteten Wale ${st.short}.`;
  }
  if (recent.length) summary += ' Zuletzt: ' + join(recent.map(r => `${r.inv.name} hat ${VERB[r.status]}`)) + '.';

  const meter = (v, label) => `<div class="part"><div class="part-head"><span>${label}</span><span>${Math.round(v * 100)} %</span></div><div class="part-bar"><span style="width:${Math.round(v * 100)}%"></span></div></div>`;

  const card = (r, i) => {
    const [label, cls] = r.kind === 'put' ? ['PUT-OPTIONEN', 'sell'] : r.kind === 'call' ? ['CALL-OPTIONEN', 'buy'] : STATUS[r.status];
    const optNote = r.kind !== 'shares' ? ' Nominalwert der Optionen, nicht der eingesetzte Betrag.' : '';
    let note;
    if (r.status === 'new') note = `Komplett neue Position mit ${shares(r.s)} ${r.kind === 'shares' ? 'Aktien' : 'Aktien (Optionen)'}.`;
    else if (r.status === 'exit') note = `Position komplett verkauft (vorher ${shares(r.ps)} Aktien, ≈ ${money(r.pv)}).`;
    else if (r.status === 'hold') note = `Bestand unverändert bei ${shares(r.s)} Aktien.`;
    else note = `Bestand um ${Math.round(Math.abs(r.pct) * 100)} % ${r.d > 0 ? 'erhöht' : 'reduziert'} (${r.d > 0 ? '+' : '−'}${shares(Math.abs(r.d))} Aktien), geschätzt ≈ ${money(r.flow)} ${r.d > 0 ? 'gekauft' : 'verkauft'}.`;
    note += optNote;
    const value = r.s > 0 ? r.v : r.pv;
    const w = r.s > 0 ? r.weight : r.prevWeight;
    const weightHtml = r.kind === 'shares' ? `
      <div class="weight"><div class="weight-bar"><span style="width:${Math.max(2, Math.min(100, Math.round(w / 0.3 * 100)))}%"></span></div>
        <div class="weight-text"><strong>${pct(w)}</strong> ${r.s > 0 ? 'des gemeldeten Depots' : 'des Depots (vor dem Verkauf)'}${r.s > 0 && r.prevWeight ? ` <small>· vorher ${pct(r.prevWeight)}</small>` : ''}</div></div>` : '';
    return `
    <article class="card reveal${r.stale ? ' stale' : ''}" style="--delay:${(i % 3) * 90}ms">
      <div class="who">${av(r.inv)}
        <div><h3 class="name">${esc(r.inv.name)}</h3><div class="sub">${esc(r.inv.sub)}</div></div></div>
      <div class="row"><span class="label ${cls}">${label}</span>${r.stale ? '<span class="threshold">Veraltete Meldung</span>' : ''}</div>
      <div><div class="amount">${money(value)}</div><div class="amount-note">${r.s > 0 ? (r.kind === 'shares' ? 'Positionswert laut Meldung' : 'Nominalwert laut Meldung') : 'Wert vor dem Verkauf'}</div></div>${weightHtml}
      <p class="note">${esc(note)}</p>
      <div class="meta">Bestände vom ${WS.date(r.inv.period)} · gemeldet ${WS.date(r.inv.filed)}<br>
        <a href="${esc(r.inv.source)}" target="_blank" rel="noopener">Original-Meldung bei der SEC</a></div>
    </article>`;
  };

  const liveCards = live.map(card).join('');
  const staleRows = st.rows.filter(r => r.stale);
  const staleHtml = staleRows.length ? `
  <section class="moves" aria-labelledby="stale-title">
    <div class="sec-head reveal"><h2 id="stale-title">Ältere Meldungen</h2><p>Zählen nicht zum Wal-Score</p></div>
    <p class="note reveal" style="margin-bottom:16px">${esc(join([...new Set(staleRows.map(r => r.inv.name))]))} ${staleRows.length > 1 && new Set(staleRows.map(r => r.inv.id)).size > 1 ? 'melden' : 'meldet'} seit ${esc(qLabel(staleRows[0].inv.period))} keine aktuellen Bestände mehr. Das ist die letzte bekannte Position.</p>
    <div class="grid">${staleRows.map(card).join('')}</div>
  </section>` : '';

  const polHtml = st.politicians.length ? `
  <section class="moves" aria-labelledby="pol-title">
    <div class="sec-head reveal"><h2 id="pol-title">Auch Politiker haben gekauft</h2><p><a href="/politiker.html">Alle Politiker-Trades</a></p></div>
    <div class="grid">${st.politicians.map((x, i) => `
      <article class="card reveal" style="--delay:${(i % 3) * 90}ms">
        <div class="who">${x.person.photo ? `<div class="avatar photo" aria-hidden="true"><img src="${esc(x.person.photo)}" alt="" width="52" height="52" loading="lazy"></div>` : `<div class="avatar" aria-hidden="true">${esc(x.person.initials)}</div>`}<div><h3 class="name">${esc(x.person.name)}</h3><div class="sub">${esc(x.person.sub)}</div></div></div>
        <div class="row"><span class="label buy">${esc(x.trade.label || 'KAUF')}</span></div>
        <div><div class="amount range">${WS.range(x.trade.rangeLow, x.trade.rangeHigh)}</div><div class="amount-note">gemeldete Spanne</div></div>
        <p class="note">${esc(x.trade.note || '')}</p>
        <div class="meta">Gekauft: ${WS.date(x.trade.tradeDate)} · Gemeldet: ${WS.date(x.trade.disclosed)}<br><a href="${esc(x.trade.source)}" target="_blank" rel="noopener">${esc(x.trade.sourceLabel || 'Original-Meldung')}</a></div>
      </article>`).join('')}</div>
  </section>` : '';

  // Kurz gefragt – sichtbar UND als FAQ-Daten für Google
  const bh = live.find(r => r.inv.id === 'berkshire');
  const qa = [
    [`Welche großen Investoren halten ${st.short}?`, st.holders.length
      ? `Laut den neuesten 13F-Meldungen ${st.holders.length === 1 ? 'hält' : 'halten'} ${join(st.holders.map(r => `${r.inv.name} (${pct(r.weight)} des Depots)`))} die Aktie. Zusammen sind das gemeldete Positionen im Wert von rund ${money(st.combined)}.`
      : `Derzeit hält keiner der von Whale Scopes beobachteten Investoren (${join(m.active.map(i => i.name))}) ${st.short}.`],
    [`Wer hat ${st.short} zuletzt gekauft oder verkauft?`, recent.length
      ? join(recent.map(r => `${r.inv.name} hat ${VERB[r.status]}${r.status === 'hold' ? '' : ` (≈ ${money(r.flow)})`}`)) + ` – laut den Meldungen für ${qLabel(asOf)}.`
      : `In den neuesten Meldungen hat keiner der beobachteten Investoren seine Position in ${st.short} verändert.`],
    [`Hält Berkshire Hathaway (Warren Buffett) ${st.short}?`, bh && bh.s > 0
      ? `Ja. Laut Meldung für ${qLabel(bh.inv.period)} hält Berkshire Hathaway ${shares(bh.s)} Aktien im Wert von rund ${money(bh.v)}. Das sind ${pct(bh.weight)} des gemeldeten Depots.`
      : bh && bh.status === 'exit' ? `Nicht mehr. Berkshire Hathaway hat die Position laut Meldung für ${qLabel(bh.inv.period)} komplett verkauft.`
      : `Nein. In der neuesten 13F-Meldung von Berkshire Hathaway taucht ${st.short} nicht auf.`]
  ];

  const relatedHtml = related.length ? `
  <section class="moves" aria-labelledby="rel-title">
    <div class="sec-head reveal"><h2 id="rel-title">Mehr aus ${esc(st.sector)}</h2><p><a href="/deep-scope/">Alle Aktien im Deep Scope</a></p></div>
    <div class="chips reveal">${related.map(o => `<a class="chip" href="${h.stockHref(o)}"><strong>${esc(o.short)}</strong><span class="score-pill s${Math.floor(o.score / 25)}">${o.score}</span></a>`).join('')}</div>
  </section>` : '';

  const title = `${st.short}${tick ? ` (${tick})` : ''}: Welche Investoren halten die Aktie? | Whale Scopes`;
  const desc = st.holders.length
    ? `${st.holders.length} von ${N} großen Investoren halten ${st.short}: ${join(holderNames)}. Wal-Score ${st.score}/100, Käufe, Verkäufe und Depotanteile aus den SEC-Meldungen.`
    : `Welche großen Investoren halten ${st.short}? Käufe, Verkäufe und Depotanteile von Berkshire Hathaway, Ackman & Co. aus den offiziellen SEC-Meldungen.`;

  const main = `
  <section class="hero scope-hero">
    <div class="eyebrow reveal">DEEP SCOPE${tick ? ' · ' + esc(st.ticker) : ''}</div>
    <h1 class="reveal" style="--delay:80ms">${esc(st.short)}</h1>
    <p class="lead reveal" style="--delay:160ms">${esc(summary)}</p>
    <div class="facts reveal" style="--delay:220ms"><span>${esc(st.sector)}</span>${st.isin ? `<span>ISIN ${esc(st.isin)}</span>` : ''}${asOf ? `<span>Datenstand ${esc(qLabel(asOf))}</span>` : ''}</div>
  </section>

  <section class="scope-top">
    <div class="score-card reveal">
      <div class="score-head"><span>WAL-SCORE</span><a href="#wal-score">Wie wird das berechnet?</a></div>
      <div class="score-num"><strong>${st.score}</strong><span>/100</span></div>
      <div class="score-meter" role="img" aria-label="Wal-Score ${st.score} von 100"><span style="width:${st.score}%"></span></div>
      <div class="score-word">Interesse der Profis: <strong>${scoreWord(st.score)}</strong></div>
      <div class="parts">${meter(st.parts.breadth, 'Breite – wie viele Wale halten sie')}${meter(st.parts.conviction, 'Überzeugung – größter Depotanteil')}${meter(st.parts.momentum, 'Richtung – zuletzt gekauft oder verkauft')}</div>
    </div>
    <div class="score-side reveal" style="--delay:90ms">
      <div class="kpis">
        <div><strong>${st.holders.length} von ${N}</strong><span>Walen halten ${esc(st.short)}</span></div>
        <div><strong>${st.combined ? money(st.combined) : '–'}</strong><span>gemeldete Positionen zusammen</span></div>
        <div><strong>${st.holders.length ? pct(Math.max(...st.holders.map(r => r.weight))) : '–'}</strong><span>größter Depotanteil</span></div>
      </div>
      ${WS.brokerBox(brokers, st.isin)}
    </div>
  </section>

  <section class="moves" aria-labelledby="holders-title">
    <div class="sec-head reveal"><h2 id="holders-title">${st.holders.length ? `Diese Wale halten ${esc(st.short)}` : `Wale und ${esc(st.short)}`}</h2><p>Aus den neuesten 13F-Meldungen</p></div>
    ${live.length ? `<div class="grid">${liveCards}</div>` : `<p class="note">Keiner der beobachteten Investoren hat ${esc(st.short)} in den aktuellen Meldungen.</p>`}
  </section>
${staleHtml}${polHtml}
  <section class="qa" aria-labelledby="qa-title">
    <h2 id="qa-title" class="reveal">Kurz gefragt</h2>
    ${qa.map(([q, a]) => `<div class="qa-item reveal"><h3>${esc(q)}</h3><p>${esc(a)}</p></div>`).join('')}
  </section>
${relatedHtml}
  ${scoreExplainer()}`;

  const ld = [
    { '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: qa.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) },
    { '@context': 'https://schema.org', '@type': 'WebPage', name: title, description: desc, url: `${SITE}/aktie/${st.slug}/`, inLanguage: 'de', dateModified: st.lastmod,
      about: { '@type': 'Corporation', name: st.name, ...(tick ? { tickerSymbol: tick } : {}) }, isPartOf: { '@type': 'WebSite', name: 'Whale Scopes', url: SITE + '/' } }
  ];

  return pageShell(WS, {
    title, description: desc, path: `/aktie/${st.slug}/`, nav: 'scope', status: `Datenstand ${asOf ? qLabel(asOf) : qLabel(m.newest)}`,
    noindex: !st.indexable, ld,
    crumbs: [['Whale Scopes', '/'], ['Deep Scope', '/deep-scope/'], [st.short, `/aktie/${st.slug}/`]],
    main
  });
}

function scoreExplainer() {
  return `<section class="how" id="wal-score" aria-labelledby="score-title">
    <h2 id="score-title" class="reveal" style="margin-bottom:22px">So entsteht der Wal-Score</h2>
    <div class="how-grid">
      <div class="reveal"><strong>Breite · 40 %</strong><span>Wie viele der beobachteten Investoren die Aktie laut ihrer neuesten Meldung halten.</span></div>
      <div class="reveal" style="--delay:100ms"><strong>Überzeugung · 35 %</strong><span>Wie groß der Anteil im Depot ist. Ab 15 % eines Depots gilt das als volle Überzeugung.</span></div>
      <div class="reveal" style="--delay:200ms"><strong>Richtung · 25 %</strong><span>Ob die Wale zuletzt gekauft oder verkauft haben. Neue Positionen und Zukäufe zählen positiv, Verkäufe negativ.</span></div>
    </div>
    <p class="score-disclaimer reveal">Der Wal-Score beschreibt nur, wie stark große Investoren laut ihren Pflichtmeldungen in einer Aktie engagiert sind. Er ist keine Bewertung der Aktie und keine Kauf- oder Verkaufsempfehlung. Die Meldungen erscheinen bis zu 45 Tage nach Quartalsende.</p>
  </section>`;
}

/* ====================================================================
   4. Deep Scope: Übersicht mit Suche
   ==================================================================== */
function scopeIndex(WS, m) {
  const h = helpers(WS);
  const { esc, money } = h;
  const list = m.stocks.filter(s => s.indexable).sort((a, b) => a.short.localeCompare(b.short, 'de'));
  const top = [...list].sort((a, b) => (b.score - a.score) || (b.combined - a.combined)).slice(0, 6);
  const avatars = st => st.holders.map(r => `<span title="${esc(r.inv.name)}">${esc(r.inv.initials)}</span>`).join('');

  const topHtml = top.map((st, i) => `
      <a class="stock-card reveal" href="${h.stockHref(st)}" style="--delay:${(i % 3) * 90}ms">
        <div class="stock-card-head"><div><div class="company">${esc(st.short)}</div><div class="ticker">${esc(st.ticker)}</div></div>
          <div class="score-badge s${Math.floor(st.score / 25)}"><strong>${st.score}</strong><span>Wal-Score</span></div></div>
        <div class="mini-avatars" aria-label="Gehalten von ${esc(st.holders.map(r => r.inv.name).join(', '))}">${avatars(st)}</div>
        <p class="note">${st.holders.length} von ${m.active.length} Walen · zusammen ${money(st.combined)}</p>
        <span class="go">Analyse ansehen ${ARROW}</span>
      </a>`).join('');

  const rows = list.map(st => `
      <li data-q="${esc((st.short + ' ' + st.name + ' ' + st.ticker + ' ' + (st.isin || '')).toLowerCase())}"><a class="stock-row" href="${h.stockHref(st)}">
        <span class="sr-name"><strong>${esc(st.short)}</strong><small>${esc(st.ticker)}${st.ticker ? ' · ' : ''}${esc(st.sector)}</small></span>
        ${st.holders.length ? `<span class="mini-avatars">${avatars(st)}</span>` : '<span class="sold">zuletzt verkauft</span>'}
        <span class="score-pill s${Math.floor(st.score / 25)}" title="Wal-Score">${st.score}</span>
      </a></li>`).join('');

  const main = `
  <section class="hero">
    <div class="eyebrow reveal">DEEP SCOPE</div>
    <h1 class="reveal" style="--delay:80ms">Welche Wale stecken in deiner Aktie?</h1>
    <p class="lead reveal" style="--delay:160ms">Such eine Aktie und sieh sofort, welche der großen Investoren sie halten, wer zuletzt gekauft oder verkauft hat und wie stark die Profis insgesamt investiert sind – mit dem Wal-Score.</p>
    <div class="scope-search reveal" style="--delay:220ms">
      <label for="q">Aktie, Ticker oder ISIN</label>
      <div class="search-box"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>
        <input id="q" type="search" placeholder="z. B. Apple, NVDA, Bank of America" autocomplete="off" spellcheck="false" aria-describedby="q-hint"></div>
      <p id="q-hint" class="q-hint">${list.length} Aktien aus den Depots von ${esc(h.join(m.active.map(i => i.name)))}.</p>
    </div>
  </section>

  <section class="moves" id="top-section" aria-labelledby="top-title">
    <div class="sec-head reveal"><h2 id="top-title">Im Fokus der Wale</h2><p>Die höchsten Wal-Scores</p></div>
    <div class="stock-grid">${topHtml}</div>
  </section>

  <section class="moves" aria-labelledby="all-title">
    <div class="sec-head reveal"><h2 id="all-title">Alle Aktien von A bis Z</h2><p id="count">${list.length} Aktien</p></div>
    <ul class="stock-list" id="stock-list">${rows}
    </ul>
    <p class="note" id="no-hit" hidden>Keine Treffer. Deep Scope kennt nur Aktien, die mindestens einer der beobachteten Investoren hält oder zuletzt verkauft hat.</p>
  </section>

  ${scoreExplainer()}`;

  const script = `<script>
/* Suche: filtert die fertige Liste direkt im Browser. Eingaben werden nirgendwohin gesendet. */
(function () {
  var q = document.getElementById('q'), items = [].slice.call(document.querySelectorAll('#stock-list li'));
  var top = document.getElementById('top-section'), count = document.getElementById('count'), none = document.getElementById('no-hit');
  var total = items.length;
  function norm(s) { return s.toLowerCase().normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '').trim(); }
  function run() {
    var t = norm(q.value), n = 0;
    items.forEach(function (li) { var hit = !t || norm(li.getAttribute('data-q')).indexOf(t) !== -1; li.hidden = !hit; if (hit) n++; });
    top.hidden = !!t; none.hidden = n > 0;
    count.textContent = t ? n + ' von ' + total + ' Aktien' : total + ' Aktien';
  }
  q.addEventListener('input', run);
  q.addEventListener('keydown', function (e) { if (e.key === 'Enter') { var first = items.filter(function (li) { return !li.hidden; })[0]; if (first) location.href = first.querySelector('a').href; } });
  var p = new URLSearchParams(location.search).get('q'); if (p) { q.value = p; run(); }
})();
</script>
`;

  return pageShell(WS, {
    title: 'Deep Scope: Welche Investoren halten deine Aktie? | Whale Scopes',
    description: `Aktie suchen und sehen, welche großen Investoren sie halten: Depotanteile, Käufe und Verkäufe von Berkshire Hathaway, Ackman & Co. – mit Wal-Score. ${list.length} Aktien, aus SEC-Meldungen.`,
    path: '/deep-scope/', nav: 'scope', status: `Datenstand ${qLabel(m.newest)}`,
    crumbs: [['Whale Scopes', '/'], ['Deep Scope', '/deep-scope/']],
    ld: [{ '@context': 'https://schema.org', '@type': 'WebApplication', name: 'Deep Scope', url: SITE + '/deep-scope/', applicationCategory: 'FinanceApplication', operatingSystem: 'Web', inLanguage: 'de', isAccessibleForFree: true,
      description: 'Zeigt für jede Aktie, welche großen Investoren sie laut 13F-Meldungen halten, mit Depotanteilen, Käufen, Verkäufen und Wal-Score.' }],
    main, script
  });
}

/* ====================================================================
   5. Wal-Radar
   ==================================================================== */
function radarPage(WS, m) {
  const h = helpers(WS);
  const { esc, money, pct, pp, join, STATUS } = h;
  const R = m.radar;
  const link = st => `<a href="${h.stockHref(st)}">${esc(st.short)}</a>`;
  const chip = r => {
    const txt = r.status === 'new' ? 'neu' : r.status === 'exit' ? 'raus' : (r.pct > 0 ? '+' : '−') + Math.round(Math.abs(r.pct) * 100) + ' %';
    return `<span class="who-chip ${STATUS[r.status][1]}" title="${esc(r.inv.name)}"><b>${esc(r.inv.initials)}</b>${txt}</span>`;
  };
  const empty = t => `<p class="note empty-note reveal">${t}</p>`;

  const groupCards = (items, kind) => items.slice(0, 9).map((x, i) => `
      <article class="radar-card reveal" style="--delay:${(i % 3) * 90}ms">
        <div class="rc-head"><div><div class="company">${link(x.st)}</div><div class="ticker">${esc(x.st.ticker)} · ${esc(x.st.sector)}</div></div>
          <span class="label ${kind}">${x.rows.length} WALE</span></div>
        <div class="who-chips">${x.rows.map(chip).join('')}</div>
        <div><div class="amount small">≈ ${money(x.rows.reduce((a, r) => a + Math.abs(r.flow), 0))}</div><div class="amount-note">zusammen ${kind === 'buy' ? 'gekauft' : 'verkauft'} (Schätzung)</div></div>
        <p class="note">${esc(join(x.rows.map(r => `${r.inv.name} ${h.VERB[r.status]}`)))}.</p>
        <a class="go" href="${h.stockHref(x.st)}">Deep Scope ${ARROW}</a>
      </article>`).join('');

  const oppHtml = R.opposite.slice(0, 6).map((x, i) => `
      <article class="radar-card reveal" style="--delay:${(i % 3) * 90}ms">
        <div class="rc-head"><div><div class="company">${link(x.st)}</div><div class="ticker">${esc(x.st.ticker)} · ${esc(x.st.sector)}</div></div><span class="label hold">GEGENWETTE</span></div>
        <div class="versus"><div><span class="vs-head buy">Kaufen</span>${x.buys.map(chip).join('')}</div><div><span class="vs-head sell">Verkaufen</span>${x.sells.map(chip).join('')}</div></div>
        <p class="note">${esc(join(x.buys.map(r => r.inv.name)))} ${x.buys.length > 1 ? 'kaufen' : 'kauft'}, ${esc(join(x.sells.map(r => r.inv.name)))} ${x.sells.length > 1 ? 'verkaufen' : 'verkauft'}.</p>
        <a class="go" href="${h.stockHref(x.st)}">Deep Scope ${ARROW}</a>
      </article>`).join('');

  const convRow = (x, i) => `
      <li class="conv-row reveal" style="--delay:${(i % 5) * 60}ms">
        ${av(x.r.inv, 'sm', 'span')}
        <span class="conv-main"><strong>${link(x.st)}</strong><small>${esc(x.r.inv.name)} · ${{ new: 'Neue Position', add: 'Aufgestockt', reduce: 'Reduziert', exit: 'Komplett verkauft', hold: 'Unverändert' }[x.r.status]}</small></span>
        <span class="conv-num ${x.delta > 0 ? 'buy' : 'sell'}"><strong>${pp(x.delta)}</strong><small>${x.r.s > 0 ? 'jetzt ' + pct(x.r.weight) : 'vorher ' + pct(x.r.prevWeight)}</small></span>
      </li>`;

  const maxFlow = Math.max(1, ...R.flows.map(f => Math.abs(f.net)));
  const flowHtml = R.flows.map((f, i) => `
      <li class="flow-row reveal" style="--delay:${(i % 5) * 60}ms">
        <span class="flow-name">${esc(f.sector)}</span>
        <span class="flow-track"><span class="flow-neg">${f.net < 0 ? `<i style="width:${Math.max(2, Math.round(-f.net / maxFlow * 100))}%"></i>` : ''}</span><span class="flow-pos">${f.net > 0 ? `<i style="width:${Math.max(2, Math.round(f.net / maxFlow * 100))}%"></i>` : ''}</span></span>
        <span class="flow-num ${f.net >= 0 ? 'buy' : 'sell'}">${f.net >= 0 ? '+' : '−'}${money(f.net)}</span>
      </li>`).join('');

  const heldHtml = R.mostHeld.map(st => `
      <li><a class="stock-row" href="${h.stockHref(st)}">
        <span class="sr-name"><strong>${esc(st.short)}</strong><small>${esc(st.ticker)} · zusammen ${money(st.combined)}</small></span>
        <span class="mini-avatars">${st.holders.map(r => `<span title="${esc(r.inv.name)}">${esc(r.inv.initials)}</span>`).join('')}</span>
        <span class="score-pill s${Math.floor(st.score / 25)}" title="Wal-Score">${st.score}</span>
      </a></li>`).join('');

  const statusChips = m.invs.map(i => `<span class="inv-chip ${i.status}"><b>${esc(i.initials)}</b>${esc(i.name)} · ${i.status === 'stale' ? 'keine aktuellen Meldungen' : qLabel(i.period)}${i.status === 'pending' ? ' (neue Meldung steht aus)' : ''}</span>`).join('');
  const periods = [...new Set(m.active.map(i => qLabel(i.period)))];

  const main = `
  <section class="hero">
    <div class="eyebrow reveal">WAL-RADAR</div>
    <h1 class="reveal" style="--delay:80ms">Wo die Wale gerade gemeinsam aktiv sind.</h1>
    <p class="lead reveal" style="--delay:160ms">Ein einzelner Trade sagt wenig. Spannend wird es, wenn mehrere große Investoren dasselbe tun – oder sich klar widersprechen. Das Wal-Radar zeigt die Überschneidungen aus den neuesten SEC-Meldungen.</p>
    <div class="inv-chips reveal" style="--delay:220ms">${statusChips}</div>
  </section>

  <section class="moves" aria-labelledby="r-buy">
    <div class="sec-head reveal"><h2 id="r-buy">Gemeinsam gekauft</h2><p>Mindestens zwei Wale haben zugekauft</p></div>
    ${R.buys.length ? `<div class="radar-grid">${groupCards(R.buys, 'buy')}</div>` : empty('In den neuesten Meldungen hat keine Aktie mehrere größere Käufer. Das kommt öfter vor, als man denkt – große Investoren gehen meist eigene Wege.')}
  </section>

  <section class="moves" aria-labelledby="r-sell">
    <div class="sec-head reveal"><h2 id="r-sell">Gemeinsam verkauft</h2><p>Mindestens zwei Wale haben reduziert oder sind ausgestiegen</p></div>
    ${R.sells.length ? `<div class="radar-grid">${groupCards(R.sells, 'sell')}</div>` : empty('In den neuesten Meldungen trennen sich nicht mehrere Wale gleichzeitig von derselben Aktie.')}
  </section>

  <section class="moves" aria-labelledby="r-opp">
    <div class="sec-head reveal"><h2 id="r-opp">Gegenwetten</h2><p>Einer kauft, was ein anderer verkauft</p></div>
    ${R.opposite.length ? `<div class="radar-grid">${oppHtml}</div>` : empty('Aktuell gibt es keine Aktie, bei der ein Wal kauft und ein anderer verkauft.')}
  </section>

  <section class="moves" aria-labelledby="r-conv">
    <div class="sec-head reveal"><h2 id="r-conv">Überzeugungs-Trades</h2><p>Größter Zuwachs am eigenen Depot, in Prozentpunkten</p></div>
    ${R.conviction.length ? `<ol class="conv-list">${R.conviction.map(convRow).join('')}</ol>` : empty('Keine größeren Zukäufe in den neuesten Meldungen.')}
    ${R.exits.length ? `<h3 class="sub-h reveal">Die deutlichsten Rückzüge</h3><ol class="conv-list">${R.exits.map(convRow).join('')}</ol>` : ''}
  </section>

  <section class="moves" aria-labelledby="r-flow">
    <div class="sec-head reveal"><h2 id="r-flow">Geldströme nach Branchen</h2><p>Käufe minus Verkäufe, geschätzt</p></div>
    ${R.flows.length ? `<ul class="flow-list">${flowHtml}</ul><p class="q-hint reveal">Branchen laut SEC-Branchencode des Unternehmens. Beträge sind aus gemeldeten Stückzahlen und Kursen am Quartalsende geschätzt.</p>` : empty('Noch keine Daten.')}
  </section>

  <section class="moves" aria-labelledby="r-held">
    <div class="sec-head reveal"><h2 id="r-held">Von mehreren Walen gehalten</h2><p>Die größten gemeinsamen Positionen</p></div>
    ${R.mostHeld.length ? `<ul class="stock-list">${heldHtml}</ul>` : empty('Aktuell hält keine Aktie mehr als ein Wal.')}
  </section>

  <section class="how" aria-labelledby="r-how">
    <h2 id="r-how" class="reveal" style="margin-bottom:22px">So liest du das Radar</h2>
    <div class="how-grid">
      <div class="reveal"><strong>Nur echte Bewegungen</strong><span>Veränderungen unter 0,2 % eines Depots zählen als Rauschen und werden ignoriert. Optionen zählen nicht mit.</span></div>
      <div class="reveal" style="--delay:100ms"><strong>Neueste Meldung je Wal</strong><span>Jeder Investor wird mit seiner neuesten 13F-Meldung verglichen${periods.length ? ` (aktuell ${esc(join(periods))})` : ''}. Wer seit Längerem nicht mehr meldet, fließt nicht ein.</span></div>
      <div class="reveal" style="--delay:200ms"><strong>Hinweise, keine Empfehlungen</strong><span>Das Radar zeigt, wo Profis laut Pflichtmeldungen gemeinsam aktiv waren – bis zu 45 Tage im Nachhinein. Es ist keine Anlageberatung.</span></div>
    </div>
  </section>`;

  const nb = R.buys.slice(0, 3).map(x => x.st.short);
  return pageShell(WS, {
    title: 'Wal-Radar: Was große Investoren gemeinsam kaufen | Whale Scopes',
    description: `Welche Aktien kaufen mehrere große Investoren gleichzeitig? Konsens-Käufe, Gegenwetten, Überzeugungs-Trades und Geldströme nach Branchen aus den 13F-Meldungen${nb.length ? ' – aktuell u. a. ' + nb.join(', ') : ''}.`,
    path: '/wal-radar/', nav: 'radar', status: `Datenstand ${qLabel(m.newest)}`,
    crumbs: [['Whale Scopes', '/'], ['Wal-Radar', '/wal-radar/']],
    ld: [{ '@context': 'https://schema.org', '@type': 'WebPage', name: 'Wal-Radar', url: SITE + '/wal-radar/', inLanguage: 'de', dateModified: m.lastmod,
      description: 'Überschneidungen in den 13F-Meldungen großer Investoren: gemeinsame Käufe und Verkäufe, Gegenwetten, Überzeugungs-Trades und Geldströme nach Branchen.' }],
    main
  });
}

/* ====================================================================
   6. Schreiben
   ==================================================================== */
async function writeIfChanged(url, text) {
  let old = '';
  try { old = await readFile(url, 'utf8'); } catch {}
  if (old === text) return false;
  await mkdir(new URL('.', url), { recursive: true });
  await writeFile(url, text);
  return true;
}

// Gibt die URLs für die Sitemap zurück: [{ loc, lastmod, changefreq, priority }]
export async function buildTools({ docs, WS, brokers, model, securities }) {
  if (!model) { console.log('Deep Scope / Wal-Radar: noch keine Depotdaten (data/portfolios.json) – übersprungen.'); return []; }
  let written = 0;
  const urls = [];
  if (await writeIfChanged(docs('deep-scope/index.html'), scopeIndex(WS, model))) written++;
  urls.push({ loc: '/deep-scope/', lastmod: model.lastmod, changefreq: 'weekly', priority: '0.9' });
  if (await writeIfChanged(docs('wal-radar/index.html'), radarPage(WS, model))) written++;
  urls.push({ loc: '/wal-radar/', lastmod: model.lastmod, changefreq: 'weekly', priority: '0.9' });

  const bySector = new Map();
  for (const st of model.stocks) if (st.indexable) (bySector.get(st.sector) || bySector.set(st.sector, []).get(st.sector)).push(st);
  const known = new Set();
  for (const st of model.stocks) {
    known.add(st.slug);
    const related = (bySector.get(st.sector) || []).filter(o => o.slug !== st.slug).sort((a, b) => b.score - a.score || b.combined - a.combined).slice(0, 8);
    if (await writeIfChanged(docs(`aktie/${st.slug}/index.html`), stockPage(WS, model, st, brokers, related))) written++;
    if (st.indexable) urls.push({ loc: `/aktie/${st.slug}/`, lastmod: st.lastmod, changefreq: 'weekly', priority: st.holders.length ? '0.7' : '0.5' });
  }

  // Aktien, die früher eine Seite hatten, aber in keinem Depot mehr vorkommen: Seite bleibt erreichbar
  const by = (securities && securities.bySecurity) || {};
  let existing = [];
  try { existing = await readdir(docs('aktie/')); } catch {}
  for (const slug of existing) {
    if (known.has(slug)) continue;
    const e = Object.values(by).find(x => x.slug === slug);
    if (!e) continue;
    const st = { slug, sec: '', name: e.name, short: e.short || e.name, ticker: e.ticker || '', isin: e.isin || null, sector: e.sector || 'Sonstige',
      rows: [], live: [], holders: [], politicians: [], score: 0, parts: { breadth: 0, conviction: 0, momentum: 0 }, combined: 0, indexable: false, lastmod: model.lastmod };
    if (await writeIfChanged(docs(`aktie/${slug}/index.html`), stockPage(WS, model, st, brokers, []))) written++;
  }
  console.log(`Deep Scope / Wal-Radar: ${model.stocks.length} Aktien, ${written} Seite(n) neu geschrieben.`);
  return urls;
}
