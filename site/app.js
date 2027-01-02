'use strict';

const $ = selector => document.querySelector(selector);
const icon = name => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const say = message => { $('#demo-status').textContent = message; };

// The demo rows come from the same sample database as the screenshots.
const DATA = {
  top: [['Alpenglow Imports', 'Germany', 28, 7026.4], ['Bayview Seafood', 'Canada', 21, 5076], ['Sakura Trading Co', 'Japan', 22, 4367.85], ['Nordlys Handel', 'Norway', 17, 4061.55], ['Thistledown Market', 'United Kingdom', 19, 3971.7], ['Schwarzwald Handel', 'Germany', 15, 3490.6], ['Outback Pantry', 'Australia', 16, 3477.7], ['Midnight Sun Supply', 'Norway', 14, 3061.7], ['Cobblestone Provisions', 'United Kingdom', 14, 2933.3], ['Costa Dorada Foods', 'Spain', 14, 2431.05], ['Green Isle Foods', 'Ireland', 7, 2338.25], ['Sierra Nevada Foods', 'Spain', 11, 2291.2], ['Lakeshore Grocers', 'Canada', 9, 2284], ['Amber Coast Supply', 'Poland', 9, 2242.2], ['Pampas Mercado', 'Argentina', 8, 1990.4], ['Blue Fjord Foods', 'Norway', 8, 1953.3], ['Porto Alimentar', 'Portugal', 8, 1883.3], ['Golden Gate Deli', 'United States', 7, 1628.3], ['Rheinland Feinkost', 'Germany', 5, 1310.9], ['Maple & Rye', 'Canada', 5, 923.25], ['Harbor Street Market', 'United States', 1, 585.3], ['Kyoto Kitchen', 'Japan', 2, 387.3]],
  category: [['Seafood', 137, 1065, 25708.7], ['Beverages', 138, 1042, 11229.75], ['Dairy', 86, 527, 7550.6], ['Confections', 80, 525, 5497.5], ['Grains', 89, 663, 5142.6], ['Condiments', 79, 560, 4586.4]],
  pending: [[236, 'Costa Dorada Foods', '2026-11-04', 'pending'], [237, 'Outback Pantry', '2026-11-07', 'pending'], [238, 'Cobblestone Provisions', '2026-11-16', 'pending'], [239, 'Golden Gate Deli', '2026-11-19', 'pending']],
  tickets: [[1645, 'Mobile app', 'App crashes at launch after the update.', 20.7], [291, 'Mobile app', 'Offline changes do not sync back.', 21.1], [1566, 'Mobile app', 'Push notifications stopped.', 23.3], [2093, 'Mobile app', 'App crashes at launch after the update.', 23.8], [2931, 'Mobile app', 'Offline changes do not sync back.', 24.7], [2650, 'Mobile app', 'Push notifications stopped.', 24.9], [2833, 'Mobile app', 'App crashes at launch after the update.', 25.2], [1200, 'Mobile app', 'Camera permission prompt loops.', 25.4], [1847, 'Mobile app', 'Offline changes do not sync back.', 25.6], [2086, 'Mobile app', 'Push notifications stopped.', 25.7]],
  exports: [[1204, 'Data export', 'CSV export drops the last rows.', 18.9], [77, 'Data export', 'Excel export breaks special characters.', 19.6], [2310, 'Data export', 'The nightly export stopped on Tuesday.', 21.4], [518, 'Data export', 'CSV export drops the last rows.', 22.8], [1932, 'Data export', 'PDF report misses the summary chart.', 24.1]],
};
const TABLES = {
  categories: [['category_id', 'name'], [[1, 'Seafood'], [2, 'Beverages'], [3, 'Dairy'], [4, 'Grains'], [5, 'Condiments'], [6, 'Confections']]],
  customers: [['customer_id', 'company', 'country'], [[1, 'Alpenglow Imports', 'Germany'], [2, 'Sakura Trading Co', 'Japan'], [3, 'Midnight Sun Supply', 'Norway'], [4, 'Outback Pantry', 'Australia'], [5, 'Schwarzwald Handel', 'Germany'], [6, 'Bayview Seafood', 'Canada'], [7, 'Nordlys Handel', 'Norway'], [8, 'Thistledown Market', 'United Kingdom'], [9, 'Costa Dorada Foods', 'Spain'], [10, 'Sierra Nevada Foods', 'Spain']]],
  order_items: [['order_id', 'product_id', 'quantity', 'unit_price'], [[1, 2, 11, 19.9], [1, 9, 2, 6.8], [2, 2, 7, 19.9], [2, 12, 3, 5.6], [2, 11, 7, 10.5], [3, 12, 7, 5.6], [3, 14, 1, 9.95], [4, 6, 12, 7.75], [4, 2, 10, 19.9], [4, 7, 10, 16.4]]],
  orders: [['order_id', 'customer_id', 'order_date', 'status'], [[260, 1, '2026-12-05', 'pending'], [259, 2, '2026-12-28', 'pending'], [258, 2, '2026-12-20', 'pending'], [257, 14, '2026-12-06', 'pending'], [256, 7, '2026-12-18', 'pending'], [255, 2, '2026-12-20', 'pending'], [254, 7, '2026-12-16', 'pending'], [253, 6, '2026-12-13', 'pending'], [252, 2, '2026-12-04', 'pending'], [251, 11, '2026-12-07', 'pending']]],
  products: [['product_id', 'name', 'category_id', 'unit_price', 'in_stock'], [[1, 'Sea Scallops', 1, 28.5, 45], [2, 'Atlantic Salmon', 1, 19.9, 86], [3, 'Jumbo Shrimp', 1, 24, 82], [4, 'Arabica Beans', 2, 14.25, 75], [5, 'Ceylon Tea', 2, 9.5, 33], [6, 'Sparkling Cider', 2, 7.75, 42], [7, 'Aged Gouda', 3, 16.4, 34], [8, 'Goat Cheese', 3, 12.1, 59], [9, 'Sourdough Mix', 4, 6.8, 78], [10, 'Wild Rice', 4, 8.9, 80]]],
  order_totals: [['order_id', 'company', 'order_date', 'total'], [[1, 'Alpenglow Imports', '2026-01-02', 232.5], [2, 'Cobblestone Provisions', '2026-01-23', 229.6], [3, 'Nordlys Handel', '2026-01-26', 49.15], [4, 'Thistledown Market', '2026-01-04', 456], [5, 'Thistledown Market', '2026-01-15', 363], [6, 'Alpenglow Imports', '2026-01-27', 286], [7, 'Thistledown Market', '2026-01-11', 74.75], [8, 'Maple & Rye', '2026-01-01', 121.2]]],
};

const GROUPS = ['Stored Procedures', 'Functions', 'Indexes', 'Triggers'];
const ENGINES = {
  postgres: { label: 'PostgreSQL', auth: 'Password', db: 'postgres', host: '127.0.0.1 · postgres', prefix: 'public.', groups: [...GROUPS, 'Sequences', 'Types'] },
  mssql: { label: 'SQL Server', auth: 'SQL login', db: 'retail', host: 'localhost · retail', prefix: 'dbo.', groups: [...GROUPS, 'Sequences', 'Synonyms', 'Types'] },
  mysql: { label: 'MySQL', auth: 'Password', db: 'retail', host: 'localhost · retail', prefix: 'retail.', groups: GROUPS },
  sqlite: { label: 'SQLite', auth: 'File', host: 'C:/demo/retail.db', prefix: '', groups: ['Indexes', 'Triggers'] },
  snowflake: { label: 'Snowflake', auth: 'Key pair', db: 'RETAIL', host: 'demo-account · RETAIL', prefix: 'PUBLIC.', upper: true, groups: ['Stored Procedures', 'Functions', 'Sequences'] },
  lance: { label: 'LanceDB', auth: 'Local directory', host: 'C:/demo/support-tickets', vector: 'support_tickets' },
  faiss: { label: 'FAISS', auth: 'File', host: 'C:/demo/tickets.faiss', vector: 'tickets' },
};

const state = { engine: 'postgres', tabs: [], active: 0, sort: null, step: 0, run: 0, nextId: 0 };
const engine = () => ENGINES[state.engine];
const cased = text => (engine().upper ? text.toUpperCase() : text);
const from = name => cased(engine().prefix + name);

function highlight(sql) {
  const token = /('(?:''|[^'])*'|\b\d+\b|\b(?:SELECT|TOP|FROM|ON|GROUP|BY|ORDER|DESC|WHERE|LIMIT|AS|UPDATE|SET|DISTINCT)\b|\b(?:SUM|COUNT)\b)/g;
  return sql.split('\n').map((line, i) => `<span class="ln" data-n="${i + 1}">${line.split(token).map((part, j) => {
    if (j % 2 === 0) return esc(part);
    const cls = part[0] === "'" ? 's' : /^\d/.test(part) ? 'n' : /^(SUM|COUNT)$/.test(part) ? 'f' : 'k';
    return `<span class="${cls}">${esc(part)}</span>`;
  }).join('')}</span>`).join('');
}

// tabs

function startTab() {
  const e = engine();
  if (e.vector) return vectorTab('the app crashes when it starts', DATA.tickets);
  return {
    label: cased('top customers'), head: ['company', 'country', 'orders', 'revenue'].map(cased), rows: DATA.top,
    sql: [
      `SELECT ${cased('c.company, c.country')},`, `  COUNT(DISTINCT ${cased('o.order_id')}) AS ${cased('orders')},`, `  SUM(${cased('i.quantity * i.unit_price')}) AS ${cased('revenue')}`,
      `FROM ${from('customers')} ${cased('c')}`, `JOIN ${from('orders')} ${cased('o')} ON ${cased('o.customer_id = c.customer_id')}`, `JOIN ${from('order_items')} ${cased('i')} ON ${cased('i.order_id = o.order_id')}`,
      `GROUP BY ${cased('c.company, c.country')}`, `ORDER BY ${cased('revenue')} DESC;`,
    ].join('\n'),
  };
}

const vectorTab = (query, rows) => ({ label: engine().vector, query, head: ['id', 'category', 'text', '_distance'], rows });

function tableTab(name) {
  const [head, rows] = TABLES[name];
  const query = state.engine === 'mssql' ? `SELECT TOP 500 *\nFROM ${from(name)};` : `SELECT *\nFROM ${from(name)}\nLIMIT 500;`;
  return { label: from(name), table: name, sql: query, head: head.map(cased), rows };
}

function openTab(tab) {
  const open = state.tabs.findIndex(t => tab.table && t.table === tab.table);
  if (open >= 0) { selectTab(open); return; }
  tab.id = ++state.nextId;
  state.tabs.push(tab);
  selectTab(state.tabs.length - 1, tab.id);
}

function selectTab(index, fresh) {
  state.active = index;
  state.sort = null;
  renderTabs(fresh);
  renderPanel();
}

function closeTab(index) {
  state.tabs.splice(index, 1);
  selectTab(Math.max(0, Math.min(state.active - (index < state.active ? 1 : 0), state.tabs.length - 1)));
  $('#query-tabs [aria-selected="true"]').focus();
}

function renderTabs(fresh) {
  const closable = state.tabs.length > 1;
  $('#query-tabs').innerHTML = state.tabs.map((tab, i) => {
    const on = i === state.active;
    return `<div class="tab${on ? ' on' : ''}${tab.id === fresh && tab.capi ? ' new' : ''}" role="presentation"><button role="tab" type="button" aria-selected="${on}" aria-controls="tab-panel" tabindex="${on ? 0 : -1}" data-tab="${i}">${tab.capi ? icon('capi') : ''}${esc(tab.label)}</button>${closable ? `<button class="tab-close" type="button" data-close="${i}" aria-label="Close ${esc(tab.label)}" title="Close" tabindex="${on ? 0 : -1}">${icon('close')}</button>` : ''}</div>`;
  }).join('');
  const list = $('#query-tabs');
  list.scrollLeft = list.children[state.active].offsetLeft - 60;
}

const ms = tab => 9 + (tab.rows.length * 7 + tab.label.length) % 23;

function renderPanel() {
  const tab = state.tabs[state.active];
  const count = `${tab.rows.length} rows · ${ms(tab)} ms`;
  const exportButton = `<button type="button" data-action="export">Export CSV</button>`;
  $('#tab-panel').innerHTML = tab.query
    ? `<div class="object-head"><h4>${esc(tab.label)}</h4><small>table · 5 columns · 3,000 rows</small><div aria-hidden="true"><span>Details</span><span class="on">Data</span><span>SQL</span><span>Embeddings</span></div></div>
       <div class="search-bar"><b>Vector</b><q>${esc(tab.query)}</q></div>
       <div class="results-bar"><span>Nearest rows first</span><span class="count">${count}</span>${exportButton}</div><div class="rows" tabindex="0" role="region" aria-label="Sample search results"></div>`
    : `<div class="toolbar"><button class="run" type="button" data-action="run"><i aria-hidden="true"></i>Run</button><span class="plain" aria-hidden="true">Rows</span><span class="num" aria-hidden="true">500</span>${state.engine === 'snowflake' ? '' : '<span aria-hidden="true">Auto-commit</span>'}<span class="wide" aria-hidden="true">Open…</span><span class="wide" aria-hidden="true">Save</span><span class="wide" aria-hidden="true">Format</span><span class="plain right wide" aria-hidden="true">Output</span></div>
       <pre class="editor" tabindex="0" aria-label="Sample SQL">${highlight(tab.sql)}</pre>
       <div class="results-bar"><span class="on">Grid</span><span class="off" aria-hidden="true">Text</span><span class="count">${count}</span>${exportButton}</div><div class="rows" tabindex="0" role="region" aria-label="Sample results"></div>`;
  $('#status-run').textContent = `last run: ok in ${ms(tab)} ms`;
  renderRows();
  document.querySelectorAll('#tree [data-table]').forEach(b => b.classList.toggle('on', b.dataset.table === (tab.table ?? (tab.query && engine().vector))));
}

const isMoney = name => /revenue|price|total|_distance/i.test(name);
const format = (value, name) => (typeof value === 'number' && isMoney(name) ? value.toFixed(name === '_distance' ? 1 : 2) : value);

function renderRows() {
  const tab = state.tabs[state.active];
  const rows = [...tab.rows];
  const { sort } = state;
  if (sort) rows.sort((a, b) => sort.dir * (typeof a[sort.col] === 'number' ? a[sort.col] - b[sort.col] : String(a[sort.col]).localeCompare(String(b[sort.col]))));
  const top = Math.max(...tab.rows.map(r => r.at(-1)));
  $('#tab-panel .rows').innerHTML = `<table><thead><tr><th class="i"><span class="sr-only">Row</span></th>${tab.head.map((h, i) => `<th scope="col"${sort?.col === i ? ` aria-sort="${sort.dir > 0 ? 'ascending' : 'descending'}"` : ''}><button type="button" data-sort="${i}">${esc(h)}${sort?.col === i ? (sort.dir > 0 ? ' ▲' : ' ▼') : ''}</button></th>`).join('')}</tr></thead><tbody>${rows.map((row, n) => `<tr${tab.hit === row[0] ? ' class="hit"' : ''}><td class="i">${n + 1}</td>${row.map((v, i) => {
    if (tab.head[i] === '_distance') return `<td class="bar" style="--w:${v / top}">${format(v, tab.head[i])}</td>`;
    return `<td${typeof v === 'number' ? ' class="num"' : ''}>${esc(format(v, tab.head[i]))}</td>`;
  }).join('')}</tr>`).join('')}</tbody></table>`;
}

function renderTree() {
  const e = engine();
  const find = $('#object-filter').value.trim().toLowerCase();
  const names = list => list.filter(n => from(n).toLowerCase().includes(find));
  const group = (label, items, kind) => items.length ? `<div class="tree-group">${icon('down')}${label}<span>${items.length}</span></div>${items.map(n => `<button type="button" data-table="${n}">${icon(kind)}${esc(e.vector ? n : from(n))}</button>`).join('')}` : '';
  const html = e.vector
    ? group('Tables', e.vector.includes(find) ? [e.vector] : [], 'table')
    : group('Tables', names(Object.keys(TABLES).filter(n => n !== 'order_totals')), 'table') + group('Views', names(['order_totals']), 'view') + (find ? '' : e.groups.map(g => `<div class="tree-group">${icon('right')}${g}</div>`).join(''));
  $('#tree').innerHTML = html || '<p>No object has this text in its name.</p>';
}

// Capi

const capis = ['#hero-capi', '#rail-capi'].map(s => $(s).firstElementChild);
// Order of the stacked poses in the artwork: 4 brows, 2 eyes, 5 mouths.
const FACE = {
  idle: [0, 4, 6, 0], thinking: [3, 4, 9, 0], working: [0, 4, 6, .32], waiting: [1, 4, 6, 0], happy: [1, 5, 7, 0], listening: [1, 4, 7, 0],
};
function mood(name) {
  const [brows, eyes, mouth, lid] = FACE[name];
  for (const capi of capis) {
    capi.className = `capy capy-mood-${name} capy-variant-full`;
    capi.style.setProperty('--lid', lid);
    capi.querySelectorAll('.capy-pose').forEach((pose, i) => pose.classList.toggle('active', i === brows || i === eyes || i === mouth));
  }
}
function blink() {
  if (!reduced.matches) {
    capis.forEach(c => c.classList.add('capy-blink'));
    setTimeout(() => capis.forEach(c => c.classList.remove('capy-blink')), 130);
  }
  setTimeout(blink, 2500 + Math.random() * 3500);
}
addEventListener('pointermove', event => {
  if (reduced.matches) return;
  for (const capi of capis) {
    const box = capi.getBoundingClientRect();
    const dx = event.clientX - (box.left + box.width / 2), dy = event.clientY - (box.top + box.height * .35);
    const far = Math.hypot(dx, dy) || 1, pull = Math.min(1, far / 160);
    capi.style.setProperty('--gx', (dx / far * pull).toFixed(2));
    capi.style.setProperty('--gy', (dy / far * pull).toFixed(2));
  }
}, { passive: true });

const add = html => { const chat = $('#chat'); chat.insertAdjacentHTML('beforeend', html); chat.scrollTop = chat.scrollHeight; };
const step = (name, detail) => add(`<div class="step">${icon('wrench')}<b>${name}</b><span>${esc(detail)}</span>${icon('right')}</div>`);
const wait = time => new Promise(done => setTimeout(done, reduced.matches ? 0 : time));

const mutation = () => `UPDATE ${from('orders')}\nSET ${cased('status')} = 'shipped'\nWHERE ${cased('order_id')} = 236;`;

const SCRIPT = {
  sql: [
    { ask: 'Which categories bring in the most revenue?', async *play() {
      yield () => step('list tabs', '');
      yield () => step('describe table', from('order_items'));
      yield () => {
        openTab({ label: 'Revenue by category', capi: true, head: ['category', 'orders', 'units', 'revenue'].map(cased), rows: DATA.category, sql: [
          `SELECT ${cased('g.name')} AS ${cased('category')},`, `  COUNT(DISTINCT ${cased('i.order_id')}) AS ${cased('orders')},`, `  SUM(${cased('i.quantity')}) AS ${cased('units')},`, `  SUM(${cased('i.quantity * i.unit_price')}) AS ${cased('revenue')}`,
          `FROM ${from('order_items')} ${cased('i')}`, `JOIN ${from('products')} ${cased('p')} ON ${cased('p.product_id = i.product_id')}`, `JOIN ${from('categories')} ${cased('g')} ON ${cased('g.category_id = p.category_id')}`,
          `GROUP BY ${cased('g.name')}`, `ORDER BY ${cased('revenue')} DESC;`].join('\n') });
        add(`<button class="opened" type="button" data-goto="${state.nextId}">Opened <b>Revenue by category</b></button>`);
      };
      yield () => { add('<p>I opened <b>Revenue by category</b> in a new tab. <b>Seafood</b> leads with more than twice the revenue of <b>Beverages</b>.</p>'); mood('happy'); say('Capi opened a new tab with revenue by category.'); };
    } },
    { ask: 'Mark order 236 as shipped.', async *play() {
      yield () => step('describe table', from('orders'));
      yield () => {
        add(`<div class="card" id="approval"><small>Mutation approval <code>UPDATE</code></small><strong>Demo Retail${engine().db ? ` · ${engine().db}` : ''}</strong><pre tabindex="0" aria-label="SQL to approve">${esc(mutation())}</pre><div class="result"><button class="yes" type="button" data-answer="yes">Approve &amp; run</button><button class="no" type="button" data-answer="no">Reject</button></div></div>`);
        mood('waiting');
        say('Capi proposes a change and waits for your approval.');
      };
    } },
  ],
  vector: [
    { ask: 'What do people say about exports?', async *play() {
      yield () => step('vector search', 'problems with exports');
      yield () => {
        openTab({ ...vectorTab('problems with exports', DATA.exports), capi: true });
        add(`<button class="opened" type="button" data-goto="${state.nextId}">Opened <b>${engine().vector}</b></button>`);
      };
      yield () => { add('<p>Most tickets say that the <b>CSV export</b> drops the last rows. One says that the nightly export stopped on a Tuesday.</p>'); mood('happy'); say('Capi opened a new tab with the nearest rows.'); };
    } },
  ],
};
const script = () => (engine().vector ? SCRIPT.vector : SCRIPT.sql);

function composer(busy) {
  const next = script()[state.step];
  const waiting = $('#approval [data-answer]');
  $('#next-prompt').textContent = busy ? 'Capi works on it…' : waiting ? 'Approve or reject the change above.' : next ? next.ask : 'Start again';
  $('#send').disabled = Boolean(busy || waiting);
}

async function send() {
  const scene = script()[state.step];
  if (!scene) { reset(); return; }
  const run = ++state.run;
  $('#chat .hint')?.remove();
  add(`<div class="me">${esc(scene.ask)}</div>`);
  state.step++;
  mood('thinking');
  composer(true);
  await wait(700);
  for await (const act of scene.play()) {
    if (run !== state.run) return;
    act();
    await wait(650);
  }
  if (run === state.run) composer();
}

function answer(yes) {
  const card = $('#approval');
  card.querySelector('.result').textContent = yes ? 'Approved. 1 row changed.' : 'Rejected. Nothing ran.';
  card.removeAttribute('id');
  if (yes) {
    const rows = DATA.pending.map(r => (r[0] === 236 ? [...r.slice(0, 3), 'shipped'] : r));
    openTab({ label: 'Order 236', capi: true, hit: 236, head: ['order_id', 'company', 'order_date', 'status'].map(cased), rows, sql: [
      `SELECT ${cased('o.order_id, c.company, o.order_date, o.status')}`, `FROM ${from('orders')} ${cased('o')}`, `JOIN ${from('customers')} ${cased('c')} ON ${cased('c.customer_id = o.customer_id')}`, `WHERE ${cased('o.order_id')} >= 236`, `ORDER BY ${cased('o.order_id')};`].join('\n') });
    add('<p>Done. Order 236 is now <b>shipped</b>.</p>');
  } else add('<p>Order 236 stays as it is.</p>');
  mood(yes ? 'happy' : 'listening');
  say(yes ? 'Approved. The sample row changed.' : 'Rejected. Nothing changed.');
  composer();
  $('#send').focus({ preventScroll: true });
}

function reset() {
  state.run++;
  state.step = 0;
  state.tabs = [];
  $('#chat').innerHTML = '<p class="hint">Ask about your data, get SQL you can insert or run, or ask for a change.</p>';
  openTab(startTab());
  mood('idle');
  composer();
}

function selectEngine(name) {
  state.engine = name;
  const e = engine();
  document.querySelectorAll('[data-engine]').forEach(b => {
    const on = b.dataset.engine === name;
    b.setAttribute('aria-selected', on);
    b.tabIndex = on ? 0 : -1;
  });
  $('#workspace').setAttribute('aria-labelledby', `engine-${name}`);
  const title = e.vector ? 'Support tickets' : 'Demo Retail';
  $('#connection-name').textContent = $('#status-name').textContent = title;
  $('#connection-auth').textContent = e.auth;
  $('#db-select').hidden = !e.db;
  $('#db-select span').textContent = e.db ?? '';
  $('#status-engine').textContent = e.label;
  $('#status-host').textContent = e.host;
  $('#object-filter').value = '';
  renderTree();
  reset();
}

// events

function arrowKeys(list, selector, pick) {
  list.addEventListener('keydown', event => {
    const go = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity }[event.key];
    if (!go) return;
    event.preventDefault();
    const all = [...list.querySelectorAll(selector)];
    const now = all.findIndex(b => b.getAttribute('aria-selected') === 'true');
    const next = Number.isFinite(go) ? (now + go + all.length) % all.length : go < 0 ? 0 : all.length - 1;
    pick(all[next]);
    list.querySelectorAll(selector)[next].focus();
  });
}

$('.engine-tabs').addEventListener('click', event => {
  const button = event.target.closest('[data-engine]');
  if (!button) return;
  selectEngine(button.dataset.engine);
  say(`${engine().label} sample opened.`);
});
arrowKeys($('.engine-tabs'), '[data-engine]', b => selectEngine(b.dataset.engine));
arrowKeys($('#query-tabs'), '[data-tab]', b => selectTab(Number(b.dataset.tab)));

$('#workspace').addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  const { tab, close, sort, table, action, answer: reply, goto } = button.dataset;
  if (close) closeTab(Number(close));
  else if (tab) { selectTab(Number(tab)); $('#query-tabs [aria-selected="true"]').focus(); }
  else if (sort) {
    const col = Number(sort);
    state.sort = { col, dir: state.sort?.col === col ? -state.sort.dir : 1 };
    renderRows();
    $(`[data-sort="${col}"]`).focus();
    say(`Sorted by ${state.tabs[state.active].head[col]}.`);
  } else if (table) { if (!engine().vector) openTab(tableTab(table)); }
  else if (reply) answer(reply === 'yes');
  else if (goto) { const i = state.tabs.findIndex(t => t.id === Number(goto)); if (i >= 0) selectTab(i); }
  else if (action === 'run') { renderRows(); say('The sample query ran again.'); }
  else if (action === 'export') exportCsv();
});
$('#composer').addEventListener('submit', event => { event.preventDefault(); send(); });
$('#object-filter').addEventListener('input', renderTree);

function exportCsv() {
  const { head, rows, label } = state.tabs[state.active];
  const csv = [head, ...rows].map(r => r.map(v => `"${String(v).replaceAll('"', '""')}"`).join(',')).join('\r\n');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  link.download = `${label.toLowerCase().replace(/\W+/g, '-')}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  say('The sample rows went to a CSV file.');
}

// themes

function setTheme(id) {
  document.documentElement.dataset.theme = id;
  document.querySelectorAll('[data-set]').forEach(b => b.setAttribute('aria-pressed', b.dataset.set === id));
  $('meta[name="theme-color"]').content = getComputedStyle(document.documentElement).getPropertyValue('--bg0').trim();
  try { localStorage.setItem('based-theme', id); } catch { /* storage can be off */ }
}
document.addEventListener('click', event => {
  const button = event.target.closest('[data-set]');
  if (!button) return;
  const box = button.getBoundingClientRect();
  const root = document.documentElement.style;
  root.setProperty('--x', `${box.left + box.width / 2}px`);
  root.setProperty('--y', `${box.top + box.height / 2}px`);
  if (document.startViewTransition && !reduced.matches) document.startViewTransition(() => setTheme(button.dataset.set));
  else setTheme(button.dataset.set);
});
try {
  const saved = localStorage.getItem('based-theme');
  if (saved && $(`[data-set="${CSS.escape(saved)}"]`)) setTheme(saved);
} catch { /* storage can be off */ }

// go to object

const goTo = $('#go-to-input');
let goHits = [], goAt = 0;
function drawGoTo() {
  const find = goTo.value.trim().toLowerCase();
  const initials = name => name.split('_').map(w => w[0]).join('');
  goHits = Object.keys(TABLES).filter(n => `public.${n}`.includes(find) || initials(n).startsWith(find));
  goAt = Math.max(0, Math.min(goAt, goHits.length - 1));
  $('#go-to-list').innerHTML = goHits.map((n, i) => `<li id="go-to-${i}" role="option" aria-selected="${i === goAt}" data-go="${n}">${icon(n === 'order_totals' ? 'view' : 'table')}<code>${n}</code><small>public · ${n === 'order_totals' ? 'view' : 'table'}</small></li>`).join('') || '<li class="none">No object has this name.</li>';
  if (goHits.length) goTo.setAttribute('aria-activedescendant', `go-to-${goAt}`); else goTo.removeAttribute('aria-activedescendant');
}
function goToObject(name) {
  if (!name) return;
  if (state.engine !== 'postgres') selectEngine('postgres');
  openTab(tableTab(name));
  $('#workspace').scrollIntoView({ block: 'center' });
}
goTo.addEventListener('input', () => { goAt = 0; drawGoTo(); });
goTo.addEventListener('keydown', event => {
  const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
  if (step) { event.preventDefault(); goAt += step; drawGoTo(); }
  else if (event.key === 'Enter') goToObject(goHits[goAt]);
});
$('#go-to-list').addEventListener('click', event => goToObject(event.target.closest('[data-go]')?.dataset.go));
drawGoTo();

// scenes

const scenes = $('#scenes');
const sceneToggle = scenes.querySelector('.scene-toggle');
let scene = 0, scenePaused = reduced.matches, sceneTimer, sceneSeen = false;
function showScene(next) {
  scene = next;
  for (const [selector, root] of [['.scene', scenes], ['.line', $('.proof')]]) root.querySelectorAll(selector).forEach((e, i) => e.classList.toggle('on', i === scene));
  scenes.querySelectorAll('[aria-pressed]').forEach((b, i) => b.setAttribute('aria-pressed', i === scene));
  playScenes();
}
function playScenes() {
  clearTimeout(sceneTimer);
  if (!scenePaused && sceneSeen) sceneTimer = setTimeout(() => showScene((scene + 1) % 3), 5200);
  sceneToggle.innerHTML = icon(scenePaused ? 'play' : 'pause');
  sceneToggle.title = scenePaused ? 'Play' : 'Pause';
  sceneToggle.setAttribute('aria-label', `${sceneToggle.title} the examples`);
}
scenes.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button === sceneToggle) { scenePaused = !scenePaused; playScenes(); return; }
  scenePaused = true;
  showScene([...scenes.querySelectorAll('[aria-pressed]')].indexOf(button));
});
new IntersectionObserver(([entry]) => { sceneSeen = entry.isIntersecting; playScenes(); }, { threshold: .4 }).observe(scenes);

// atlas

const video = $('#atlas-video');
const toggle = $('#atlas-toggle');
let stopped = reduced.matches;
function videoButton() {
  const playing = !video.paused;
  toggle.innerHTML = icon(playing ? 'pause' : 'play');
  toggle.title = playing ? 'Pause' : 'Play';
  toggle.setAttribute('aria-label', `${toggle.title} the Atlas animation`);
}
video.addEventListener('play', videoButton);
video.addEventListener('pause', videoButton);
toggle.addEventListener('click', () => { stopped = !video.paused; if (stopped) video.pause(); else video.play(); });
new IntersectionObserver(([entry]) => { if (!entry.isIntersecting) video.pause(); else if (!stopped) video.play().catch(() => {}); }, { threshold: .3 }).observe(video);

// The button for the visitor's system gets the accent color.
const system = /mac/i.test(navigator.platform) ? 1 : /linux/i.test(navigator.platform) && !/android/i.test(navigator.userAgent) ? 2 : 0;
document.querySelectorAll('.hero-actions .button').forEach((b, i) => b.classList.toggle('button-primary', i === system));

// start

selectEngine('postgres');
blink();
const first = new IntersectionObserver(([entry]) => {
  if (!entry.isIntersecting) return;
  first.disconnect();
  setTimeout(() => { if (state.step === 0 && state.engine === 'postgres' && state.tabs.length === 1) send(); }, reduced.matches ? 0 : 900);
}, { threshold: .35 });
first.observe($('#workspace'));

// The links stay usable when the public API of GitHub does not answer.
fetch('https://api.github.com/repos/Cyronius/based/releases/latest', { headers: { Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(6000) })
  .then(response => (response.ok ? response.json() : null))
  .then(release => {
    for (const [selector, pattern] of [['.download-windows', /-Setup\.exe$/i], ['.download-linux', /-fedora-x86_64\.rpm$/i], ['.download-arch', /-x86_64\.pkg\.tar\.zst$/i], ['.download-macos', /macos-arm64\.dmg$/i]]) {
      const url = release?.assets?.find(asset => pattern.test(asset.name))?.browser_download_url;
      if (url?.startsWith('https://github.com/Cyronius/based/releases/download/')) document.querySelectorAll(selector).forEach(link => { link.href = url; });
    }
  }).catch(() => {});
