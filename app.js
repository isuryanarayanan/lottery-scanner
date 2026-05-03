// Kerala Lottery Set Explorer — DuckDB-WASM in the browser.
// No server. Loads data.parquet, queries it with SQL, renders results.

import * as duckdb from 'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.29.0/+esm';

const $ = (id) => document.getElementById(id);
const status = $('status');
const setStatus = (msg, isErr = false) => {
  status.textContent = msg;
  status.classList.toggle('error', isErr);
};

let conn = null;
let META = null;

// Convert anything list-shaped (Arrow Vector, typed array, plain array) to a
// real JS array. DuckDB-WASM returns LIST columns as Arrow Vectors, which
// don't have .join / .map.
function toArr(v) {
  if (v == null) return [];
  if (Array.isArray(v)) return v;
  if (typeof v.toArray === 'function') return Array.from(v.toArray());
  if (typeof v[Symbol.iterator] === 'function') return Array.from(v);
  return [v];
}

// DuckDB DATE columns surface as ms-since-epoch numbers (or Date objects)
// via Arrow's toJSON(). Normalise to ISO YYYY-MM-DD.
function fmtDate(v) {
  if (v == null) return '';
  let d;
  if (v instanceof Date) d = v;
  else if (typeof v === 'number') d = new Date(v);
  else if (typeof v === 'string') return v.slice(0, 10);
  else d = new Date(v);
  if (isNaN(d.getTime())) return String(v);
  return d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Boot: instantiate DuckDB-WASM, fetch parquet, register as a view.
// ---------------------------------------------------------------------------
async function boot() {
  setStatus('Initialising DuckDB-WASM…');
  const bundles = duckdb.getJsDelivrBundles();
  const bundle = await duckdb.selectBundle(bundles);
  const workerUrl = URL.createObjectURL(
    new Blob([`importScripts("${bundle.mainWorker}");`], { type: 'text/javascript' }),
  );
  const worker = new Worker(workerUrl);
  const db = new duckdb.AsyncDuckDB(new duckdb.ConsoleLogger('WARNING'), worker);
  await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
  URL.revokeObjectURL(workerUrl);

  setStatus('Loading data.parquet…');
  const [parquetRes, metaRes] = await Promise.all([
    fetch('./data.parquet'),
    fetch('./meta.json'),
  ]);
  if (!parquetRes.ok) throw new Error(`Failed to fetch data.parquet: ${parquetRes.status}`);
  const buf = new Uint8Array(await parquetRes.arrayBuffer());
  await db.registerFileBuffer('data.parquet', buf);
  META = await metaRes.json();

  conn = await db.connect();
  await conn.query(`CREATE VIEW lottery AS SELECT * FROM 'data.parquet'`);

  // Populate UI
  $('meta-rows').textContent = META.rows.toLocaleString();
  $('meta-draws').textContent = META.draws.toLocaleString();
  $('meta-dates').textContent = `${META.date_min} → ${META.date_max}`;

  // Constrain the date pickers to the available range.
  for (const id of ['date-from', 'date-to']) {
    const el = $(id);
    el.min = META.date_min;
    el.max = META.date_max;
  }

  const sel = $('lottery-select');
  for (const code of META.lotteries) {
    const opt = document.createElement('option');
    opt.value = code;
    opt.textContent = code;
    sel.appendChild(opt);
  }

  const btn = $('run-btn');
  btn.disabled = false;
  btn.textContent = 'Refresh';
  setStatus(`Ready. ${META.rows.toLocaleString()} rows loaded in browser memory.`);
}

// ---------------------------------------------------------------------------
// Query helpers.
// ---------------------------------------------------------------------------
function readCurrentFilters() {
  const setVal = parseInt($('set-input').value, 10);
  // Snap to the 100-block. Accept 14 -> 0, 314 -> 300, 3145 -> 3100, 9999 -> 9900.
  const setBucket = isFinite(setVal) ? Math.floor(setVal / 100) * 100 : 0;
  $('ledger-set').textContent = String(setBucket).padStart(4, '0');

  const lottery = $('lottery-select').value || null;
  const window = $('window-select').value;
  const dateFrom = $('date-from').value;
  const dateTo = $('date-to').value;

  // Custom range takes precedence whenever EITHER date is set, OR the user
  // explicitly picked "Custom" from the dropdown. Otherwise fall back to the
  // rolling window anchored at the dataset's max date.
  let dateClause = '';
  if (dateFrom || dateTo || window === 'custom') {
    const lo = dateFrom || META.date_min;
    const hi = dateTo || META.date_max;
    dateClause = `AND draw_date BETWEEN DATE '${lo}' AND DATE '${hi}'`;
  } else if (window !== 'all') {
    const days = parseInt(window, 10);
    dateClause = `AND draw_date >= DATE '${META.date_max}' - INTERVAL ${days} DAY`;
  }
  const lotteryClause = lottery ? `AND lottery_code = '${lottery}'` : '';
  return { setBucket, lottery, window, dateFrom, dateTo, dateClause, lotteryClause };
}

async function run() {
  if (!conn) return;
  const f = readCurrentFilters();
  const t0 = performance.now();
  console.group(`[run] set=${f.setBucket} lottery=${f.lottery ?? '*'} window=${f.window}`);
  setStatus('Querying…');
  const panels = [
    ['ledger', renderLedger],
    ['heatmap', renderHeatmap],
    ['hotcold', renderHotCold],
    ['jackpot', renderJackpot],
  ];
  const errors = [];
  await Promise.all(
    panels.map(async ([name, fn]) => {
      const t = performance.now();
      try {
        await fn(f);
        console.log(`  ✓ ${name} in ${(performance.now() - t).toFixed(0)} ms`);
      } catch (e) {
        console.error(`  ✗ ${name}:`, e);
        errors.push(`${name}: ${e.message}`);
      }
    }),
  );
  const ms = (performance.now() - t0).toFixed(0);
  console.groupEnd();
  if (errors.length) {
    setStatus(`Done in ${ms} ms with ${errors.length} error(s): ${errors.join(' | ')}`, true);
  } else {
    setStatus(`Done in ${ms} ms.`);
  }
}

// ---------------------------------------------------------------------------
// Panel 1: Ledger view (rows = date, cols = prize amount, cells = last2 list).
// ---------------------------------------------------------------------------
async function renderLedger({ setBucket, dateClause, lotteryClause }) {
  const sql = `
    WITH draws AS (
      SELECT DISTINCT draw_date, lottery_code, draw_no
      FROM lottery
      WHERE 1=1
        ${dateClause}
        ${lotteryClause}
    ),
    hits AS (
      SELECT
        draw_date, lottery_code, draw_no,
        prize_rank, prize_amount_inr,
        list_sort(list_distinct(list(LPAD(CAST(last2 AS VARCHAR), 2, '0')))) AS last2_list
      FROM lottery
      WHERE set_100 = ${setBucket}
        AND prize_rank NOT IN ('1','2','3','consolation')
        ${dateClause}
        ${lotteryClause}
      GROUP BY draw_date, lottery_code, draw_no, prize_rank, prize_amount_inr
    )
    SELECT
      d.draw_date, d.lottery_code, d.draw_no,
      h.prize_rank, h.prize_amount_inr, h.last2_list
    FROM draws d
    LEFT JOIN hits h USING (draw_date, lottery_code, draw_no)
    ORDER BY d.draw_date ASC, h.prize_amount_inr DESC NULLS LAST;
  `;
  const rows = (await conn.query(sql)).toArray().map((r) => r.toJSON());
  console.log(`    ledger rows: ${rows.length}`);
  const wrap = $('ledger-wrap');
  if (!rows.length) {
    wrap.innerHTML = `<p class="empty">No winning tickets in set ${setBucket}–${setBucket + 99} for this filter.</p>`;
    return;
  }

  // Pivot in JS — small enough.
  const dates = [];
  const dateKey = new Map();
  // amounts -> { amount, ranks: Set }
  const amountInfo = new Map();
  const setPrefix = String(setBucket).padStart(4, '0').slice(0, 2); // "31" for 3100
  for (const r of rows) {
    const d = fmtDate(r.draw_date);
    if (!dateKey.has(d)) {
      dateKey.set(d, { draw_date: d, lottery_code: r.lottery_code, draw_no: r.draw_no, cells: {}, anyHit: false });
      dates.push(d);
    }
    if (r.prize_amount_inr == null) continue; // LEFT JOIN miss — the date row exists, no cells
    const a = r.prize_amount_inr;
    if (!amountInfo.has(a)) amountInfo.set(a, { amount: a, ranks: new Set() });
    amountInfo.get(a).ranks.add(r.prize_rank);
    dateKey.get(d).cells[a] = toArr(r.last2_list);
    dateKey.get(d).anyHit = true;
  }
  const amtCols = [...amountInfo.values()].sort((a, b) => b.amount - a.amount);
  const fmtAmt = (n) =>
    n >= 1e7 ? `₹${(n / 1e7).toFixed(n % 1e7 ? 1 : 0)} Cr`
    : n >= 1e5 ? `₹${(n / 1e5).toFixed(n % 1e5 ? 1 : 0)} L`
    : n >= 1e3 ? `₹${(n / 1e3).toFixed(0)}K`
    : `₹${n}`;
  const rankLabel = (s) => {
    const r = [...s].sort()[0];
    const map = { '4': '4th', '5': '5th', '6': '6th', '7': '7th', '8': '8th', '9': '9th', '10': '10th' };
    return map[r] || r;
  };

  const colorFor = (idx) => `tier-${(idx % 7) + 1}`;

  let html = '<table class="ledger"><thead><tr><th>Date</th><th>Draw</th>';
  amtCols.forEach((c, i) => {
    html += `<th class="num ${colorFor(i)}"><span class="prize-amt">${fmtAmt(c.amount)}</span><br><span class="prize-rank">${rankLabel(c.ranks)} prize</span></th>`;
  });
  html += '</tr></thead><tbody>';
  for (const d of dates) {
    const row = dateKey.get(d);
    const trClass = row.anyHit ? '' : ' class="no-hit"';
    html += `<tr${trClass}><td class="date">${d}</td><td class="draw">${row.lottery_code}-${row.draw_no}</td>`;
    amtCols.forEach((c, i) => {
      const cell = row.cells[c.amount];
      if (cell && cell.length) {
        const chips = cell.map((l2) => `<span class="chip"><span class="chip-prefix">${setPrefix}</span><span class="chip-suffix">${l2}</span></span>`).join(' ');
        html += `<td class="chips ${colorFor(i)}">${chips}</td>`;
      } else {
        html += `<td class="empty-cell ${colorFor(i)}">·</td>`;
      }
    });
    html += '</tr>';
  }
  html += '</tbody></table>';
  wrap.innerHTML = html;
}

// ---------------------------------------------------------------------------
// Panel 2: 10×10 heatmap of last-2 frequencies (across full set 00..99,
// not just the chosen set bucket — the user wants to spot global "hot" pairs).
// ---------------------------------------------------------------------------
async function renderHeatmap({ dateClause, lotteryClause }) {
  const sql = `
    SELECT last2, COUNT(*)::INT AS freq
    FROM lottery
    WHERE prize_rank NOT IN ('1','2','3','consolation')
      ${dateClause}
      ${lotteryClause}
    GROUP BY last2
    ORDER BY last2;
  `;
  const rows = (await conn.query(sql)).toArray().map((r) => r.toJSON());
  console.log(`    heatmap freq rows: ${rows.length}`);
  // Build 10x10 grid: z[tens][units]
  const z = Array.from({ length: 10 }, () => new Array(10).fill(0));
  for (const r of rows) {
    const v = r.last2;
    if (v == null) continue;
    z[Math.floor(v / 10)][v % 10] += r.freq;
  }
  const text = z.map((row, i) =>
    row.map((n, j) => `${String(i * 10 + j).padStart(2, '0')}<br>${n}`),
  );
  const data = [{
    type: 'heatmap',
    z,
    text,
    hovertemplate: 'last2 <b>%{text}</b><extra></extra>',
    colorscale: 'YlOrRd',
    showscale: true,
    x: [...Array(10).keys()],
    y: [...Array(10).keys()],
  }];
  const layout = {
    margin: { l: 40, r: 20, t: 10, b: 40 },
    xaxis: { title: 'units digit', dtick: 1, side: 'bottom' },
    yaxis: { title: 'tens digit', dtick: 1, autorange: 'reversed' },
    height: 460,
  };
  Plotly.newPlot('heatmap', data, layout, { displayModeBar: false, responsive: true });
}

// ---------------------------------------------------------------------------
// Panel 3a: Hot & cold endings.
// ---------------------------------------------------------------------------
async function renderHotCold({ dateClause, lotteryClause }) {
  const sql = `
    WITH freq AS (
      SELECT last2, COUNT(*)::INT AS n
      FROM lottery
      WHERE prize_rank NOT IN ('1','2','3','consolation')
        AND last2 IS NOT NULL
        ${dateClause}
        ${lotteryClause}
      GROUP BY last2
    )
    SELECT
      (SELECT list(LPAD(CAST(last2 AS VARCHAR), 2, '0') || ' (' || n || ')')
         FROM (SELECT last2, n FROM freq ORDER BY n DESC, last2 LIMIT 10)) AS hot,
      (SELECT list(LPAD(CAST(last2 AS VARCHAR), 2, '0') || ' (' || n || ')')
         FROM (SELECT last2, n FROM freq ORDER BY n ASC, last2 LIMIT 10)) AS cold;
  `;
  const r = (await conn.query(sql)).toArray()[0].toJSON();
  const hot = toArr(r.hot);
  const cold = toArr(r.cold);
  console.log(`    hot=${hot.length} cold=${cold.length}`);
  const wrap = $('hotcold');
  wrap.innerHTML = `
    <table>
      <thead><tr><th>Hottest 10</th><th>Coldest 10</th></tr></thead>
      <tbody>
        <tr>
          <td class="list">${hot.join('<br>')}</td>
          <td class="list">${cold.join('<br>')}</td>
        </tr>
      </tbody>
    </table>
  `;
}

// ---------------------------------------------------------------------------
// Panel 3b: Jackpot tickets (1st/2nd/3rd) in the selected set.
// ---------------------------------------------------------------------------
async function renderJackpot({ setBucket, dateClause, lotteryClause }) {
  const sql = `
    SELECT draw_date, lottery_code, draw_no, prize_rank,
           prize_amount_inr, ticket_number, last4
    FROM lottery
    WHERE set_100 = ${setBucket}
      AND prize_rank IN ('1','2','3','consolation')
      ${dateClause}
      ${lotteryClause}
    ORDER BY draw_date DESC, prize_amount_inr DESC;
  `;
  const rows = (await conn.query(sql)).toArray().map((r) => r.toJSON());
  console.log(`    jackpot rows: ${rows.length}`);
  const wrap = $('jackpot');
  if (!rows.length) {
    wrap.innerHTML = `<p class="empty">No top-tier (1st/2nd/3rd/consolation) winners in this set.</p>`;
    return;
  }
  let html = '<table><thead><tr><th>Date</th><th>Draw</th><th>Rank</th><th class="num">Prize</th><th class="num">Ticket</th></tr></thead><tbody>';
  for (const r of rows) {
    const prize = r.prize_amount_inr >= 1e7
      ? `₹${(r.prize_amount_inr / 1e7).toFixed(2)} Cr`
      : r.prize_amount_inr >= 1e5
      ? `₹${(r.prize_amount_inr / 1e5).toFixed(2)} L`
      : `₹${r.prize_amount_inr.toLocaleString()}`;
    html += `<tr>
      <td>${fmtDate(r.draw_date)}</td>
      <td>${r.lottery_code}-${r.draw_no}</td>
      <td>${r.prize_rank}</td>
      <td class="num">${prize}</td>
      <td class="num">${r.ticket_number ?? r.last4}</td>
    </tr>`;
  }
  html += '</tbody></table>';
  wrap.innerHTML = html;
}

// ---------------------------------------------------------------------------
// Wire up.
// ---------------------------------------------------------------------------
$('run-btn').addEventListener('click', run);
['set-input', 'lottery-select', 'window-select', 'date-from', 'date-to'].forEach((id) =>
  $(id).addEventListener('change', run),
);

boot()
  .then(() => run())
  .catch((e) => {
    console.error(e);
    setStatus(`Boot error: ${e.message}`, true);
  });
