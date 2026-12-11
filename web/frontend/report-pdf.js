// Builds a PDF run report with no dependencies. Text uses the built-in Helvetica
// fonts and the latency chart is drawn as vector graphics.

const PAGE = { width: 595, height: 842, margin: 40 };
const CONTENT_WIDTH = PAGE.width - PAGE.margin * 2;
const FOOTER_TOP = PAGE.height - 42;
const NAVY = '#0B3A66';
const ACCENT = '#6A50DF';
const INK = '#1f2340';
const MUTED = '#626780';
const RULE = '#dcdff0';
const STRIPE = '#f6f6fc';
const TONES = { passed: '#1a8a4a', failed: '#c62f3e', idle: '#7a7f99' };

// Helvetica advance widths for ASCII 32-126 (units per 1000 em).
const WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];

const REPLACEMENTS = {
  '→': '->', '←': '<-', '·': '|', '—': '-', '–': '-', '≤': '<=', '≥': '>=', '×': 'x',
  '‘': "'", '’': "'", '“': '"', '”': '"', '…': '...', '\u00a0': ' ',
};

const numberFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

export function collectChecks(node, list = []) {
  if (!node || typeof node !== 'object') return list;
  const checks = node.checks;
  if (Array.isArray(checks)) list.push(...checks);
  else if (checks && typeof checks === 'object') list.push(...Object.values(checks));
  const groups = node.groups;
  if (Array.isArray(groups)) for (const group of groups) collectChecks(group, list);
  else if (groups && typeof groups === 'object') for (const group of Object.values(groups)) collectChecks(group, list);
  return list;
}

export function checkOutcome(check) {
  const passes = Number(check.passes ?? check.passes_count ?? 0);
  const fails = Number(check.fails ?? check.fails_count ?? 0);
  if (fails > 0) return { label: 'Fail', tone: 'failed', passes, fails };
  if (passes > 0) return { label: 'Pass', tone: 'passed', passes, fails };
  return { label: 'Skipped', tone: 'idle', passes, fails };
}

export function checkReason(name, outcome) {
  if (outcome.tone === 'passed') return '';
  if (outcome.tone === 'idle') {
    return 'This check never ran. An earlier step likely failed and stopped the workflow.';
  }
  if (/runtime error$/i.test(name)) {
    return 'The step threw a runtime error (template, network, adapter, or browser action).';
  }
  if (/assertion\s+\d+$/i.test(name)) return 'An expect assertion did not match the response.';
  if (/sampled\s+/i.test(name)) return 'A sampled metric path was missing or not numeric.';
  if (/succeeded$/i.test(name)) {
    return 'The step returned ok: false (unexpected status, timeout, or protocol failure).';
  }
  return 'Check failed during the run.';
}

function clean(text) {
  return String(text ?? '').replace(/[^\x20-\x7e\n]/g, (char) => REPLACEMENTS[char] ?? '?');
}

function escapePdf(text) {
  return text.replace(/[\\()]/g, '\\$&');
}

function textWidth(text, size, bold = false) {
  let total = 0;
  for (const char of text) {
    const code = char.charCodeAt(0);
    total += WIDTHS[code - 32] ?? 556;
  }
  return total * size / 1000 * (bold ? 1.07 : 1);
}

function wrap(text, width, size, bold = false) {
  const lines = [];
  for (const paragraph of clean(text).split('\n')) {
    let line = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      let piece = word;
      // Break words that cannot fit on a line, such as long URLs.
      while (textWidth(piece, size, bold) > width) {
        let cut = piece.length - 1;
        while (cut > 1 && textWidth(piece.slice(0, cut), size, bold) > width) cut--;
        if (line) { lines.push(line); line = ''; }
        lines.push(piece.slice(0, cut));
        piece = piece.slice(cut);
      }
      const candidate = line ? line + ' ' + piece : piece;
      if (line && textWidth(candidate, size, bold) > width) {
        lines.push(line);
        line = piece;
      } else {
        line = candidate;
      }
    }
    lines.push(line);
  }
  return lines;
}

function rgb(hex) {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255].map((n) => (n / 255).toFixed(3)).join(' ');
}

const num = (n) => (Math.round(n * 100) / 100).toString();

class Page {
  constructor() { this.ops = []; }
  fill(hex) { this.ops.push(rgb(hex) + ' rg'); }
  stroke(hex, width = 1) { this.ops.push(rgb(hex) + ' RG ' + num(width) + ' w'); }
  rect(x, y, w, h, hex) {
    this.fill(hex);
    this.ops.push([num(x), num(PAGE.height - y - h), num(w), num(h), 're f'].join(' '));
  }
  line(x1, y1, x2, y2, hex, width = 1) {
    this.stroke(hex, width);
    this.ops.push([num(x1), num(PAGE.height - y1), 'm', num(x2), num(PAGE.height - y2), 'l S'].join(' '));
  }
  text(value, x, baseline, { size = 10, bold = false, color = INK, align = 'left' } = {}) {
    const content = clean(value);
    let left = x;
    if (align === 'right') left = x - textWidth(content, size, bold);
    if (align === 'center') left = x - textWidth(content, size, bold) / 2;
    this.fill(color);
    this.ops.push('BT /' + (bold ? 'F2' : 'F1') + ' ' + size + ' Tf ' + num(left) + ' ' +
      num(PAGE.height - baseline) + ' Td (' + escapePdf(content) + ') Tj ET');
  }
}

class Document {
  constructor() {
    this.pages = [];
    this.y = 0;
    this.addPage();
  }

  get page() { return this.pages.at(-1); }

  addPage() {
    this.pages.push(new Page());
    this.y = PAGE.margin;
    if (this.pages.length > 1) {
      this.page.rect(0, 0, PAGE.width, 6, NAVY);
      this.y = PAGE.margin + 4;
    }
  }

  ensure(height) {
    if (this.y + height > FOOTER_TOP - 8) this.addPage();
  }

  heading(title, needed = 54) {
    this.ensure(needed);
    this.y += 16;
    this.page.text(title, PAGE.margin, this.y, { size: 13, bold: true, color: NAVY });
    this.y += 6;
    this.page.line(PAGE.margin, this.y, PAGE.margin + CONTENT_WIDTH, this.y, RULE, 1);
    this.y += 8;
  }

  paragraph(text, { size = 9.5, color = INK, bold = false } = {}) {
    const lines = wrap(text, CONTENT_WIDTH, size, bold);
    for (const line of lines) {
      this.ensure(size + 5);
      this.y += size + 3;
      this.page.text(line, PAGE.margin, this.y, { size, color, bold });
    }
    this.y += 4;
  }

  badge(label, tone, x, top, size = 7.5) {
    const width = textWidth(label, size, true) + 12;
    this.page.rect(x, top, width, size + 7, TONES[tone] ?? TONES.idle);
    this.page.text(label, x + width / 2, top + size + 2.5, { size, bold: true, color: '#ffffff', align: 'center' });
    return width;
  }

  keyValues(rows) {
    const labelWidth = 130;
    rows.forEach(([label, value], index) => {
      const lines = wrap(value, CONTENT_WIDTH - labelWidth - 16, 9.5);
      const height = lines.length * 13 + 8;
      this.ensure(height);
      if (index % 2 === 0) this.page.rect(PAGE.margin, this.y, CONTENT_WIDTH, height, STRIPE);
      this.page.text(label, PAGE.margin + 8, this.y + 14, { size: 9, color: MUTED, bold: true });
      lines.forEach((line, i) => {
        this.page.text(line, PAGE.margin + labelWidth + 8, this.y + 14 + i * 13, { size: 9.5 });
      });
      this.y += height;
    });
    this.y += 6;
  }

  table(columns, rows) {
    const pad = 6;
    const total = columns.reduce((sum, column) => sum + column.width, 0);
    const scale = CONTENT_WIDTH / total;
    const widths = columns.map((column) => column.width * scale);
    const drawHeader = () => {
      this.ensure(28);
      this.page.rect(PAGE.margin, this.y, CONTENT_WIDTH, 20, NAVY);
      let x = PAGE.margin;
      columns.forEach((column, i) => {
        const at = column.align === 'right' ? x + widths[i] - pad : x + pad;
        this.page.text(column.title, at, this.y + 13.5, { size: 8.5, bold: true, color: '#ffffff', align: column.align });
        x += widths[i];
      });
      this.y += 20;
    };
    drawHeader();
    rows.forEach((row, index) => {
      const cells = row.map((cell, i) => {
        if (cell && typeof cell === 'object') return { badge: cell };
        return { lines: wrap(cell, widths[i] - pad * 2, 9) };
      });
      const lineCount = Math.max(1, ...cells.map((cell) => cell.lines?.length ?? 1));
      const height = lineCount * 12 + 8;
      if (this.y + height > FOOTER_TOP - 8) {
        this.addPage();
        drawHeader();
      }
      if (index % 2 === 0) this.page.rect(PAGE.margin, this.y, CONTENT_WIDTH, height, STRIPE);
      let x = PAGE.margin;
      cells.forEach((cell, i) => {
        if (cell.badge) {
          const label = clean(cell.badge.label);
          const w = textWidth(label, 7.5, true) + 12;
          const left = columns[i].align === 'right' ? x + widths[i] - pad - w : x + pad;
          this.badge(label, cell.badge.tone, left, this.y + (height - 14.5) / 2);
        } else {
          cell.lines.forEach((line, n) => {
            const at = columns[i].align === 'right' ? x + widths[i] - pad : x + pad;
            this.page.text(line, at, this.y + 13 + n * 12, { size: 9, align: columns[i].align });
          });
        }
        x += widths[i];
      });
      this.y += height;
    });
    this.page.line(PAGE.margin, this.y, PAGE.margin + CONTENT_WIDTH, this.y, RULE, 0.75);
    this.y += 8;
  }

  cards(items) {
    const gap = 10;
    const width = (CONTENT_WIDTH - gap * (items.length - 1)) / items.length;
    this.ensure(62);
    items.forEach((item, index) => {
      const x = PAGE.margin + index * (width + gap);
      this.page.rect(x, this.y, width, 54, '#f0eefc');
      this.page.rect(x, this.y, 3, 54, ACCENT);
      this.page.text(item.label, x + 12, this.y + 15, { size: 8, color: MUTED, bold: true });
      this.page.text(item.value, x + 12, this.y + 36, { size: 15, bold: true, color: NAVY });
      this.page.text(item.note ?? '', x + 12, this.y + 48, { size: 7.5, color: MUTED });
    });
    this.y += 62;
  }

  chart(samples) {
    const height = 170;
    this.ensure(height + 10);
    const top = this.y;
    const left = PAGE.margin + 50;
    const right = PAGE.margin + CONTENT_WIDTH - 12;
    const plotTop = top + 10;
    const plotBottom = top + height - 24;
    this.page.rect(PAGE.margin, top, CONTENT_WIDTH, height, '#fcfcff');
    if (!samples.length) {
      this.page.text('No latency samples were recorded for this run.', PAGE.margin + CONTENT_WIDTH / 2,
        top + height / 2, { size: 10, color: MUTED, align: 'center' });
      this.y += height + 8;
      return;
    }
    const maximum = Math.max(...samples.map((point) => point.average), 1);
    const magnitude = 10 ** Math.floor(Math.log10(maximum));
    const ceiling = Math.ceil(maximum / magnitude) * magnitude;
    const range = Math.max(1, samples.at(-1).time);
    const x = (point) => samples.length === 1 ? (left + right) / 2 : left + point.time / range * (right - left);
    const y = (point) => plotBottom - point.average / ceiling * (plotBottom - plotTop);
    for (let mark = 0; mark <= 4; mark++) {
      const at = plotTop + (plotBottom - plotTop) * mark / 4;
      this.page.line(left, at, right, at, '#e3e4f1', 0.6);
      this.page.text(numberFormat.format(ceiling * (4 - mark) / 4) + ' ms', left - 6, at + 3,
        { size: 7.5, color: MUTED, align: 'right' });
    }
    this.page.text('0 s', left, plotBottom + 14, { size: 7.5, color: MUTED });
    this.page.text(numberFormat.format(range) + ' s', right, plotBottom + 14, { size: 7.5, color: MUTED, align: 'right' });
    this.page.text('Elapsed time', (left + right) / 2, plotBottom + 14, { size: 7.5, color: MUTED, align: 'center' });
    if (samples.length > 1) {
      const area = ['q', rgb('#e4def9') + ' rg', num(x(samples[0])) + ' ' + num(PAGE.height - plotBottom) + ' m'];
      for (const point of samples) area.push(num(x(point)) + ' ' + num(PAGE.height - y(point)) + ' l');
      area.push(num(x(samples.at(-1))) + ' ' + num(PAGE.height - plotBottom) + ' l f', 'Q');
      this.page.ops.push(area.join(' '));
      const path = [rgb(ACCENT) + ' RG 1.6 w', num(x(samples[0])) + ' ' + num(PAGE.height - y(samples[0])) + ' m'];
      for (const point of samples.slice(1)) path.push(num(x(point)) + ' ' + num(PAGE.height - y(point)) + ' l');
      path.push('S');
      this.page.ops.push(path.join(' '));
    }
    for (const point of samples.length > 24 ? [samples.at(-1)] : samples) {
      this.page.rect(x(point) - 2, y(point) - 2, 4, 4, ACCENT);
    }
    this.y += height + 8;
  }
}

function formatNumber(value, unit = '') {
  return Number.isFinite(value) ? numberFormat.format(value) + unit : '-';
}

function formatBytes(value) {
  if (!Number.isFinite(value)) return '-';
  const units = ['B', 'KB', 'MB', 'GB'];
  let amount = value;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) { amount /= 1024; unit++; }
  return numberFormat.format(amount) + ' ' + units[unit];
}

function formatTimestamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' +
    pad(date.getHours()) + ':' + pad(date.getMinutes());
}

function verdict(result) {
  if (result.status === 'passed') return { label: 'PASSED', tone: 'passed' };
  if (result.status === 'failed') return { label: 'FAILED', tone: 'failed' };
  return { label: 'RUN ERROR', tone: 'idle' };
}

function summarize(result, settings, metrics) {
  const p95 = metrics.http_req_duration?.['p(95)'];
  const failures = metrics.perf_transaction_failed?.rate;
  const requests = metrics.http_reqs?.count;
  const parts = [];
  if (requests !== undefined) {
    parts.push('The ' + result.profile + ' test sent ' + formatNumber(requests) + ' ' + result.method +
      ' requests to ' + result.target + ' over ' + formatNumber(result.report.durationMs / 1000, ' s') + '.');
  }
  if (Number.isFinite(p95)) {
    parts.push('P95 latency was ' + formatNumber(p95, ' ms') + ' against a limit of ' +
      formatNumber(settings.p95, ' ms') + ' (' + (p95 <= settings.p95 ? 'within' : 'over') + ' the limit).');
  }
  if (Number.isFinite(failures)) {
    parts.push('The transaction failure rate was ' + formatNumber(failures * 100, '%') + ' against a maximum of ' +
      formatNumber(settings.errorRate, '%') + '.');
  }
  const failed = result.report.thresholdFailures ?? [];
  parts.push(failed.length
    ? failed.length + ' threshold' + (failed.length === 1 ? '' : 's') + ' failed.'
    : 'All thresholds passed.');
  return parts.join(' ');
}

export function buildReportPdf(result, settings, now = new Date()) {
  const report = result.report;
  const metrics = report.metrics ?? {};
  const doc = new Document();
  const { page } = doc;
  const state = verdict(result);

  page.rect(0, 0, PAGE.width, 92, NAVY);
  page.rect(0, 92, PAGE.width, 4, ACCENT);
  page.text('ERA InfoTech', PAGE.margin, 38, { size: 11, bold: true, color: '#b9c9e6' });
  page.text('API Performance Test Report', PAGE.margin, 64, { size: 22, bold: true, color: '#ffffff' });
  page.text('Generated ' + formatTimestamp(now), PAGE.margin, 82, { size: 8.5, color: '#b9c9e6' });
  const badgeWidth = textWidth(state.label, 11, true) + 24;
  page.rect(PAGE.width - PAGE.margin - badgeWidth, 36, badgeWidth, 26, TONES[state.tone]);
  page.text(state.label, PAGE.width - PAGE.margin - badgeWidth / 2, 54, { size: 11, bold: true, color: '#ffffff', align: 'center' });
  doc.y = 100;

  doc.heading('Summary');
  doc.paragraph(summarize(result, settings, metrics));

  doc.heading('Test overview');
  doc.keyValues([
    ['Target', result.target ?? '-'],
    ['HTTP method', result.method ?? '-'],
    ['Load profile', result.profile ?? '-'],
    ['Case', report.case ?? '-'],
    ['Duration', formatNumber(report.durationMs / 1000, ' s')],
    ['Peak virtual users', formatNumber(settings.users)],
    ['Scenarios', (report.scenarios ?? []).join(', ') || '-'],
  ]);

  doc.heading('Key results');
  const throughput = metrics.http_reqs;
  const duration = metrics.http_req_duration ?? {};
  const resources = result.resources;
  doc.cards([
    { label: 'REQUESTS', value: formatNumber(throughput?.count), note: 'Total sent' },
    { label: 'AVG RESPONSE', value: formatNumber(duration.avg, ' ms'), note: 'Mean request time' },
    { label: 'P95 LATENCY', value: formatNumber(duration['p(95)'], ' ms'), note: 'HTTP request duration' },
    {
      label: 'FAILURE RATE',
      value: Number.isFinite(metrics.perf_transaction_failed?.rate)
        ? formatNumber(metrics.perf_transaction_failed.rate * 100, '%') : '-',
      note: 'Failed transactions',
    },
    {
      label: 'CPU PEAK',
      value: Number.isFinite(resources?.cpuPercent) ? formatNumber(resources.cpuPercent, '%') : '-',
      note: Number.isFinite(resources?.cpuAveragePercent)
        ? 'avg ' + formatNumber(resources.cpuAveragePercent, '%')
        : 'Host during run',
    },
    {
      label: 'MEMORY',
      value: formatBytes(resources?.memoryUsedBytes),
      note: Number.isFinite(resources?.runnerMemoryBytes)
        ? 'runner ' + formatBytes(resources.runnerMemoryBytes)
        : 'Host used during run',
    },
  ]);

  doc.heading('Pass criteria and thresholds');
  const p95 = metrics.http_req_duration?.['p(95)'];
  const failureRate = metrics.perf_transaction_failed?.rate;
  const verdictOf = (ok) => ok === null ? { label: 'NO SAMPLES', tone: 'idle' }
    : { label: ok ? 'PASS' : 'FAIL', tone: ok ? 'passed' : 'failed' };
  doc.table(
    [
      { title: 'Criterion', width: 230 },
      { title: 'Limit', width: 90, align: 'right' },
      { title: 'Measured', width: 90, align: 'right' },
      { title: 'Result', width: 105 },
    ],
    [
      ['P95 latency', formatNumber(settings.p95, ' ms'), formatNumber(p95, ' ms'),
        verdictOf(Number.isFinite(p95) ? p95 <= settings.p95 : null)],
      ['Failure rate', formatNumber(settings.errorRate, '%'),
        Number.isFinite(failureRate) ? formatNumber(failureRate * 100, '%') : '-',
        verdictOf(Number.isFinite(failureRate) ? failureRate <= settings.errorRate / 100 : null)],
      [result.requests ? 'Successful collection iterations' : 'Successful requests', 'at least 1',
        formatNumber(metrics.perf_transaction_successes?.count ?? 0),
        verdictOf((metrics.perf_transaction_successes?.count ?? 0) > 0)],
      ['Expected HTTP status', result.requests ? '200-399' : formatNumber(settings.status), '-', { label: 'CONFIGURED', tone: 'idle' }],
    ],
  );
  const failures = report.thresholdFailures ?? [];
  doc.paragraph(failures.length
    ? 'Threshold failures: ' + failures.join('; ')
    : 'No k6 threshold failures were recorded.', { size: 9, color: failures.length ? TONES.failed : MUTED });

  if (result.routes?.length) {
    doc.heading('Traffic distribution');
    doc.table(
      [
        { title: 'Route', width: 300 },
        { title: 'Weight', width: 80, align: 'right' },
        { title: 'Peak VUs', width: 90, align: 'right' },
      ],
      result.routes.map((route) => [route.method ? route.method + ' ' + route.path : route.path,
        formatNumber(route.weight, '%'), formatNumber(route.vus)]),
    );
  }
  if (result.requests?.length) {
    doc.heading('Collection requests');
    doc.table(
      [
        { title: 'Method', width: 65 },
        { title: 'Request', width: 200 },
        { title: 'Route', width: 205 },
      ],
      result.requests.map(({ method, name, origin, path }) => [method, name, origin + path]),
    );
  }

  doc.heading('Latency over time', 210);
  doc.chart(result.samples ?? []);

  doc.heading('Latency and throughput detail');
  const latency = metrics.http_req_duration ?? {};
  doc.table(
    [
      { title: 'Metric', width: 280 },
      { title: 'Value', width: 160, align: 'right' },
    ],
    [
      ['Minimum latency', formatNumber(latency.min, ' ms')],
      ['Average latency', formatNumber(latency.avg, ' ms')],
      ['Median latency', formatNumber(latency.med, ' ms')],
      ['P90 latency', formatNumber(latency['p(90)'], ' ms')],
      ['P95 latency', formatNumber(latency['p(95)'], ' ms')],
      ['Maximum latency', formatNumber(latency.max, ' ms')],
      ['Total requests', formatNumber(metrics.http_reqs?.count)],
      ['Request rate', formatNumber(metrics.http_reqs?.rate, ' /s')],
      ['Iterations completed', formatNumber(metrics.iterations?.count)],
      ['Transaction failures', Number.isFinite(failureRate) ? formatNumber(failureRate * 100, '%') : '-'],
      ['Step failures', Number.isFinite(metrics.perf_step_failed?.rate)
        ? formatNumber(metrics.perf_step_failed.rate * 100, '%') : '-'],
      ['Data received', formatBytes(metrics.data_received?.count)],
      ['Data sent', formatBytes(metrics.data_sent?.count)],
      ['CPU peak', Number.isFinite(resources?.cpuPercent) ? formatNumber(resources.cpuPercent, '%') : '-'],
      ['CPU average', Number.isFinite(resources?.cpuAveragePercent) ? formatNumber(resources.cpuAveragePercent, '%') : '-'],
      ['Host memory used', formatBytes(resources?.memoryUsedBytes)],
      ['Host memory total', formatBytes(resources?.memoryTotalBytes)],
      ['Runner memory', formatBytes(resources?.runnerMemoryBytes)],
    ],
  );

  const checks = collectChecks(report.checks);
  doc.heading('Step checks');
  if (checks.length) {
    doc.table(
      [
        { title: 'Check', width: 270 },
        { title: 'Passes', width: 60, align: 'right' },
        { title: 'Fails', width: 60, align: 'right' },
        { title: 'Result', width: 80 },
      ],
      checks.map((check) => {
        const outcome = checkOutcome(check);
        return [check.name || check.path || 'Unnamed check', formatNumber(outcome.passes), formatNumber(outcome.fails),
          { label: outcome.label.toUpperCase(), tone: outcome.tone }];
      }),
    );
    for (const check of checks) {
      const outcome = checkOutcome(check);
      const reason = checkReason(check.name || '', outcome);
      if (reason) doc.paragraph((check.name || 'Check') + ': ' + reason, { size: 9, color: TONES[outcome.tone] });
    }
  } else {
    doc.paragraph('No step checks were recorded for this run.', { color: MUTED });
  }

  if (result.requestIssues?.length) {
    doc.heading('Request notes');
    for (const issue of result.requestIssues) doc.paragraph(issue, { size: 9 });
  }

  const total = doc.pages.length;
  doc.pages.forEach((current, index) => {
    current.line(PAGE.margin, FOOTER_TOP, PAGE.width - PAGE.margin, FOOTER_TOP, RULE, 0.75);
    current.text('ERA InfoTech - API Performance Test Report', PAGE.margin, FOOTER_TOP + 16, { size: 8, color: MUTED });
    current.text('Page ' + (index + 1) + ' of ' + total, PAGE.width - PAGE.margin, FOOTER_TOP + 16,
      { size: 8, color: MUTED, align: 'right' });
  });
  return assemble(doc.pages);
}

function assemble(pages) {
  const objects = [];
  const add = (body) => objects.push(body) && objects.length;
  const catalog = add('');
  const tree = add('');
  const regular = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const bold = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const kids = [];
  for (const page of pages) {
    const stream = page.ops.join('\n');
    const content = add('<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream');
    kids.push(add('<< /Type /Page /Parent ' + tree + ' 0 R /MediaBox [0 0 ' + PAGE.width + ' ' + PAGE.height +
      '] /Resources << /Font << /F1 ' + regular + ' 0 R /F2 ' + bold + ' 0 R >> >> /Contents ' + content + ' 0 R >>'));
  }
  objects[catalog - 1] = '<< /Type /Catalog /Pages ' + tree + ' 0 R >>';
  objects[tree - 1] = '<< /Type /Pages /Kids [' + kids.map((id) => id + ' 0 R').join(' ') + '] /Count ' + kids.length + ' >>';

  let output = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, index) => {
    offsets.push(output.length);
    output += (index + 1) + ' 0 obj\n' + body + '\nendobj\n';
  });
  const xref = output.length;
  output += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n' +
    offsets.map((offset) => String(offset).padStart(10, '0') + ' 00000 n \n').join('') +
    'trailer\n<< /Size ' + (objects.length + 1) + ' /Root ' + catalog + ' 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  // Every character is ASCII, so character offsets equal byte offsets.
  const bytes = new Uint8Array(output.length);
  for (let i = 0; i < output.length; i++) bytes[i] = output.charCodeAt(i);
  return bytes;
}
