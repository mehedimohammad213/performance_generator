import { buildReportPdf, checkOutcome, checkReason, collectChecks } from '/report-pdf.js';

const byId = (id) => document.getElementById(id);
const form = byId('test-form');
const fields = form.elements;
const requestDetails = byId('request-details');
const chart = byId('chart');
const routeList = byId('route-list');
const addRouteButton = byId('add-route');
const demoButton = byId('example');
const maxRoutes = 20;
const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const ramping = new Set(['stress', 'spike', 'breakpoint']);
const defaultHttpStatuses = { GET: 200, POST: 201, PUT: 200, PATCH: 200, DELETE: 204, HEAD: 200, OPTIONS: 200 };
const descriptions = {
  smoke: 'Run a short shared-iterations check with the users and duration you set.',
  load: 'Hold the selected number of users steady.',
  stress: 'Ramp up to peak users, hold, then ramp down.',
  spike: 'Warm at baseline, jump to peak, then recover.',
  soak: 'Hold a steady load to look for performance degradation.',
  breakpoint: 'Climb through staged user levels until the latency limit fails.',
};
let controller;
let result;
let resultSettings;
let history = [];
let routeSeq = 0;
let running = false;
let collectionLoad;
let beforeDemo;
let busyTicker;
let busyStartedAt = 0;

function setHelp(id, text) {
  const node = byId(id);
  node.textContent = text;
  node.title = text;
}

function state(text, name) {
  const badge = byId('run-status');
  badge.textContent = text;
  badge.className = 'badge ' + name;
}

function value(number, unit = '') {
  return Number.isFinite(number) ? numberFormat.format(number) + unit : '—';
}

const routePlaceholders = ['/home', '/product', '/blog', '/about', '/contact', '/search'];

// An empty field is NaN, not 0, so unfilled inputs are never treated as values.
function fieldNumber(name) {
  const text = fields[name].value.trim();
  return text === '' ? NaN : Number(text);
}

function timelineTotal() {
  return Number(fields.rampUp.value) + Number(fields.hold.value) + Number(fields.rampDown.value);
}

function timelineSummary() {
  const profile = fields.profile.value;
  const baseline = fieldNumber('baseline');
  const peak = fieldNumber('users');
  const rampUp = fieldNumber('rampUp');
  const hold = fieldNumber('hold');
  const rampDown = fieldNumber('rampDown');
  const total = rampUp + hold + rampDown;
  if (![baseline, peak, rampUp, hold, rampDown].every(Number.isFinite)) return '';
  if (profile === 'spike') {
    return `0 → ${baseline} VUs (${rampUp}s) → ${peak} VUs → hold ${hold}s → ${baseline} VUs → 0 (${rampDown}s). Total ${total}s.`;
  }
  if (profile === 'breakpoint') {
    return `Climb 0 → ${baseline} → ~${Math.ceil(peak / 2)} → ~${Math.ceil(peak * 0.75)} → ${peak} VUs, hold ${hold}s, then down (${rampDown}s). Total ~${total}s.`;
  }
  return `0 → ${peak} VUs (${rampUp}s) → hold ${hold}s → ${baseline} VUs (${rampDown}s). Total ${total}s.`;
}

function collectRoutes() {
  return [...routeList.querySelectorAll('.route-row')].map((row) => {
    const { method, path, weight, status, headers, body } = Object.fromEntries(
      [...row.querySelectorAll('[data-field]')].map((field) => [field.dataset.field, field.value]),
    );
    return {
      path: path.trim(), weight: weight ? Number(weight) : NaN,
      ...(method && { method }), ...(status && { status: Number(status) }),
      ...(headers.trim() && { headers }), ...(body && { body }),
    };
  });
}

function routeSummary() {
  const routes = collectRoutes();
  const users = fieldNumber('users');
  const maxWeight = 101 - routes.length;
  if (routes.some(({ weight }) => !Number.isInteger(weight) || weight < 1 || weight > maxWeight)) {
    return `Enter a whole-number weight from 1% to ${maxWeight}%.`;
  }
  if (!Number.isFinite(users) || users < 1) return '';
  const shares = allocate(users, routes.map((route) => route.weight));
  return routes.map((route, index) =>
    `${route.method ?? fields.method.value} ${route.path || '/'} → ${shares[index]} VU (${route.weight}%)`).join(' · ');
}

export function allocate(total, weights) {
  const sum = weights.reduce((a, b) => a + b, 0);
  const raw = weights.map((weight) => total * weight / sum);
  const floors = raw.map(Math.floor);
  let remainder = total - floors.reduce((a, b) => a + b, 0);
  const order = raw.map((value, index) => ({ index, frac: value - floors[index] }))
    .sort((a, b) => b.frac - a.frac || a.index - b.index);
  const result = [...floors];
  for (let i = 0; i < remainder; i++) result[order[i % order.length].index]++;
  const positive = weights.map((weight, index) => weight > 0 ? index : -1).filter((index) => index >= 0);
  if (positive.length && total >= positive.length) {
    for (const index of positive) {
      if (result[index] > 0) continue;
      const donor = result.map((count, i) => ({ i, count }))
        .filter((item) => item.count > 1)
        .sort((a, b) => b.count - a.count)[0];
      if (!donor) break;
      result[donor.i]--;
      result[index]++;
    }
  }
  return result;
}

function rebalanceRouteWeights(editedInput) {
  const otherInputs = [...routeList.querySelectorAll('[data-field="weight"]')]
    .filter((input) => input !== editedInput);
  const editedWeight = editedInput ? editedInput.valueAsNumber : 0;
  const weights = otherInputs.map((input) => Math.max(1, input.valueAsNumber || 1));
  const shares = allocate(100 - editedWeight, weights);
  otherInputs.forEach((input, index) => { input.value = shares[index]; });
}

function addRoute({ path, weight, method = '', status = '', headers = '', body = '' }) {
  const id = ++routeSeq;
  const row = document.createElement('div');
  row.className = 'route-row';
  row.dataset.id = String(id);
  row.innerHTML = `
    <span class="route-label">Method</span>
    <select data-field="method" aria-label="Route HTTP method">
      <option value="">Default</option>
      ${Object.keys(defaultHttpStatuses).map((name) => `<option>${name}</option>`).join('')}
    </select>
    <span class="route-label">Path</span>
    <input id="route-path-${id}" data-field="path" type="text" aria-label="Path" required>
    <span class="route-label">Weight %</span>
    <input id="route-weight-${id}" data-field="weight" type="number" min="1" max="100" aria-label="Weight percent" required>
    <button class="secondary" type="button" data-remove aria-label="Remove route">×</button>
    <button class="request-drawer-trigger route-details" type="button" aria-haspopup="dialog" aria-controls="route-settings-${id}">Request settings</button>
    <dialog class="request-drawer" id="route-settings-${id}" aria-labelledby="route-settings-title-${id}" closedby="any">
      <div class="request-drawer-head">
        <h2 id="route-settings-title-${id}">Request settings</h2>
        <button class="secondary request-drawer-close" type="button" data-close-settings>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true" focusable="false">
            <path d="m6 6 12 12M18 6 6 18" />
          </svg>
          Close
        </button>
      </div>
      <div class="extended">
        <div>
          <label for="route-headers-${id}">Headers <span class="muted">Optional JSON</span></label>
          <textarea id="route-headers-${id}" data-field="headers" rows="4" placeholder="Uses default headers" spellcheck="false"></textarea>
        </div>
        <div>
          <label for="route-body-${id}">Body <span class="muted" data-body-hint>Optional</span></label>
          <textarea id="route-body-${id}" data-field="body" rows="4" spellcheck="false"></textarea>
        </div>
      </div>
      <div class="request-drawer-footer">
        <label for="route-status-${id}">Expected HTTP status</label>
        <input id="route-status-${id}" data-field="status" type="number" min="100" max="599">
        <button class="text-button" type="button" data-done>Done</button>
      </div>
    </dialog>
  `;
  const pathInput = row.querySelector('[data-field="path"]');
  const weightInput = row.querySelector('[data-field="weight"]');
  pathInput.value = path;
  pathInput.placeholder = routePlaceholders[routeList.children.length % routePlaceholders.length];
  weightInput.value = weight;
  const methodInput = row.querySelector('[data-field="method"]');
  methodInput.value = method;
  const statusInput = row.querySelector('[data-field="status"]');
  statusInput.value = status;
  row.querySelector('[data-field="headers"]').value = headers;
  row.querySelector('[data-field="body"]').value = body;
  methodInput.addEventListener('change', updateForm);
  const settings = row.querySelector('dialog');
  const trigger = row.querySelector('.route-details');
  function openSettings() {
    if (form.querySelector('.request-drawer[open]')) return;
    settings.querySelector('h2').textContent = `${methodInput.value || fields.method.value} ${pathInput.value.trim() || '/'}`;
    settings.showModal();
  }
  function closeSettings() {
    if (statusInput.reportValidity()) settings.close();
  }
  trigger.addEventListener('click', openSettings);
  row.querySelector('[data-close-settings]').addEventListener('click', () => settings.close());
  row.querySelector('[data-done]').addEventListener('click', closeSettings);
  statusInput.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    closeSettings();
  });
  statusInput.addEventListener('invalid', openSettings);
  row.querySelector('[data-remove]').addEventListener('click', () => {
    if (routeList.children.length <= 1) return;
    row.remove();
    rebalanceRouteWeights();
    updateForm();
  });
  pathInput.addEventListener('input', updateForm);
  weightInput.addEventListener('input', () => {
    if (weightInput.validity.valid) rebalanceRouteWeights(weightInput);
    updateForm();
  });
  routeList.append(row);
  return weightInput;
}

function resetRoutes(entries = [{ path: '/', weight: 100 }]) {
  routeList.replaceChildren();
  for (const entry of entries) addRoute(entry);
  updateForm();
}

export function canSetCollectionTarget({ baseUrl, method }) {
  return Boolean(baseUrl) && Object.hasOwn(defaultHttpStatuses, method);
}

export function setCollectionTarget(request) {
  if (running || !canSetCollectionTarget(request)) return false;
  restoreBeforeDemo();
  collectionLoad = undefined;
  const { baseUrl, method, route } = request;
  fields.url.value = baseUrl;
  fields.method.value = method;
  fields.status.value = defaultHttpStatuses[method];
  fields.headers.value = '';
  fields.body.value = '';
  requestFieldError('headers');
  requestFieldError('body');
  resetRoutes([{ path: route.startsWith('//') ? baseUrl + route : route, weight: 100 }]);
  return true;
}

export function setCollectionLoad(selection) {
  if (running) return false;
  restoreBeforeDemo();
  collectionLoad = selection;
  updateForm();
  return true;
}

export function formatMethodMix(weights) {
  const entries = Object.entries(weights);
  const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
  const format = new Intl.NumberFormat(undefined, { style: 'percent', maximumSignificantDigits: 4 });
  return entries.map(([method, weight]) => method + ' ' + format.format(weight / total)).join(' · ');
}

function setControlsDisabled(disabled) {
  const skip = new Set(['cancel']);
  for (const element of form.querySelectorAll('input, select, textarea, button')) {
    if (skip.has(element.id) || element.getAttribute('data-keep') === 'cancel') continue;
    element.disabled = disabled;
  }
  demoButton.disabled = disabled;
  for (const button of routeList.querySelectorAll('[data-remove]')) button.disabled = disabled;
}

function setLoader(mode) {
  const canceling = mode === 'canceling';
  byId('loader-title').textContent = canceling ? 'Canceling run' : 'Test is running';
  byId('loader-detail').textContent = canceling
    ? 'Stopping the test. This page stays locked until the runner is free.'
    : 'Configuration stays locked until it finishes or you cancel.';
  const cancel = byId('cancel');
  cancel.disabled = canceling;
  cancel.textContent = canceling ? 'Canceling…' : 'Cancel run';
}

function setRunning(active) {
  running = active;
  form.classList.toggle('form-locked', active);
  byId('run').classList.toggle('is-running', active);
  byId('run-label').textContent = active ? 'Running…' : 'Run test';
  byId('page-loader').hidden = !active;
  if (active) {
    setLoader('running');
    setControlsDisabled(true);
    byId('run').disabled = true;
  } else {
    setControlsDisabled(false);
    byId('run').disabled = false;
    updateForm();
  }
}

async function waitUntilIdle() {
  const deadline = performance.now() + 20000;
  while (performance.now() < deadline) {
    try {
      const response = await fetch('/api/status');
      if (response.ok && !(await response.json()).busy) return;
    } catch { /* the runner may still be shutting down */ }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

function updateForm() {
  if (running) return;
  const collectionMode = Boolean(collectionLoad);
  const manual = byId('manual-request');
  manual.hidden = collectionMode;
  manual.disabled = collectionMode;
  byId('routes-panel').hidden = collectionMode;
  byId('k6-collection-panel').hidden = !collectionMode;
  byId('status-field').hidden = collectionMode;
  byId('error-rate-label').textContent = collectionMode ? 'Max failed iterations' : 'Max failures';
  fields.status.disabled = collectionMode;
  for (const row of routeList.children) {
    const method = row.querySelector('[data-field="method"]').value;
    const effectiveMethod = method || fields.method.value;
    const status = row.querySelector('[data-field="status"]');
    const body = row.querySelector('[data-field="body"]');
    for (const field of row.querySelectorAll('[data-field]')) field.disabled = collectionMode;
    status.placeholder = method ? defaultHttpStatuses[method] : fields.status.value;
    const acceptsBody = !['GET', 'HEAD'].includes(effectiveMethod);
    body.disabled = collectionMode || !acceptsBody;
    row.querySelector('[data-body-hint]').textContent = acceptsBody ? 'Optional' : 'Unavailable for ' + effectiveMethod;
    body.placeholder = acceptsBody && !method ? 'Uses default body' : fields.body.placeholder;
  }
  if (collectionMode) {
    const { collection, requestIds, methodWeights } = collectionLoad;
    byId('k6-collection-selection').textContent = (collection.info.name || 'Postman collection') +
      ' · ' + requestIds.length + (requestIds.length === 1 ? ' request' : ' requests');
    byId('k6-collection-mode').textContent = methodWeights
      ? 'Target mix · ' + formatMethodMix(methodWeights)
      : 'Each virtual user runs these requests in collection order.';
  }
  const profile = fields.profile.value;
  const timed = ramping.has(profile);
  fields.users.disabled = false;
  fields.duration.disabled = timed;
  fields.duration.min = profile === 'smoke' ? 1 : 5;
  byId('duration-field').hidden = timed;
  byId('timeline').hidden = !timed;
  byId('users-label').textContent = timed ? 'Peak VUs' : 'Virtual users';
  for (const name of ['baseline', 'rampUp', 'hold', 'rampDown']) {
    fields[name].disabled = !timed;
    fields[name].required = timed;
  }
  if (timed && fieldNumber('baseline') > fieldNumber('users')) {
    fields.baseline.value = Math.max(0, Math.floor(Number(fields.users.value) / 4));
  }
  fields.body.disabled = ['GET', 'HEAD'].includes(fields.method.value);
  byId('body-hint').textContent = fields.body.disabled ? 'Unavailable for ' + fields.method.value : 'Optional';
  if (fields.body.disabled) requestFieldError('body');
  setHelp('profile-description', descriptions[profile]);
  setHelp('timeline-summary', timed ? timelineSummary() : '');
  setHelp('route-summary', routeSummary());
  const routeCount = routeList.children.length;
  addRouteButton.disabled = routeCount >= maxRoutes;
  for (const input of routeList.querySelectorAll('[data-field="weight"]')) {
    input.max = 101 - routeCount;
    input.readOnly = routeCount === 1;
  }
  for (const button of routeList.querySelectorAll('[data-remove]')) {
    button.disabled = routeCount === 1;
  }
}

// Reset to the form defaults, including the editable Headers example.
function blank() {
  form.reset();
  requestFieldError('headers');
  requestFieldError('body');
  resetRoutes();
}

function restoreBeforeDemo() {
  if (!beforeDemo) return;
  const { values, collection, routes } = beforeDemo;
  beforeDemo = undefined;
  demoButton.textContent = 'Use demo';
  collectionLoad = collection;
  for (const [field, value] of values) field.value = value;
  requestFieldError('headers');
  requestFieldError('body');
  resetRoutes(routes);
}

function toggleDemo() {
  if (running) return;
  if (beforeDemo) {
    restoreBeforeDemo();
    return;
  }
  beforeDemo = {
    values: [...form.querySelectorAll('input[name], select[name], textarea[name]')].map((field) => [field, field.value]),
    collection: collectionLoad,
    routes: collectRoutes(),
  };
  demoButton.textContent = 'Remove demo';
  collectionLoad = undefined;
  form.reset();
  requestFieldError('headers');
  requestFieldError('body');
  fields.url.value = location.origin;
  fields.users.value = 10;
  fields.duration.value = 15;
  fields.p95.value = 500;
  fields.errorRate.value = 1;
  fields.baseline.value = 2;
  fields.rampUp.value = 4;
  fields.hold.value = 7;
  fields.rampDown.value = 4;
  resetRoutes([
    { path: '/demo/home', weight: 60 },
    { path: '/demo/product', weight: 20 },
    { path: '/demo/blog', weight: 20 },
  ]);
}

function draw() {
  const box = chart.getBoundingClientRect();
  if (!box.width || !box.height) return;
  const scale = window.devicePixelRatio || 1;
  chart.width = Math.round(box.width * scale);
  chart.height = Math.round(box.height * scale);
  const context = chart.getContext('2d');
  context.scale(scale, scale);
  const left = 58;
  const right = box.width - 20;
  const top = 23;
  const bottom = box.height - 27;
  if (right <= left) return;
  const maximum = Math.max(...history.map((item) => item.average), 1);
  const magnitude = 10 ** Math.floor(Math.log10(maximum));
  const ceiling = Math.ceil(maximum / magnitude) * magnitude;
  const range = Math.max(1, history.at(-1)?.time ?? 0);
  const x = (point) => history.length === 1 ? (left + right) / 2 : left + point.time / range * (right - left);
  const y = (point) => bottom - point.average / ceiling * (bottom - top);

  context.font = '11px Consolas, monospace';
  context.lineWidth = 1;
  context.textAlign = 'right';
  context.textBaseline = 'middle';
  if (!history.length) return;
  for (let mark = 0; mark <= 4; mark++) {
    const line = top + (bottom - top) * mark / 4;
    context.strokeStyle = '#edeef7';
    context.beginPath();
    context.moveTo(left, line);
    context.lineTo(right, line);
    context.stroke();
    context.fillStyle = '#626780';
    context.fillText(value(ceiling * (4 - mark) / 4, ' ms'), left - 7, line);
  }
  context.fillStyle = '#626780';
  context.textBaseline = 'top';
  context.textAlign = 'left';
  context.fillText('0 s', left, bottom + 8);
  if (history.length > 1) {
    context.textAlign = 'right';
    context.fillText(value(range, ' s'), right, bottom + 8);
    const first = history[0];
    const last = history.at(-1);
    const fill = context.createLinearGradient(0, top, 0, bottom);
    fill.addColorStop(0, '#7761f644');
    fill.addColorStop(1, '#7761f609');
    context.fillStyle = fill;
    context.beginPath();
    context.moveTo(x(first), bottom);
    for (const point of history) context.lineTo(x(point), y(point));
    context.lineTo(x(last), bottom);
    context.fill();
    context.strokeStyle = '#6a50df';
    context.lineWidth = 2;
    context.beginPath();
    context.moveTo(x(first), y(first));
    for (const point of history.slice(1)) context.lineTo(x(point), y(point));
    context.stroke();
  }
  context.fillStyle = '#654bdb';
  const last = history.at(-1);
  context.beginPath();
  context.arc(x(last), y(last), 4, 0, Math.PI * 2);
  context.fill();
}

function emptyPlot(title, text) {
  const message = byId('plot-message');
  message.hidden = false;
  message.querySelector('strong').textContent = title;
  message.querySelector('span').textContent = text;
}

function clearResults() {
  result = undefined;
  resultSettings = undefined;
  history = [];
  byId('requests').textContent = '—';
  byId('request-rate').textContent = 'Total sent';
  byId('latency').textContent = '—';
  byId('errors').textContent = '—';
  byId('download-pdf').disabled = true;
  byId('open-report').disabled = true;
  byId('run-error').hidden = true;
  byId('thresholds').replaceChildren();
  renderReport();
  draw();
}

function metricLine(label, text) {
  const row = document.createElement('div');
  row.className = 'report-meta-row';
  const name = document.createElement('span');
  name.textContent = label;
  const strong = document.createElement('strong');
  strong.textContent = text;
  row.append(name, strong);
  return row;
}

const issueDetails = byId('issue-details');
const issueTitle = byId('issue-details-title');
const issueList = byId('issue-details-list');

export function showIssueDetails(title, issues) {
  const messages = (Array.isArray(issues) ? issues : [issues]).filter(Boolean);
  if (!messages.length) return;
  issueTitle.textContent = title || 'Failure details';
  issueList.replaceChildren(...messages.map((issue) => {
    const item = document.createElement('li');
    item.className = 'field-error';
    item.textContent = issue;
    return item;
  }));
  if (!issueDetails.open) issueDetails.showModal();
}

function closeIssueDetails() {
  if (issueDetails.open) issueDetails.close();
}

byId('close-issue-details').addEventListener('click', closeIssueDetails);
byId('done-issue-details').addEventListener('click', closeIssueDetails);

function formatDuration(ms) {
  if (!Number.isFinite(ms)) return '–';
  if (ms < 1000) return Math.round(ms) + ' ms';
  return (ms / 1000).toFixed(ms < 10000 ? 2 : 1) + ' s';
}

function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '–';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(bytes < 10 * 1024 ? 2 : 1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
}

function reportRow(name, outcome, reason) {
  const row = document.createElement('div');
  row.className = 'report-row';
  const main = document.createElement('div');
  main.className = 'report-main';
  const title = document.createElement('span');
  title.textContent = name;
  main.append(title);
  if (Number.isFinite(outcome.passes) || Number.isFinite(outcome.fails)) {
    const counts = document.createElement('span');
    counts.className = 'counts';
    counts.textContent = (outcome.passes ?? 0) + ' pass · ' + (outcome.fails ?? 0) + ' fail';
    main.append(counts);
  }
  const badge = document.createElement('span');
  badge.className = 'badge ' + outcome.tone;
  badge.textContent = outcome.label;
  row.append(main, badge);
  if (reason) {
    const messages = Array.isArray(reason) ? reason : [reason];
    if (outcome.tone === 'failed' || outcome.tone === 'idle') {
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'request-drawer-trigger collection-issue-trigger';
      open.setAttribute('aria-haspopup', 'dialog');
      open.setAttribute('aria-controls', 'issue-details');
      open.textContent = 'View details';
      open.addEventListener('click', () => showIssueDetails(name, messages));
      row.append(open);
    } else {
      const detail = document.createElement('div');
      detail.className = 'reason';
      detail.textContent = messages.join('\n');
      row.append(detail);
    }
  }
  return row;
}

function primaryHttpStatus(outcomes = []) {
  const failed = [...outcomes].reverse().find((item) => !item.passed);
  if (failed) return failed.status ?? null;
  return outcomes.at(-1)?.status ?? null;
}

function vuRequestTable(user, byStep, byScenario) {
  const wrap = document.createElement('div');
  wrap.className = 'collection-table vu-table';
  const table = document.createElement('table');
  table.setAttribute('aria-label', 'VU ' + user.vu + ' request results');
  const head = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const label of ['Method', 'Request and route', 'HTTP', 'Time', 'Size', 'Result']) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = label;
    headRow.append(th);
  }
  head.append(headRow);
  const body = document.createElement('tbody');
  for (const request of user.requests) {
    const meta = byStep.get(request.step) ?? byScenario.get(request.scenario);
    const method = meta?.method ?? '–';
    const name = meta?.name ?? (meta?.path ? meta.path : request.step);
    const title = method !== '–' ? method + ' ' + name : name;
    const failed = request.fails > 0;
    const outcome = failed
      ? { label: 'Failed', tone: 'failed' }
      : { label: 'Passed', tone: 'passed' };
    const messages = failed ? request.outcomes.map(({ status, count }) => {
      const label = status ? 'HTTP ' + status : 'No HTTP response';
      return label + ' × ' + count;
    }) : [];

    const tr = document.createElement('tr');
    const description = document.createElement('td');
    const strong = document.createElement('strong');
    strong.textContent = name;
    description.append(strong);
    if (meta?.path) {
      const route = document.createElement('code');
      route.textContent = meta.path;
      description.append(route);
    }
    if (meta?.origin) {
      const origin = document.createElement('small');
      origin.textContent = meta.origin;
      description.append(origin);
    }

    const http = document.createElement('td');
    http.textContent = primaryHttpStatus(request.outcomes) ?? '–';
    const time = document.createElement('td');
    time.className = 'collection-metric';
    time.textContent = formatDuration(request.responseTime);
    const size = document.createElement('td');
    size.className = 'collection-metric';
    size.textContent = formatSize(request.responseSize);
    const result = document.createElement('td');
    const badge = document.createElement('span');
    badge.className = 'badge ' + outcome.tone;
    badge.textContent = outcome.label;
    result.append(badge);
    if (request.passes + request.fails > 1) {
      const counts = document.createElement('small');
      counts.textContent = request.passes + ' pass · ' + request.fails + ' fail';
      result.append(counts);
    }
    if (messages.length) {
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'request-drawer-trigger collection-issue-trigger';
      open.setAttribute('aria-haspopup', 'dialog');
      open.setAttribute('aria-controls', 'issue-details');
      open.textContent = 'View details';
      open.addEventListener('click', () => showIssueDetails(title, messages));
      result.append(open);
    }
    const methodCell = document.createElement('td');
    methodCell.textContent = method;
    tr.append(methodCell, description, http, time, size, result);
    body.append(tr);
  }
  table.append(head, body);
  wrap.append(table);
  return wrap;
}

function section(title, nodes) {
  const block = document.createElement('section');
  block.className = 'report-section';
  const heading = document.createElement('h3');
  heading.textContent = title;
  block.append(heading, ...nodes);
  return block;
}

function virtualUserResults(users, { requests, routes }) {
  const byStep = new Map((requests ?? []).map((item) => [item.step, item]));
  const byScenario = new Map((routes ?? []).map((item) => [item.scenario, item]));
  const list = document.createElement('div');
  list.className = 'vu-results';
  const ordered = [...users].sort((a, b) => Number(b.fails > 0) - Number(a.fails > 0) || a.vu - b.vu);
  for (const user of ordered) {
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = `VU ${user.vu} · ${user.passes} passed · ${user.fails} failed`;
    details.append(summary);
    details.addEventListener('toggle', () => {
      if (!details.open || details.childElementCount > 1) return;
      details.append(vuRequestTable(user, byStep, byScenario));
    });
    list.append(details);
  }
  if (!users.length) {
    const note = document.createElement('p');
    note.className = 'report-note';
    note.textContent = 'No virtual users recorded a request outcome.';
    list.append(note);
  }
  return section('Virtual user results', [list]);
}

function renderReport() {
  const content = byId('report-content');
  reportJsonTab.disabled = !result?.report;
  content.replaceChildren();
  if (!result?.report) {
    setReportTab(false);
    reportJsonData.value = '';
    const empty = document.createElement('p');
    empty.className = 'drawer-empty';
    empty.textContent = 'Run a test to see pass, fail, and threshold details here.';
    content.append(empty);
    return;
  }
  const report = result.report;
  const metrics = report.metrics ?? {};
  const checks = collectChecks(report.checks);
  const failures = Array.isArray(report.thresholdFailures) ? report.thresholdFailures : [];
  const statusLabel = result.status === 'passed' ? 'Passed' : result.status === 'failed' ? 'Failed' : 'Run error';

  const overview = document.createElement('div');
  overview.className = 'report-meta';
  overview.append(
    metricLine('Status', statusLabel),
    metricLine('Case', report.case ?? '—'),
    metricLine('Target', result.target ?? '—'),
    metricLine('Profile', result.profile ?? '—'),
    metricLine('Duration', value(report.durationMs / 1000, ' s')),
    metricLine('Scenarios', (report.scenarios ?? []).join(', ') || '—'),
  );
  if (result.requests) overview.append(metricLine('Collection requests', value(result.requests.length)));
  if (Array.isArray(result.skipped) && result.skipped.length) {
    overview.append(metricLine('Skipped requests', value(result.skipped.length)));
  }
  content.append(section('Overview', [overview]));
  if (Array.isArray(result.virtualUsers)) content.append(virtualUserResults(result.virtualUsers, result));

  if (Array.isArray(result.requestIssues) && result.requestIssues.length) {
    const list = document.createElement('div');
    list.className = 'report-list';
    for (const issue of result.requestIssues) {
      list.append(reportRow(issue, { label: 'Failed', tone: 'failed' }, issue));
    }
    content.append(section('Request failures', [list]));
  }

  if (Array.isArray(result.skipped) && result.skipped.length) {
    const list = document.createElement('div');
    list.className = 'report-list';
    for (const item of result.skipped) {
      list.append(reportRow(item.method + ' ' + item.name, { label: 'Skipped', tone: 'idle' }, item.reason));
    }
    content.append(section('Skipped requests', [list]));
  }

  if (failures.length) {
    const list = document.createElement('div');
    list.className = 'report-list';
    for (const item of failures) {
      list.append(reportRow(item, { label: 'Fail', tone: 'failed' },
        'Threshold breached: ' + item));
    }
    content.append(section('Threshold failures', [list]));
  } else {
    const note = document.createElement('p');
    note.className = 'report-note';
    note.textContent = 'No threshold failures recorded.';
    content.append(section('Threshold failures', [note]));
  }

  if (checks.length) {
    const list = document.createElement('div');
    list.className = 'report-list';
    for (const check of checks) {
      const name = check.name || check.path || 'Unnamed check';
      const outcome = checkOutcome(check);
      list.append(reportRow(name, outcome, checkReason(name, outcome)));
    }
    content.append(section('Step checks', [list]));
  } else {
    const note = document.createElement('p');
    note.className = 'report-note';
    note.textContent = 'No step checks were recorded for this run.';
    content.append(section('Step checks', [note]));
  }

  const keyMetrics = document.createElement('div');
  keyMetrics.className = 'report-meta';
  const failedRate = metrics.perf_transaction_failed?.rate;
  const stepFailed = metrics.perf_step_failed?.rate;
  keyMetrics.append(
    metricLine('Requests', value(metrics.http_reqs?.count)),
    metricLine('Request rate', metrics.http_reqs ? value(metrics.http_reqs.rate, ' /s') : '—'),
    metricLine('P95 latency', value(metrics.http_req_duration?.['p(95)'], ' ms')),
    metricLine('Transaction failures', Number.isFinite(failedRate) ? value(failedRate * 100, '%') : '—'),
    metricLine('Step failures', Number.isFinite(stepFailed) ? value(stepFailed * 100, '%') : '—'),
    metricLine('Successful transactions', value(metrics.perf_transaction_successes?.count)),
  );
  content.append(section('Key metrics', [keyMetrics]));
}

function setDrawer(open) {
  const drawer = byId('report-drawer');
  const backdrop = byId('drawer-backdrop');
  if (!open) closeIssueDetails();
  drawer.hidden = false;
  backdrop.hidden = false;
  requestAnimationFrame(() => {
    drawer.classList.toggle('is-open', open);
    backdrop.classList.toggle('is-open', open);
  });
  drawer.setAttribute('aria-hidden', open ? 'false' : 'true');
  document.body.classList.toggle('drawer-open', open);
  if (!open) {
    const hide = () => {
      if (drawer.classList.contains('is-open')) return;
      drawer.hidden = true;
      backdrop.hidden = true;
      drawer.removeEventListener('transitionend', hide);
    };
    drawer.addEventListener('transitionend', hide);
  } else {
    byId('close-report').focus();
  }
}

function threshold(label, outcome) {
  const row = document.createElement('div');
  row.className = 'threshold-row';
  const name = document.createElement('span');
  name.textContent = label;
  const badge = document.createElement('span');
  badge.className = 'badge ' + (outcome === null ? 'idle' : outcome ? 'passed' : 'failed');
  badge.textContent = outcome === null ? 'No samples' : outcome ? 'Pass' : 'Fail';
  row.append(name, badge);
  return row;
}

function revealResults() {
  if (!window.matchMedia('(max-width: 960px)').matches) return;
  document.querySelector('.results')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function show(run, settings) {
  const metrics = run.report.metrics;
  const requests = metrics.http_reqs;
  const latency = metrics.http_req_duration?.['p(95)'];
  const failures = metrics.perf_transaction_failed?.rate;
  const successes = metrics.perf_transaction_successes?.count;
  result = run;
  resultSettings = settings;
  history = run.samples;
  state(run.status === 'passed' ? 'Passed' : run.status === 'failed' ? 'Failed' : 'Run error',
    run.status === 'passed' ? 'passed' : 'failed');
  byId('requests').textContent = value(requests?.count);
  byId('request-rate').textContent = requests ? value(requests.rate, ' req/s') : 'Total sent';
  byId('latency').textContent = value(latency, ' ms');
  byId('errors').textContent = Number.isFinite(failures) ? value(failures * 100, '%') : '—';
  byId('elapsed').textContent = value(run.report.durationMs / 1000, ' s');
  byId('download-pdf').disabled = false;
  byId('open-report').disabled = false;
  byId('plot-message').hidden = history.length > 0;
  if (!history.length) emptyPlot('No latency samples', 'Check the endpoint and review the run status.');
  byId('thresholds').replaceChildren(
    threshold('P95 latency at or below ' + value(settings.p95, ' ms'), Number.isFinite(latency) ? latency <= settings.p95 : null),
    threshold('Failure rate at or below ' + value(settings.errorRate, '%'), Number.isFinite(failures) ? failures <= settings.errorRate / 100 : null),
    threshold(run.requests ? 'At least one successful collection iteration' : 'At least one successful request', (successes ?? 0) > 0),
  );
  const messages = [...(run.requestIssues ?? [])];
  if (run.status === 'error') messages.unshift('k6 did not complete the run. Review the available metrics.');
  if (Array.isArray(run.skipped) && run.skipped.length) {
    messages.push(
      'Skipped ' + run.skipped.length + ' request' + (run.skipped.length === 1 ? '' : 's') +
      ' that k6 cannot transfer:',
      ...run.skipped.map(({ reason }) => reason),
    );
  }
  if (messages.length) errorMessage(messages.join('\n'));
  renderReport();
  draw();
}

function errorMessage(message) {
  const output = byId('run-error');
  output.textContent = message;
  output.hidden = false;
}

function requestFieldError(field, message = '') {
  const input = fields[field];
  const output = byId(field + '-error');
  output.hidden = !message;
  output.textContent = message;
  if (message) {
    input.setAttribute('aria-invalid', 'true');
    if (!requestDetails.open) requestDetails.showModal();
    input.focus();
  } else {
    input.removeAttribute('aria-invalid');
  }
}

function formatElapsed(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hours > 0
    ? hours + ':' + pad(minutes) + ':' + pad(seconds)
    : minutes + ':' + pad(seconds);
}

function updateBusyElapsed() {
  const elapsed = busyStartedAt ? Date.now() - busyStartedAt : 0;
  byId('busy-elapsed').textContent = formatElapsed(elapsed);
  byId('run-detail').textContent = 'Another run has been active for ' + formatElapsed(elapsed);
}

function stopBusyTicker() {
  if (busyTicker) clearInterval(busyTicker);
  busyTicker = undefined;
}

function startBusyTicker(startedAt, busyForMs = 0) {
  stopBusyTicker();
  busyStartedAt = Number(startedAt) || (Date.now() - Math.max(0, Number(busyForMs) || 0));
  updateBusyElapsed();
  busyTicker = setInterval(updateBusyElapsed, 1000);
}

function setBusyPrompt(open, message) {
  const prompt = byId('busy-prompt');
  const backdrop = byId('busy-backdrop');
  if (message) byId('busy-message').textContent = message;
  prompt.hidden = false;
  backdrop.hidden = false;
  requestAnimationFrame(() => {
    prompt.classList.toggle('is-open', open);
    backdrop.classList.toggle('is-open', open);
  });
  document.body.classList.toggle('prompt-open', open);
  if (!open) {
    stopBusyTicker();
    const hide = () => {
      if (prompt.classList.contains('is-open')) return;
      prompt.hidden = true;
      backdrop.hidden = true;
      prompt.removeEventListener('transitionend', hide);
    };
    prompt.addEventListener('transitionend', hide);
  } else {
    byId('busy-ok').focus();
  }
}

function showBusyConflict(payload = {}) {
  const text = payload.message
    || 'This site is already in use. Please wait a few minutes, then try again.';
  state('Busy', 'idle');
  emptyPlot('Runner is busy', 'Another test is using this site right now.');
  errorMessage(text);
  startBusyTicker(payload.startedAt, payload.busyForMs);
  setBusyPrompt(true, text);
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (controller) return;
  const settings = Object.fromEntries(new FormData(form));
  if (settings.headers?.trim() === fields.headers.defaultValue) delete settings.headers;
  for (const key of ['users', 'duration', 'status', 'p95', 'errorRate', 'baseline', 'rampUp', 'hold', 'rampDown']) {
    if (settings[key] !== undefined && settings[key] !== '') settings[key] = Number(settings[key]);
  }
  if (ramping.has(settings.profile)) settings.duration = timelineTotal();
  let detail;
  if (collectionLoad) {
    settings.collectionRun = collectionLoad;
    detail = (collectionLoad.collection.info.name || 'Postman collection') + ' · ' + collectionLoad.requestIds.length + ' requests';
  } else {
    settings.routes = collectRoutes();
    const weightTotal = settings.routes.reduce((sum, route) => sum + route.weight, 0);
    if (!settings.routes.length) {
      errorMessage('Add at least one route.');
      return;
    }
    if (weightTotal !== 100) {
      errorMessage('Route weights must add up to 100%.');
      return;
    }
    if (settings.routes.some((route) => !route.path || !Number.isFinite(route.weight) || route.weight < 1)) {
      errorMessage('Each route needs a path and a weight of at least 1%.');
      return;
    }
    let target;
    try { target = new URL(settings.url); }
    catch {
      errorMessage('Enter an absolute HTTP or HTTPS base URL.');
      return;
    }
    if (!['http:', 'https:'].includes(target.protocol)) {
      errorMessage('Enter an HTTP or HTTPS endpoint.');
      return;
    }
    const methods = [...new Set(settings.routes.map((route) => route.method ?? settings.method))];
    detail = methods.join(', ') + ' ' + target.origin + ' · ' + settings.routes.length + ' routes';
  }
  clearResults();
  emptyPlot('Run in progress', 'Latency samples will appear when the run finishes.');
  state('Running', 'running');
  byId('run-detail').textContent = detail;
  setRunning(true);
  controller = new AbortController();
  const start = performance.now();
  let fieldError;
  let reveal = false;
  const loaderElapsed = byId('loader-elapsed');
  const elapsed = () => {
    const ms = performance.now() - start;
    byId('elapsed').textContent = value(ms / 1000, ' s');
    const formatted = formatElapsed(ms);
    if (loaderElapsed.textContent !== formatted) loaderElapsed.textContent = formatted;
  };
  elapsed();
  const ticker = setInterval(elapsed, 250);
  try {
    const response = await fetch(settings.collectionRun ? '/api/run-collection' : '/api/run', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settings), signal: controller.signal,
    });
    const data = await response.json();
    if (response.status === 409 || data.code === 'busy') {
      showBusyConflict(data);
      return;
    }
    if (response.status === 400 && ['headers', 'body'].includes(data.field)) {
      fieldError = data;
      state('Check request', 'failed');
      emptyPlot('Check request settings', 'Fix the highlighted field and run the test again.');
      return;
    }
    if (!response.ok || !data.report) throw new Error(data.message ?? 'The test did not return a report.');
    show(data, settings);
    reveal = true;
  } catch (error) {
    if (error.name === 'AbortError') {
      setLoader('canceling');
      state('Canceling', 'running');
      byId('run-label').textContent = 'Canceling…';
      await waitUntilIdle();
      state('Canceled', 'idle');
      emptyPlot('Run canceled', 'Start another test when you’re ready.');
      reveal = true;
    } else {
      state('Run error', 'failed');
      emptyPlot('No run data', 'Resolve the error and run the test again.');
      errorMessage(error.message);
      reveal = true;
    }
  } finally {
    clearInterval(ticker);
    controller = undefined;
    setRunning(false);
    if (fieldError) requestFieldError(fieldError.field, fieldError.message);
    else if (reveal) revealResults();
  }
});

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

byId('download-pdf').addEventListener('click', () => {
  if (!result?.report || !resultSettings) return;
  const now = new Date();
  const stamp = now.toISOString().slice(0, 19).replace(/[:T]/g, '-');
  saveBlob(new Blob([buildReportPdf(result, resultSettings, now)], { type: 'application/pdf' }),
    'performance-report-' + stamp + '.pdf');
});
byId('open-report').addEventListener('click', () => {
  renderReport();
  setDrawer(true);
});
const reportTab = byId('report-tab');
const reportJsonTab = byId('report-json-tab');
const reportJsonPanel = byId('report-json-panel');
const reportJsonData = byId('report-json-data');
const reportJsonStatus = byId('report-json-status');
const copyReportJson = byId('copy-report-json');

function setReportTab(showJson) {
  reportTab.setAttribute('aria-selected', String(!showJson));
  reportTab.tabIndex = showJson ? -1 : 0;
  reportJsonTab.setAttribute('aria-selected', String(showJson));
  reportJsonTab.tabIndex = showJson ? 0 : -1;
  byId('report-content').hidden = showJson;
  reportJsonPanel.hidden = !showJson;
  reportJsonStatus.textContent = '';
  if (showJson) reportJsonData.value = JSON.stringify(result, null, 2);
}

reportTab.addEventListener('click', () => setReportTab(false));
reportJsonTab.addEventListener('click', () => setReportTab(true));
byId('report-tabs').addEventListener('keydown', (event) => {
  if (reportJsonTab.disabled) return;
  let nextTab;
  if (event.key === 'Home') nextTab = reportTab;
  if (event.key === 'End') nextTab = reportJsonTab;
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    nextTab = event.target === reportTab ? reportJsonTab : reportTab;
  }
  if (!nextTab) return;
  event.preventDefault();
  setReportTab(nextTab === reportJsonTab);
  nextTab.focus();
});
copyReportJson.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(reportJsonData.value);
  } catch {
    if (reportJsonPanel.hidden || byId('report-drawer').getAttribute('aria-hidden') === 'true') return;
    reportJsonData.focus();
    reportJsonData.select();
    try {
      if (!document.execCommand('copy')) throw new Error('Copy unavailable');
    } catch {
      reportJsonStatus.textContent = 'JSON selected. Use your copy shortcut.';
      return;
    }
    copyReportJson.focus();
  }
  reportJsonStatus.textContent = 'Copied to clipboard.';
});
byId('close-report').addEventListener('click', () => setDrawer(false));
byId('drawer-backdrop').addEventListener('click', () => setDrawer(false));
byId('busy-ok').addEventListener('click', () => setBusyPrompt(false));
byId('busy-backdrop').addEventListener('click', () => setBusyPrompt(false));
byId('open-request-details').addEventListener('click', () => requestDetails.showModal());
byId('close-request-details').addEventListener('click', () => requestDetails.close());
byId('done-request-details').addEventListener('click', () => requestDetails.close());
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (byId('busy-prompt').classList.contains('is-open')) {
    setBusyPrompt(false);
    return;
  }
  if (byId('report-drawer').classList.contains('is-open')) setDrawer(false);
});
byId('cancel').addEventListener('click', () => {
  if (!controller || byId('cancel').disabled) return;
  setLoader('canceling');
  state('Canceling', 'running');
  byId('run-label').textContent = 'Canceling…';
  controller.abort();
});
demoButton.addEventListener('click', toggleDemo);
byId('clear-k6-collection').addEventListener('click', () => setCollectionLoad(undefined));
const testTypes = byId('test-types');
byId('open-test-types').addEventListener('click', () => testTypes.showModal());
byId('close-test-types').addEventListener('click', () => testTypes.close());
addRouteButton.addEventListener('click', () => {
  if (running || routeList.children.length >= maxRoutes) return;
  const weightInput = addRoute({ path: '', weight: Math.round(100 / (routeList.children.length + 1)) });
  rebalanceRouteWeights(weightInput);
  updateForm();
});
fields.profile.addEventListener('change', updateForm);
fields.method.addEventListener('change', () => {
  fields.status.value = defaultHttpStatuses[fields.method.value];
  updateForm();
});
fields.status.addEventListener('input', updateForm);
for (const name of ['headers', 'body']) {
  fields[name].addEventListener('input', () => requestFieldError(name));
}
for (const name of ['users', 'baseline', 'rampUp', 'hold', 'rampDown']) {
  fields[name].addEventListener('input', updateForm);
}
new ResizeObserver(draw).observe(chart);
blank();
