const byId = (id) => document.getElementById(id);
const form = byId('test-form');
const fields = form.elements;
const chart = byId('chart');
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

function updateForm() {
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
}

function demo() {
  form.reset();
  fields.url.value = location.origin + '/demo/health';
  fields.users.value = 10;
  fields.baseline.value = 2;
  fields.rampUp.value = 4;
  fields.hold.value = 7;
  fields.rampDown.value = 4;
  updateForm();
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

function emptyPlot(title, text) {
  const message = byId('plot-message');
  message.hidden = false;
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
  const target = new URL(settings.url);
  if (!['http:', 'https:'].includes(target.protocol)) {
    errorMessage('Enter an HTTP or HTTPS endpoint.');
    return;
  }
  clearResults();
  emptyPlot('Run in progress', 'Latency samples will appear when the run finishes.');
  state('Running', 'running');
  byId('run-detail').textContent = settings.method + ' ' + target.origin + target.pathname;
  byId('run').disabled = true;
  byId('example').disabled = true;
  byId('cancel').hidden = false;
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
    byId('run').disabled = false;
    byId('example').disabled = false;
    byId('cancel').hidden = true;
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
byId('example').addEventListener('click', demo);
fields.profile.addEventListener('change', updateForm);
fields.method.addEventListener('change', updateForm);
for (const name of ['users', 'baseline', 'rampUp', 'hold', 'rampDown']) {
  fields[name].addEventListener('input', updateForm);
}
new ResizeObserver(draw).observe(chart);
demo();
