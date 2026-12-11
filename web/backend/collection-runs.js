import { randomUUID } from 'node:crypto';
import newman from 'newman';
import { collectionEnvironment, planCollection, selectCollectionRequests } from './collection-plan.js';

const runs = new Map();

export function getCollectionRun(id) {
  return runs.get(id);
}

function errorText(error) {
  return String(error?.message || error || 'Unknown error').slice(0, 2000);
}

export function startCollectionRun({ collection, environment, methods, requestIds } = {}) {
  const { tree, requests } = planCollection(collection);
  collectionEnvironment(environment);
  const selected = selectCollectionRequests(requests, methods, requestIds);

  const results = selected.map(({ endpoint, ...row }) => ({
    ...row, executions: 0, httpStatus: null, responseTime: null, responseSize: null,
    passed: 0, failed: 0, issues: [],
  }));
  const rowsBySelection = new Map(results.map((row) => [row.id, row]));
  const rowsByItem = new Map();
  function filter(nodes) {
    return nodes.flatMap(({ item, children, row }) => {
      if (children) {
        const items = filter(children);
        return items.length ? [{ ...item, item: items }] : [];
      }
      const result = rowsBySelection.get(row.id);
      if (!result) return [];
      const id = item.id || randomUUID();
      if (rowsByItem.has(id)) throw new Error('Selected Postman requests must have unique item IDs.');
      rowsByItem.set(id, result);
      return [{ ...item, id }];
    });
  }
  const item = filter(tree);
  const runId = randomUUID();
  const run = { status: 'running', results, issues: [] };
  runs.set(runId, run);
  if (runs.size > 20) runs.delete(runs.keys().next().value);

  const done = new Promise((resolve) => {
    const issue = (row, error) => {
      const issues = row?.issues ?? run.issues;
      if (issues.length < 25) issues.push(errorText(error));
    };
    const finish = (error, summary) => {
      if (error) issue(null, error);
      for (const failure of summary?.run.failures ?? []) {
        if (/^assertion(?:[: ]|$)/.test(failure.at)) continue;
        issue(rowsByItem.get(failure.source?.id), failure.error);
      }
      run.status = run.issues.length ? 'error'
        : results.some((row) => row.failed || row.issues.length) ? 'failed'
        : results.every((row) => row.executions && row.passed) ? 'passed' : 'completed';
      resolve();
    };

    try {
      const runner = newman.run({
        collection: { ...collection, item }, environment, reporters: [],
        timeout: 300000, timeoutRequest: 15000, timeoutScript: 15000,
      }, finish);
      runner.on('request', (_error, event) => {
        const row = rowsByItem.get(event.item?.id);
        if (!row) return;
        const response = event.response;
        row.httpStatus = response?.code ?? null;
        row.responseTime = Number.isFinite(response?.responseTime) ? response.responseTime : null;
        const size = typeof response?.size === 'function' ? response.size() : null;
        row.responseSize = Number.isFinite(size?.total) ? size.total
          : Number.isFinite(response?.responseSize) ? response.responseSize : null;
      });
      runner.on('assertion', (error, event) => {
        const row = rowsByItem.get(event.item?.id);
        if (!row || event.skipped) return;
        if (error) {
          row.failed++;
          issue(row, error.test + '. ' + error.message);
        } else {
          row.passed++;
        }
      });
      runner.on('item', (_error, event) => {
        const row = rowsByItem.get(event.item?.id);
        if (row) row.executions++;
      });
    } catch (error) {
      finish(error);
    }
  });
  return { runId, done };
}
