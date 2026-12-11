import postman from 'postman-collection';

const { Property, Request, VariableScope } = postman;

export function collectionEnvironment(environment) {
  if (environment != null && !Array.isArray(environment.values)) {
    throw new Error('Choose a Postman environment JSON export.');
  }
  return environment;
}

export function previewCollection({ collection, environment }) {
  const { entries } = planCollection(collection);
  const scopes = variableScopes(collection, environment);
  return { requests: entries.map(({ item, row }) => {
    const { endpoint, url } = resolveRequest(item, scopes);
    if (!url) return { ...row, endpoint: endpoint || row.endpoint };
    return { ...row, endpoint, baseUrl: url.origin, route: url.pathname + url.search };
  }) };
}

function variableScopes(collection, environment) {
  return [
    new VariableScope(collectionEnvironment(environment) ?? {}).values,
    new VariableScope({ values: collection.variable }).values,
  ];
}

function resolveRequest(item, scopes) {
  const request = new Request(typeof item.request === 'string' ? { url: item.request } : item.request);
  const endpoint = Property.replaceSubstitutions(request.url?.toString(), scopes);
  if (endpoint && !/{{.*?}}/.test(endpoint) && URL.canParse(endpoint)) {
    const url = new URL(endpoint);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) {
      return { request, endpoint, url };
    }
  }
  return { request, endpoint };
}

function setHeader(headers, key, value) {
  const folded = key.toLowerCase();
  headers.set(folded, [key, value]);
}

function applyAuth(auth, headers, url, resolve) {
  if (!auth || auth.type === 'noauth') return;
  const values = new Map((auth[auth.type] ?? []).map(({ key, value }) => [key, value]));
  const required = (key) => {
    if (!values.has(key) || values.get(key) == null) throw new Error('Missing ' + key + ' for ' + auth.type + ' authentication.');
    return resolve(values.get(key));
  };
  if (auth.type === 'bearer') {
    setHeader(headers, 'Authorization', 'Bearer ' + required('token'));
  } else if (auth.type === 'basic') {
    const credentials = required('username') + ':' + required('password');
    setHeader(headers, 'Authorization', 'Basic ' + Buffer.from(credentials).toString('base64'));
  } else if (auth.type === 'apikey') {
    const key = required('key');
    const value = required('value');
    if (values.get('in') === 'query') url.searchParams.set(key, value);
    else setHeader(headers, key, value);
  } else {
    throw new Error('k6 cannot transfer Postman ' + auth.type + ' authentication. Use an explicit header or supported auth type.');
  }
}

function formDataFilePath(entry) {
  const source = entry.src;
  if (Array.isArray(source)) return source.find((path) => path) ?? '';
  return typeof source === 'string' ? source : '';
}

function requestBody(body, headers, resolve) {
  if (!body?.mode || body.disabled) return undefined;
  if (body.mode === 'raw') {
    if (body.options?.raw?.language === 'json' && !headers.has('content-type')) {
      setHeader(headers, 'Content-Type', 'application/json');
    }
    return resolve(body.raw ?? '');
  }
  if (body.mode === 'urlencoded') {
    if (!headers.has('content-type')) setHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
    const params = body.urlencoded.all().filter((entry) => !entry.disabled)
      .map(({ key, value }) => [resolve(key), resolve(value ?? '')]);
    return new URLSearchParams(params).toString();
  }
  if (body.mode === 'formdata') {
    const entries = body.formdata.all().filter((entry) => !entry.disabled);
    const fields = {};
    for (const entry of entries) {
      const key = resolve(entry.key);
      if (entry.type === 'file') {
        if (formDataFilePath(entry)) {
          throw new Error('k6 can transfer form-data text fields. Run file uploads with Newman, or use a CLI case upload step.');
        }
        continue;
      }
      fields[key] = resolve(entry.value ?? '');
    }
    if (!Object.keys(fields).length) {
      throw new Error('This form-data request has no text fields to send. File uploads are not transferred into k6 from Postman.');
    }
    headers.delete('content-type');
    return fields;
  }
  throw new Error('k6 can transfer raw, URL-encoded, and form-data text bodies. This request uses ' + body.mode + '.');
}

export function collectionForK6({ collection, environment, requestIds } = {}) {
  const { entries, requests } = planCollection(collection);
  if (!Array.isArray(requestIds) || !requestIds.length ||
      requestIds.some((id) => !requests.some((request) => request.id === id))) {
    throw new Error('Choose one or more requests from this collection.');
  }
  const scopes = variableScopes(collection, environment);
  const ids = new Set(requestIds);
  const resolve = (value) => {
    const result = Property.replaceSubstitutions(String(value ?? ''), scopes);
    if (/{{.*?}}/.test(result)) throw new Error('Resolve the request variables in the Postman environment first.');
    return result;
  };
  const selected = [];
  const skipped = [];
  for (const { item, row, auth } of entries.filter(({ row }) => ids.has(row.id))) {
    try {
      const { request, url } = resolveRequest(item, scopes);
      if (!url) throw new Error('Provide a resolved HTTP or HTTPS URL.');
      const headers = new Map();
      for (const header of request.headers.all()) {
        if (!header.disabled) setHeader(headers, resolve(header.key), resolve(header.value));
      }
      applyAuth(auth, headers, url, resolve);
      const body = requestBody(request.body, headers, resolve);
      selected.push({
        method: row.method, name: row.name, path: url.pathname, url: url.href,
        headers: Object.fromEntries(headers.values()), body,
      });
    } catch (error) {
      skipped.push({
        id: row.id, method: row.method, name: row.name,
        reason: row.method + ' ' + row.name + '. ' + error.message,
      });
    }
  }
  if (!selected.length) {
    throw new Error(skipped.map(({ reason }) => reason).join('\n') || 'Choose one or more requests from this collection.');
  }
  return { title: collection.info.name || 'Postman collection', selected, skipped };
}

export function planCollection(collection) {
  if (!Array.isArray(collection?.item) ||
      !/\/v2\.[01]\.0\/collection\.json$/.test(collection.info?.schema ?? '')) {
    throw new Error('Choose a Postman Collection v2.0 or v2.1 JSON export.');
  }

  const requests = [];
  const entries = [];
  function visit(items, parent = [], folders = [], inheritedAuth = collection.auth) {
    return items.map((item, index) => {
      if (!item || typeof item !== 'object') throw new Error('The collection contains an invalid item.');
      const position = [...parent, index];
      if (Array.isArray(item.item)) {
        return { item, children: visit(item.item, position, [...folders, item.name], item.auth ?? inheritedAuth) };
      }
      const request = item.request;
      const method = String(request?.method ?? 'GET').trim().toUpperCase();
      const url = typeof request === 'string' ? request : request?.url;
      const endpoint = typeof url === 'string' ? url : url?.raw;
      if (!request || !/^[!#$%&'*+.^_`|~\dA-Z-]+$/.test(method)) {
        throw new Error('The collection contains an invalid request.');
      }
      const row = {
        id: position.join('.'), method,
        name: [...folders, item.name || 'Untitled request'].filter(Boolean).join(' / '),
        endpoint: endpoint || '(URL configured in collection)',
      };
      requests.push(row);
      const entry = { item, row, auth: request.auth ?? inheritedAuth };
      entries.push(entry);
      return entry;
    });
  }

  const tree = visit(collection.item);
  if (!requests.length) throw new Error('The collection has no requests.');
  return { tree, requests, entries };
}

export function selectCollectionRequests(requests, methods, requestIds) {
  if (!Array.isArray(methods) || !methods.length ||
      methods.some((method) => !requests.some((request) => request.method === method))) {
    throw new Error('Choose one or more HTTP methods from the collection.');
  }
  const matches = requests.filter(({ method }) => methods.includes(method));
  if (requestIds !== undefined && (!Array.isArray(requestIds) ||
      requestIds.some((id) => !matches.some((request) => request.id === id)))) {
    throw new Error('Choose requests that match the selected methods.');
  }
  const selected = requestIds === undefined ? matches : matches.filter(({ id }) => requestIds.includes(id));
  if (!selected.length) throw new Error('Choose at least one request to run.');
  return selected;
}
