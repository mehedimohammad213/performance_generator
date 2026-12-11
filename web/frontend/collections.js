import { allocate, canSetCollectionTarget, formatMethodMix, setCollectionLoad, setCollectionTarget, showIssueDetails } from './app.js';

const byId = (id) => document.getElementById(id);
const file = byId('collection-file');
const environmentFile = byId('collection-environment');
const options = byId('method-options');
const tbody = byId('collection-rows');
const button = byId('collection-run');
const k6Button = byId('collection-k6');
const weighted = byId('collection-weighted');
const weightSettings = byId('collection-weight-settings');
const weightFields = byId('collection-weights');
const weightSummary = byId('collection-weight-summary');
const selectMatching = byId('select-matching');
const progress = byId('collection-progress');
const meter = byId('collection-meter');
const status = byId('collection-status');
const drawer = byId('collection-drawer');
const excluded = new Set();
const visibleRows = new Map();
const weightValues = new Map();
let collection;
let environment;
let requests = [];
let matches = [];
let running = false;
let results = new Map();
let runStatus;
let previewRevision = 0;
let targetId;

byId('open-collection').addEventListener('click', () => drawer.showModal());
byId('close-collection').addEventListener('click', () => drawer.close());
if (['#collection-drawer', '#collection-card'].includes(location.hash)) drawer.showModal();

function showError(message = '') {
  const output = byId('collection-error');
  output.textContent = message;
  output.hidden = !message;
}

function element(tag, value) {
  const node = document.createElement(tag);
  if (value != null) node.textContent = value;
  return node;
}

function checkedMethods() {
  return [...options.querySelectorAll('input:checked')].map((input) => input.value);
}

function selectedRequests() {
  return matches.filter(({ id }) => !excluded.has(id));
}

function k6Selection() {
  return matches.length ? selectedRequests() : requests;
}

function readMethodWeights() {
  const inputs = [...weightFields.querySelectorAll('input')];
  if (inputs.every((input) => input.validity.valid) &&
      inputs.reduce((total, input) => total + input.valueAsNumber, 0) === 100) {
    return Object.fromEntries(inputs.map((input) => [input.name, input.valueAsNumber]));
  }
}

function applyMethodPercentages(inputs, percentages) {
  inputs.forEach((input, index) => {
    input.value = percentages[index];
    weightValues.set(input.name, percentages[index]);
  });
}

function updateK6Selection() {
  const selection = k6Selection();
  weightSettings.hidden = !weighted.checked;
  if (weighted.checked) {
    const methods = [...new Set(selection.map(({ method }) => method))];
    const max = 101 - methods.length;
    const currentMethods = [...weightFields.querySelectorAll('input')].map((input) => input.name);
    if (methods.length !== currentMethods.length || methods.some((method, index) => method !== currentMethods[index])) {
      const inputs = [];
      weightFields.replaceChildren(...(max >= 1 ? methods : []).map((method) => {
        const label = element('label', method + ' %');
        const input = element('input');
        input.type = 'number';
        input.name = method;
        input.min = 1;
        input.max = max;
        input.required = true;
        input.readOnly = methods.length === 1;
        input.setAttribute('aria-label', method + ' traffic percentage');
        input.setAttribute('aria-describedby', 'collection-weight-help');
        label.append(input);
        inputs.push(input);
        return label;
      }));
      if (inputs.length) {
        const known = methods.map((method) => weightValues.get(method)).filter(Number.isFinite);
        const average = known.length ? known.reduce((sum, value) => sum + value, 0) / known.length : 1;
        applyMethodPercentages(inputs, allocate(100, methods.map((method) => weightValues.get(method) ?? average)));
      }
    }
    const weights = readMethodWeights();
    weightSummary.textContent = weights ? 'Target mix · ' + formatMethodMix(weights)
      : max < 1 ? 'Select at most 100 methods to split traffic.'
      : methods.length ? 'Enter a whole number from 1 to ' + max + '.'
      : 'Select requests to split traffic.';
    k6Button.disabled = running || !weights;
  } else {
    k6Button.disabled = running || !selection.length;
  }
  k6Button.textContent = matches.length ? 'Use ' + selection.length + ' in k6' : 'Use all in k6';
}

function updateSelection() {
  const count = selectedRequests().length;
  const matching = matches.length;
  byId('selection-summary').textContent = matching
    ? matching + ' of ' + requests.length + ' match · ' + count + ' selected'
    : requests.length + ' requests loaded · Select methods to run';
  button.disabled = running || !count;
  button.textContent = running ? 'Running…' : count
    ? 'Run ' + count + (count === 1 ? ' request' : ' requests') : 'Run selected requests';
  updateK6Selection();
  selectMatching.disabled = running || !matching;
  selectMatching.checked = matching > 0 && count === matching;
  selectMatching.indeterminate = count > 0 && count < matching;
  for (const [id, { checkbox, selectable }] of visibleRows) {
    checkbox.checked = selectable && !excluded.has(id);
    checkbox.disabled = running || !selectable;
  }
}

function fillTarget(request) {
  if (!setCollectionTarget(request)) return;
  targetId = request.id;
  byId('collection-target').textContent = 'k6 target set to ' + request.method + ' ' + request.baseUrl + request.route;
}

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

function updateResults() {
  for (const [id, cells] of visibleRows) {
    const row = results.get(id);
    const state = row?.failed || row?.issues.length ? 'Failed'
      : row?.executions ? row.passed ? 'Passed' : 'No assertions'
      : row ? runStatus === 'running' ? 'Pending' : 'Skipped' : '–';
    const key = JSON.stringify([state, row]);
    if (cells.key === key) continue;
    cells.key = key;
    cells.http.textContent = row?.httpStatus ?? '–';
    cells.time.textContent = formatDuration(row?.responseTime);
    cells.size.textContent = formatSize(row?.responseSize);
    const badge = element('span', state);
    badge.className = 'badge ' + (state === 'Failed' ? 'failed' : state === 'Passed' ? 'passed' : 'idle');
    cells.result.replaceChildren(badge);
    if (row?.executions > 1) {
      cells.result.append(element('small', row.executions + ' executions · latest response'));
    }
    if (row?.issues.length) {
      const request = requests.find((item) => item.id === id);
      const open = element('button', 'View details');
      open.type = 'button';
      open.className = 'request-drawer-trigger collection-issue-trigger';
      open.setAttribute('aria-haspopup', 'dialog');
      open.setAttribute('aria-controls', 'issue-details');
      open.addEventListener('click', () => showIssueDetails(
        request ? request.method + ' ' + request.name : 'Request',
        row.issues,
      ));
      cells.result.append(open);
    }
  }
}

function renderRequests() {
  const methods = checkedMethods();
  matches = requests.filter(({ method }) => methods.includes(method));
  visibleRows.clear();
  const rows = (methods.length ? matches : requests).map((request) => {
    const { id, method, name, endpoint, baseUrl, route } = request;
    const tr = element('tr');
    const checkbox = element('input');
    checkbox.type = 'checkbox';
    checkbox.setAttribute('aria-label', 'Include ' + method + ' ' + name);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) excluded.delete(id);
      else excluded.add(id);
      updateSelection();
    });
    const selection = element('td');
    selection.append(checkbox);
    const description = element('td');
    description.append(element('strong', name), element('code', route ?? endpoint));
    if (baseUrl) description.append(element('small', baseUrl));
    if (canSetCollectionTarget(request)) {
      const fill = element('button', 'Use in k6');
      fill.type = 'button';
      fill.className = 'text-button collection-use';
      fill.setAttribute('aria-label', 'Use ' + method + ' ' + name + ' in k6');
      fill.addEventListener('click', () => fillTarget(request));
      description.append(fill);
    }
    const http = element('td');
    const time = element('td');
    time.className = 'collection-metric';
    const size = element('td');
    size.className = 'collection-metric';
    const result = element('td');
    tr.append(selection, element('td', method), description, http, time, size, result);
    visibleRows.set(id, { checkbox, http, time, size, result, selectable: methods.length > 0 });
    return tr;
  });
  tbody.replaceChildren(...rows);
  if (!rows.length) {
    const row = tbody.insertRow();
    const cell = row.insertCell();
    cell.colSpan = 7;
    cell.textContent = 'Select an HTTP method to show its requests.';
  }
  updateSelection();
  updateResults();
}

async function readJson(input, label) {
  const source = input.files[0];
  if (!source) return undefined;
  if (source.size > 5 * 1024 * 1024) throw new Error(label + ' exceeds 5 MB.');
  try { return JSON.parse(await source.text()); }
  catch { throw new Error(label + ' must be a valid JSON export.'); }
}

async function loadPreview(newCollection) {
  const revision = ++previewRevision;
  const selectedMethods = newCollection ? [] : checkedMethods();
  showError();
  collection = undefined;
  if (newCollection) {
    excluded.clear();
    weightValues.clear();
    weightFields.replaceChildren();
    weighted.checked = false;
    targetId = undefined;
  }
  results.clear();
  progress.hidden = true;
  byId('collection-methods').hidden = true;
  byId('collection-requests').hidden = true;
  const empty = byId('collection-empty');
  empty.hidden = false;
  empty.textContent = 'Choose a Postman collection JSON export to load its URLs and routes.';
  if (!file.files[0]) return;
  empty.textContent = 'Loading request URLs and routes…';
  try {
    const [input, settings] = await Promise.all([readJson(file, 'Collection'), readJson(environmentFile, 'Environment')]);
    if (revision !== previewRevision) return;
    const preview = await getJson('/api/collection-preview', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ collection: input, environment: settings }),
    });
    if (revision !== previewRevision) return;
    requests = preview.requests;
    collection = input;
    environment = settings;
  } catch (error) {
    if (revision === previewRevision) {
      empty.hidden = true;
      showError(error.message);
    }
    return;
  }

  const methods = [...new Set(requests.map(({ method }) => method))];
  options.replaceChildren(...methods.map((method) => {
    const label = element('label');
    const input = element('input');
    input.type = 'checkbox';
    input.value = method;
    input.checked = selectedMethods.includes(method);
    label.append(input, method);
    return label;
  }));
  byId('collection-methods').hidden = false;
  byId('collection-requests').hidden = false;
  empty.hidden = true;
  const supported = requests.filter(canSetCollectionTarget);
  const target = supported.find(({ id }) => id === targetId) ?? supported[0];
  byId('collection-target').textContent = target ? '' :
    'A resolved HTTP URL and a supported method are needed to fill the k6 fields.';
  if (target) fillTarget(target);
  renderRequests();
}

file.addEventListener('change', () => loadPreview(true));
environmentFile.addEventListener('change', () => loadPreview(false));

options.addEventListener('change', renderRequests);
weighted.addEventListener('change', updateK6Selection);
weightFields.addEventListener('input', (event) => {
  const edited = event.target;
  if (!edited.readOnly && edited.validity.valid) {
    const others = [...weightFields.querySelectorAll('input')].filter((input) => input !== edited);
    weightValues.set(edited.name, edited.valueAsNumber);
    applyMethodPercentages(others, allocate(100 - edited.valueAsNumber,
      others.map((input) => weightValues.get(input.name))));
  }
  updateK6Selection();
});
selectMatching.addEventListener('change', () => {
  for (const { id } of matches) {
    if (selectMatching.checked) excluded.delete(id);
    else excluded.add(id);
  }
  updateSelection();
});

k6Button.addEventListener('click', () => {
  if (!collection || k6Button.disabled) return;
  const requestIds = k6Selection().map(({ id }) => id);
  const methodWeights = weighted.checked ? readMethodWeights() : undefined;
  if (setCollectionLoad({ collection, environment, requestIds, methodWeights })) {
    drawer.close();
    byId('profile').focus();
  }
});

async function getJson(url, init) {
  const response = await fetch(url, init);
  const data = await response.json();
  if (!response.ok) throw new Error(data.message || 'The runner could not complete the request.');
  return data;
}

button.addEventListener('click', async () => {
  const requestIds = selectedRequests().map(({ id }) => id);
  if (running || !collection || !requestIds.length) return;
  showError();
  running = true;
  results = new Map(requestIds.map((id) => [id, { executions: 0, issues: [] }]));
  runStatus = 'running';
  byId('collection-settings').disabled = true;
  meter.max = requestIds.length;
  meter.value = 0;
  progress.hidden = false;
  status.textContent = 'Starting run…';
  updateSelection();
  updateResults();
  let runId;
  try {
    ({ runId } = await getJson('/api/test-runs', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ collection, environment, methods: checkedMethods(), requestIds }),
    }));
    let run;
    do {
      run = await getJson('/api/test-runs/' + runId);
      runStatus = run.status;
      results = new Map(run.results.map((row) => [row.id, row]));
      const executed = run.results.filter((row) => row.executions > 0).length;
      const failed = run.results.filter((row) => row.failed || row.issues.length).length;
      const passed = run.results.filter((row) => row.executions && row.passed && !row.failed && !row.issues.length).length;
      const unchecked = run.results.filter((row) => row.executions && !row.passed && !row.failed && !row.issues.length).length;
      meter.value = executed;
      status.textContent = executed + ' of ' + requestIds.length + ' executed · ' + passed + ' passed · ' +
        failed + ' failed · ' + unchecked + ' without assertions' +
        (runStatus === 'running' ? '' : ' · ' + (requestIds.length - executed) + ' skipped');
      updateResults();
      if (runStatus === 'running') await new Promise((resolve) => setTimeout(resolve, 1000));
    } while (runStatus === 'running');
    if (run.issues.length) showError(run.issues.join('\n'));
  } catch (error) {
    if (!runId) results.clear();
    progress.hidden = true;
    showError(error.message);
    updateResults();
  } finally {
    running = false;
    byId('collection-settings').disabled = false;
    updateSelection();
  }
});
