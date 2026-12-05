const byId = (id) => document.getElementById(id);
const form = byId('test-form');
const fields = form.elements;
const chart = byId('chart');
const routeList = byId('route-list');
const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const ramping = new Set(['stress', 'spike', 'breakpoint']);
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
let history = [];
let routeSeq = 0;
let running = false;

function state(text, name) {
  const badge = byId('run-status');
  badge.textContent = text;
  badge.className = 'badge ' + name;
}

function value(number, unit = '') {
  return Number.isFinite(number) ? numberFormat.format(number) + unit : '—';
}

function timelineTotal() {
  return Number(fields.rampUp.value) + Number(fields.hold.value) + Number(fields.rampDown.value);
}

function timelineSummary() {
  const profile = fields.profile.value;
  const baseline = Number(fields.baseline.value);
  const peak = Number(fields.users.value);
  const rampUp = Number(fields.rampUp.value);
  const hold = Number(fields.hold.value);
  const rampDown = Number(fields.rampDown.value);
  const total = timelineTotal();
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
  return [...routeList.querySelectorAll('.route-row')].map((row) => ({
    path: row.querySelector('[data-field="path"]').value.trim(),
    weight: Number(row.querySelector('[data-field="weight"]').value),
  }));
}

function routeSummary() {
  const routes = collectRoutes();
  const users = Number(fields.users.value);
  const totalWeight = routes.reduce((sum, route) => sum + (Number.isFinite(route.weight) ? route.weight : 0), 0);
  if (!routes.length) return 'Add at least one route.';
  if (totalWeight !== 100) return `Weights total ${totalWeight}%. Adjust them to 100%.`;
  if (!Number.isFinite(users) || users < 1) return '';
  const shares = allocate(users, routes.map((route) => route.weight));
  return routes.map((route, index) => `${route.path || '/'} → ${shares[index]} VU (${route.weight}%)`).join(' · ');
}

function allocate(total, weights) {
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

function addRoute(path = '/', weight = 100) {
  const id = ++routeSeq;
  const row = document.createElement('div');
  row.className = 'route-row';
  row.dataset.id = String(id);
  row.innerHTML = `
    <div>
      <label for="route-path-${id}">Path</label>
      <input id="route-path-${id}" data-field="path" type="text" value="${path}" placeholder="/home" required>
    </div>
    <div>
      <label for="route-weight-${id}">Weight %</label>
      <input id="route-weight-${id}" data-field="weight" type="number" value="${weight}" min="1" max="100" required>
    </div>
    <button class="secondary" type="button" data-remove aria-label="Remove route">×</button>
  `;
  row.querySelector('[data-remove]').addEventListener('click', () => {
    if (routeList.children.length <= 1) return;
    row.remove();
    updateForm();
  });
  for (const input of row.querySelectorAll('input')) input.addEventListener('input', updateForm);
  routeList.append(row);
  updateForm();
}

function resetRoutes(entries) {
  routeList.replaceChildren();
  for (const entry of entries) addRoute(entry.path, entry.weight);
}

function setControlsDisabled(disabled) {
  const skip = new Set(['cancel']);
  for (const element of form.querySelectorAll('input, select, textarea, button')) {
    if (skip.has(element.id) || element.getAttribute('data-keep') === 'cancel') continue;
    element.disabled = disabled;
  }
  byId('example').disabled = disabled;
  byId('add-route').disabled = disabled;
  for (const button of routeList.querySelectorAll('[data-remove]')) button.disabled = disabled;
}

function setRunning(active) {
  running = active;
  form.classList.toggle('form-locked', active);
  byId('run').classList.toggle('is-loading', active);
  byId('run-label').textContent = active ? 'Running…' : 'Run test';
  byId('loading-note').hidden = !active;
  byId('cancel').hidden = !active;
  byId('plot-message').classList.toggle('is-loading', active);
  if (active) {
    setControlsDisabled(true);
    byId('cancel').disabled = false;
    byId('run').disabled = true;
  } else {
    setControlsDisabled(false);
    byId('run').disabled = false;
    updateForm();
  }
}

function updateForm() {
  if (running) return;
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
  if (timed && Number(fields.baseline.value) > Number(fields.users.value)) {
    fields.baseline.value = Math.max(0, Math.floor(Number(fields.users.value) / 4));
  }
  fields.body.disabled = ['GET', 'HEAD'].includes(fields.method.value);
  byId('profile-description').textContent = descriptions[profile];
  byId('timeline-summary').textContent = timed ? timelineSummary() : '';
  byId('route-summary').textContent = routeSummary();
  for (const button of routeList.querySelectorAll('[data-remove]')) {
    button.disabled = routeList.children.length <= 1;
  }
}

function demo() {
  form.reset();
  fields.url.value = location.origin;
  fields.users.value = 10;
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
  for (let mark = 0; mark <= 4; mark++) {
    const line = top + (bottom - top) * mark / 4;
    context.strokeStyle = '#edeef7';
    context.beginPath();
    context.moveTo(left, line);
    context.lineTo(right, line);
    context.stroke();
    if (history.length) {
      context.fillStyle = '#626780';
      context.fillText(value(ceiling * (4 - mark) / 4, ' ms'), left - 7, line);
    }
  }
  if (!history.length) return;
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

function emptyPlot(title, text, loading = false) {
  const message = byId('plot-message');
  message.hidden = false;
  message.classList.toggle('is-loading', loading);
  message.querySelector('strong').textContent = title;
  message.querySelector('span').textContent = text;
}

function clearResults() {
  result = undefined;
  history = [];
  byId('requests').textContent = '—';
  byId('request-rate').textContent = 'Total sent';
  byId('latency').textContent = '—';
  byId('errors').textContent = '—';
  byId('download').disabled = true;
  byId('run-error').hidden = true;
  byId('thresholds').replaceChildren();
  draw();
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

function show(run, settings) {
  const metrics = run.report.metrics;
  const requests = metrics.http_reqs;
  const latency = metrics.http_req_duration?.['p(95)'];
  const failures = metrics.perf_transaction_failed?.rate;
  const successes = metrics.perf_transaction_successes?.count;
  result = run;
  history = run.samples;
  state(run.status === 'passed' ? 'Passed' : run.status === 'failed' ? 'Failed' : 'Run error',
    run.status === 'passed' ? 'passed' : 'failed');
  byId('requests').textContent = value(requests?.count);
  byId('request-rate').textContent = requests ? value(requests.rate, ' req/s') : 'Total sent';
  byId('latency').textContent = value(latency, ' ms');
  byId('errors').textContent = Number.isFinite(failures) ? value(failures * 100, '%') : '—';
  byId('elapsed').textContent = value(run.report.durationMs / 1000, ' s');
  byId('download').disabled = false;
  byId('plot-message').hidden = history.length > 0;
  if (!history.length) emptyPlot('No latency samples', 'Check the endpoint and review the run status.');
  byId('thresholds').replaceChildren(
    threshold('P95 latency at or below ' + value(settings.p95, ' ms'), Number.isFinite(latency) ? latency <= settings.p95 : null),
    threshold('Failure rate at or below ' + value(settings.errorRate, '%'), Number.isFinite(failures) ? failures <= settings.errorRate / 100 : null),
    threshold('At least one successful request', (successes ?? 0) > 0),
  );
  if (run.status === 'error') errorMessage('k6 did not complete the run. Review the available metrics.');
  draw();
}

function errorMessage(message) {
  const output = byId('run-error');
  output.textContent = message;
  output.hidden = false;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (controller) return;
  const settings = Object.fromEntries(new FormData(form));
  for (const key of ['users', 'duration', 'status', 'p95', 'errorRate', 'baseline', 'rampUp', 'hold', 'rampDown']) {
    if (settings[key] !== undefined && settings[key] !== '') settings[key] = Number(settings[key]);
  }
  if (ramping.has(settings.profile)) settings.duration = timelineTotal();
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
  try {
    target = new URL(settings.url);
  } catch {
    errorMessage('Enter an absolute HTTP or HTTPS base URL.');
    return;
  }
  if (!['http:', 'https:'].includes(target.protocol)) {
    errorMessage('Enter an HTTP or HTTPS endpoint.');
    return;
  }
  clearResults();
  emptyPlot('Run in progress', 'Latency samples will appear when the run finishes.', true);
  state('Running', 'running');
  byId('run-detail').textContent = settings.method + ' ' + target.origin + ' · ' + settings.routes.length + ' routes';
  setRunning(true);
  controller = new AbortController();
  const start = performance.now();
  const elapsed = () => { byId('elapsed').textContent = value((performance.now() - start) / 1000, ' s'); };
  elapsed();
  const ticker = setInterval(elapsed, 250);
  try {
    const response = await fetch('/api/run', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settings), signal: controller.signal,
    });
    const data = await response.json();
    if (!response.ok || !data.report) throw new Error(data.message ?? 'The test did not return a report.');
    show(data, settings);
  } catch (error) {
    if (error.name === 'AbortError') {
      state('Canceled', 'idle');
      emptyPlot('Run canceled', 'Start another test when you’re ready.');
    } else {
      state('Run error', 'failed');
      emptyPlot('No run data', 'Resolve the error and run the test again.');
      errorMessage(error.message);
    }
  } finally {
    clearInterval(ticker);
    controller = undefined;
    setRunning(false);
  }
});

byId('download').addEventListener('click', () => {
  if (!result) return;
  const blob = new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'k6-run.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
byId('cancel').addEventListener('click', () => controller?.abort());
byId('example').addEventListener('click', () => { if (!running) demo(); });
byId('add-route').addEventListener('click', () => {
  if (running) return;
  const routes = collectRoutes();
  const used = routes.reduce((sum, route) => sum + (Number.isFinite(route.weight) ? route.weight : 0), 0);
  addRoute('/', Math.max(1, Math.min(100, Math.max(0, 100 - used) || 10)));
});
fields.profile.addEventListener('change', updateForm);
fields.method.addEventListener('change', updateForm);
for (const name of ['users', 'baseline', 'rampUp', 'hold', 'rampDown']) {
  fields[name].addEventListener('input', updateForm);
}
new ResizeObserver(draw).observe(chart);
demo();
