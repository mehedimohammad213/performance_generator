// Builds the downloadable summary using the PDF standard fonts.

const PAGE = { width: 595, height: 842, margin: 40 };
const CONTENT_WIDTH = PAGE.width - PAGE.margin * 2;
const FOOTER_TOP = PAGE.height - 42;
const NAVY = '#18354b';
const ACCENT = '#6A50DF';
const INK = '#1d2932';
const MUTED = '#4c5964';
const RULE = '#d5dde3';
const STRIPE = '#f2f5f7';
const OUTCOMES = {
  passed: { label: 'PASSED', message: 'The test met its requirements.', color: '#236044', fill: '#edf5ef' },
  failed: { label: 'FAILED', message: 'The test missed one or more requirements.', color: '#9d3036', fill: '#fcf1f0' },
  error: { label: 'INCOMPLETE', message: 'The test could not finish. The report shows the results available so far.', color: '#775416', fill: '#fbf4e7' },
};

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

const numberFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 });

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

const TEST_TYPES = {
  smoke: 'Basic check',
  load: 'Normal traffic',
  stress: 'Heavy traffic',
  spike: 'Sudden traffic increase',
  soak: 'Extended traffic',
  breakpoint: 'Capacity limit',
};

function formatNumber(value, unit = '') {
  return Number.isFinite(value) ? numberFormat.format(value) + unit : 'Unavailable';
}

function formatTimestamp(date) {
  const day = new Intl.DateTimeFormat('en-GB', { dateStyle: 'long' }).format(date);
  const time = new Intl.DateTimeFormat('en-GB', { timeStyle: 'short' }).format(date);
  return day + ', ' + time;
}

function fit(value, width, size, bold = false) {
  const text = clean(value).replace(/\s+/g, ' ').trim();
  if (textWidth(text, size, bold) <= width) return text;
  let end = 0;
  while (textWidth(text.slice(0, end + 1) + '...', size, bold) <= width) end++;
  return text.slice(0, end).trimEnd() + '...';
}

function systemName(result) {
  const target = result.target || 'Unavailable';
  if (result.requests || !/^https?:\/\//i.test(target)) return target;
  return URL.canParse(target) ? new URL(target).host : target;
}

function failedRequests(result) {
  const byStep = new Map((result.requests ?? []).map((request) => [request.step, request.name || request.path]));
  const byScenario = new Map((result.routes ?? []).map((route) => [route.scenario, route.path]));
  const counts = new Map();
  for (const user of result.virtualUsers ?? []) {
    for (const request of user.requests ?? []) {
      if (!(request.fails > 0)) continue;
      const key = JSON.stringify([request.scenario, request.step]);
      const name = byStep.get(request.step) || byScenario.get(request.scenario) || 'Other request';
      const count = counts.get(key)?.count ?? 0;
      counts.set(key, { name, count: count + request.fails });
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

export function buildReportPdf(result, settings, now = new Date()) {
  const metrics = result.report.metrics ?? {};
  const timeLimit = Number(settings.p95 ?? NaN);
  const failureLimit = Number(settings.errorRate ?? NaN);
  const page = new Page();
  const left = PAGE.margin;
  const right = PAGE.width - left;
  const section = (title, y) => page.text(title, left, y, { size: 13, bold: true, color: NAVY });
  const caption = (text, y) => page.text(text, left, y, { size: 9, color: MUTED });
  const rule = (y) => page.line(left, y, right, y, RULE, 0.75);
  const status = Object.hasOwn(OUTCOMES, result.status) ? OUTCOMES[result.status] : OUTCOMES.error;

  page.rect(left, 40, CONTENT_WIDTH, 3, NAVY);
  page.text('ERA InfoTech', left, 64, { size: 11, bold: true, color: NAVY });
  page.text('System Performance Report', left, 97, { size: 25, bold: true, color: NAVY });
  caption('Downloaded ' + formatTimestamp(now), 118);

  page.rect(left, 140, CONTENT_WIDTH, 61, status.fill);
  page.rect(left, 140, 3, 61, status.color);
  page.text('Overall result', left + 14, 161, { size: 10, bold: true, color: NAVY });
  page.text(status.label, right - 14, 161, { size: 11, bold: true, color: status.color, align: 'right' });
  page.text(status.message, left + 14, 182, { size: 10.5 });

  section('Test details', 231);
  const details = [
    ['System tested', systemName(result)],
    ['Test type', TEST_TYPES[result.profile] ?? 'Performance test'],
    ['Test duration', formatNumber(result.report.durationMs / 1000, ' seconds')],
    ['Planned test users', formatNumber(Number(settings.users ?? NaN))],
  ];
  details.forEach(([label, value], index) => {
    const y = 241 + index * 24;
    rule(y);
    page.text(label, left, y + 16, { size: 10, color: MUTED });
    page.text(fit(value, CONTENT_WIDTH - 152, 10.5, true), right, y + 16, { size: 10.5, bold: true, align: 'right' });
  });
  rule(337);

  const requests = metrics.http_reqs?.count;
  const response = metrics.http_req_duration;
  section('Results at a glance', 367);
  page.rect(left, 378, CONTENT_WIDTH, 52, STRIPE);
  page.text('Requests sent', left + 12, 396, { size: 9, color: MUTED });
  page.text(formatNumber(requests), left + 12, 417, { size: 14, bold: true, color: NAVY });
  const averageX = left + CONTENT_WIDTH / 2 + 12;
  page.text('Average response time', averageX, 396, { size: 9, color: MUTED });
  page.text(formatNumber(requests === 0 ? undefined : (response?.avg ?? NaN) / 1000, ' seconds'), averageX, 417,
    { size: 14, bold: true, color: NAVY });

  section('How the results compare with targets', 461);
  page.rect(left, 472, CONTENT_WIDTH, 25, STRIPE);
  const valueRight = right - 106;
  page.text('Measure', left + 8, 488, { size: 9, bold: true, color: NAVY });
  page.text('Actual', valueRight - 95, 488, { size: 9, bold: true, color: NAVY, align: 'right' });
  page.text('Target', valueRight, 488, { size: 9, bold: true, color: NAVY, align: 'right' });
  page.text('Result', right - 8, 488, { size: 9, bold: true, color: NAVY, align: 'right' });
  const responseTime = response?.['p(95)'] ?? NaN;
  const failureShare = metrics.perf_transaction_failed?.rate ?? NaN;
  const rows = [
    ['Response time for 95% of requests', responseTime / 1000, timeLimit / 1000, ' seconds', responseTime <= timeLimit],
    ['Share of test attempts that failed', failureShare * 100, failureLimit, '%', failureShare <= failureLimit / 100],
  ];
  rows.forEach(([label, measuredValue, target, unit, met], index) => {
    const y = 497 + index * 26;
    const actual = requests === 0 ? undefined : measuredValue;
    const measured = Number.isFinite(actual) && Number.isFinite(target);
    page.text(label, left + 8, y + 17, { size: 10 });
    page.text(formatNumber(actual, unit), valueRight - 95, y + 17, { size: 10, align: 'right' });
    page.text(Number.isFinite(target) ? 'Up to ' + formatNumber(target, unit) : 'Unavailable', valueRight, y + 17,
      { size: 10, align: 'right' });
    page.text(measured ? (met ? 'Met' : 'Missed') : 'Unavailable', right - 8, y + 17,
      { size: 10, bold: true, color: measured ? (met ? OUTCOMES.passed.color : OUTCOMES.failed.color) : MUTED, align: 'right' });
    rule(y + 26);
  });
  if (result.requests) caption('A test attempt can include several requests.', 565);

  const failures = failedRequests(result);
  const shown = failures.slice(0, 5);
  let nextLine = 598;
  if (shown.length) {
    section('Most frequent request failures', nextLine);
    page.text('Times failed', right, nextLine, { size: 9, bold: true, color: MUTED, align: 'right' });
    nextLine += 8;
    shown.forEach(({ name, count }) => {
      rule(nextLine);
      page.text(fit(name, CONTENT_WIDTH - 125, 10), left, nextLine + 14);
      page.text(formatNumber(count), right, nextLine + 14, { align: 'right' });
      nextLine += 20;
    });
    nextLine += 10;
    if (failures.length > shown.length) {
      caption(formatNumber(failures.length - shown.length) + ' other requests also failed.', nextLine);
      nextLine += 17;
    }
  }
  if (result.skipped?.length) caption(formatNumber(result.skipped.length) + ' selected requests were skipped.', nextLine);

  rule(FOOTER_TOP);
  caption('ERA InfoTech', FOOTER_TOP + 16);
  page.text('Page 1 of 1', right, FOOTER_TOP + 16, { size: 9, color: MUTED, align: 'right' });
  return assemble([page]);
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
