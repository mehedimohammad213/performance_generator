import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { getCollectionRun, startCollectionRun } from './collection-runs.js';
import { previewCollection } from './collection-plan.js';
import { InputError, runDashboard } from './dashboard-run.js';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/report-pdf.js', ['report-pdf.js', 'text/javascript; charset=utf-8']],
  ['/collections.js', ['collections.js', 'text/javascript; charset=utf-8']],
]);

function reply(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function readInput(req, limit = 65536) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) {
      chunks.length = 0;
      continue;
    }
    chunks.push(chunk);
  }
  if (bytes > limit) throw new InputError('Keep the test settings under ' + limit / 1024 + ' KB.');
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new InputError('Invalid JSON request.'); }
}

let busy = false;
let busySince = 0;
const host = '127.0.0.1';
const port = Number(process.env.PERF_WEB_PORT ?? 5050);

function busyStatus() {
  return {
    busy,
    busyForMs: busy ? Math.max(0, Date.now() - busySince) : 0,
    startedAt: busy ? busySince : null,
  };
}

const app = createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'");
  const port = app.address().port;
  const hosts = [host + ':' + port, 'localhost:' + port];
  if (!hosts.includes(req.headers.host)) return reply(res, 403, { message: 'Open the dashboard on localhost.' });
  const path = req.url.split('?')[0];
  if (req.method === 'GET' && path === '/collections') {
    res.writeHead(302, { Location: '/#collection-drawer', 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (req.method === 'GET' && assets.has(path)) {
    const [name, type] = assets.get(path);
    let content;
    try { content = await readFile(new URL('../frontend/' + name, import.meta.url)); }
    catch { return reply(res, 500, { message: 'Dashboard asset could not be loaded.' }); }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    return res.end(content);
  }
  if (req.method === 'GET' && (path === '/demo/health' || path === '/demo/home' || path === '/demo/product' || path === '/demo/blog')) {
    return reply(res, 200, { status: 'ready', path });
  }
  if (req.method === 'GET' && path === '/api/status') return reply(res, 200, busyStatus());
  const runMatch = /^\/api\/test-runs\/([\da-f-]+)$/.exec(path);
  if (req.method === 'GET' && runMatch) {
    const result = getCollectionRun(runMatch[1]);
    return result ? reply(res, 200, result) : reply(res, 404, { message: 'Test run not found.' });
  }
  if (req.method !== 'POST' || !['/api/run', '/api/run-collection', '/api/test-runs', '/api/collection-preview'].includes(path)) {
    return reply(res, 404, { message: 'Route not found.' });
  }
  if (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) {
    return reply(res, 403, { message: 'Open and run the test from the local dashboard.' });
  }
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    return reply(res, 415, { message: 'Send test settings as JSON.' });
  }
  if (path === '/api/collection-preview') {
    try {
      const input = await readInput(req, 5 * 1024 * 1024);
      return reply(res, 200, previewCollection(input ?? {}));
    } catch (error) {
      return reply(res, 400, { message: error.message });
    }
  }
  if (busy) {
    return reply(res, 409, {
      code: 'busy',
      message: 'This site is already in use. Please wait a few minutes, then try again.',
      ...busyStatus(),
    });
  }
  busy = true;
  busySince = Date.now();
  const releaseRunner = () => {
    busy = false;
    busySince = 0;
  };
  if (path === '/api/test-runs') {
    try {
      const input = await readInput(req, 5 * 1024 * 1024);
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new InputError('Enter collection run settings.');
      }
      const { runId, done } = startCollectionRun(input);
      void done.finally(releaseRunner);
      reply(res, 202, { runId });
    } catch (error) {
      releaseRunner();
      reply(res, 400, { message: error.message });
    }
    return;
  }
  const controller = new AbortController();
  res.once('close', () => { if (!res.writableFinished) controller.abort(); });
  try {
    const useCollection = path === '/api/run-collection';
    const input = await readInput(req, useCollection ? 5 * 1024 * 1024 : undefined);
    const result = await runDashboard(input, { signal: controller.signal, useCollection });
    if (!res.destroyed) reply(res, 200, result);
  } catch (error) {
    if (res.destroyed) return;
    const message = error instanceof InputError ? error.message : error.code === 'ENOENT'
      ? 'k6 was not found. Make sure k6 is on your PATH or set K6_BINARY.'
      : 'The local runner could not complete this test.';
    const field = error instanceof InputError ? error.field : undefined;
    reply(res, error instanceof InputError ? 400 : 500, { message, field });
  } finally {
    releaseRunner();
  }
});

app.listen(port, host, () => console.log('ERA InfoTech performance dashboard is running at http://' + host + ':' + app.address().port));
