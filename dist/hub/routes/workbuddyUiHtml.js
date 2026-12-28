"use strict";
/**
 * Local WorkBuddy free-quota UI page rendered at `GET /_hub/ui`.
 * Kept in its own module so the HTTP route dispatcher stays small.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.renderWorkbuddyLocalUiHtml = renderWorkbuddyLocalUiHtml;
function renderWorkbuddyLocalUiHtml(token) {
    const tokenLiteral = JSON.stringify(String(token ?? '')).replace(/</g, '\\u003c');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Subject Harness — WorkBuddy Free Quota</title>
<style>
  body { font: 13px/1.45 system-ui, -apple-system, Segoe UI, sans-serif; margin: 0; padding: 18px; background: #0f1419; color: #e6edf3; }
  main { max-width: 1120px; margin: 0 auto; }
  h1 { font-size: 19px; margin: 0 0 6px; }
  h2 { font-size: 15px; margin: 22px 0 8px; color: #8fb7ff; }
  p { color: #9fb0c0; margin: 4px 0 10px; }
  section { background: #161d25; border: 1px solid #263241; border-radius: 10px; padding: 16px; }
  table { width: 100%; border-collapse: collapse; margin-top: 6px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #263241; vertical-align: top; }
  th { color: #9fb0c0; font-weight: 600; font-size: 12px; }
  tr.clickable { cursor: pointer; }
  tr.clickable:hover { background: #1d2733; }
  tr.selected { background: #1f2d3d; }
  input, select, button { font: inherit; background: #0f1419; color: #e6edf3; border: 1px solid #33465a; border-radius: 6px; padding: 5px 8px; }
  button { cursor: pointer; background: #1c3350; border-color: #2a4d74; }
  button:hover { background: #244468; }
  button.secondary { background: #242e3a; border-color: #3a4b5e; }
  form { display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-end; }
  label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: #9fb0c0; }
  pre { background: #0b1015; border: 1px solid #263241; border-radius: 8px; padding: 10px; overflow: auto; max-height: 360px; font-size: 12px; }
  .badge { display: inline-block; padding: 1px 6px; border-radius: 999px; font-size: 11px; border: 1px solid #33465a; }
  .badge--warn { color: #f3c46b; border-color: #725b2a; }
  .badge--bad { color: #ff8e8e; border-color: #733636; }
  .badge--ok { color: #7bd88f; border-color: #2f6a42; }
  .muted { color: #8296a8; }
</style>
</head>
<body>
<main>
<section id="workbuddy" data-section="workbuddy">
  <h1>WorkBuddy Free Quota</h1>
  <p>Local diagnostics and manual cap override. Field-name diagnostics never contain values, tokens, or cookies.</p>
  <div id="wb-status" class="muted">Loading snapshot...</div>
  <table id="wb-models-table">
    <thead><tr><th>Model</th><th>Mode</th><th>Unit</th><th>Server / Cap</th><th>Used</th><th>Status</th><th>Samples</th></tr></thead>
    <tbody id="wb-models-body"></tbody>
  </table>

  <h2>Manual Cap Override</h2>
  <form id="wb-override-form">
    <label>Model ID<input id="wb-model-id" name="modelId" placeholder="Hy4 flash" autocomplete="off" /></label>
    <label>Unit
      <select id="wb-unit" name="unit">
        <option value="billable_tokens">billable_tokens</option>
        <option value="total_tokens">total_tokens</option>
        <option value="input_tokens">input_tokens</option>
        <option value="cache_read_tokens">cache_read_tokens</option>
        <option value="output_tokens">output_tokens</option>
        <option value="requests">requests</option>
        <option value="percent">percent</option>
      </select>
    </label>
    <label>Cap value<input id="wb-value" name="value" type="number" min="0.000001" step="any" placeholder="250000" /></label>
    <button type="submit">Save Override</button>
    <button type="button" id="wb-clear-override" class="secondary">Clear Override</button>
    <button type="button" id="wb-reset-day" class="secondary">Reset Today</button>
  </form>

  <h2>14-Day Cap Samples</h2>
  <table id="wb-samples">
    <thead><tr><th>Date</th><th>Unit</th><th>Value</th><th>Billable</th><th>Total</th><th>Input</th><th>Cache Read</th><th>Output</th><th>Requests</th><th>Reason</th></tr></thead>
    <tbody id="wb-samples-body"></tbody>
  </table>

  <h2>Sanitized Field-Name Diagnostics</h2>
  <p>Sanitized field-name tree only — no values, auth tokens, or cookies.</p>
  <pre id="wb-inspect-fields">Loading...</pre>
</section>
</main>
<script>
(function () {
  var HUB_TOKEN = ${tokenLiteral};
  var selectedModelId = '';

  function authHeaders(hasJson) {
    var headers = { Authorization: 'Bearer ' + HUB_TOKEN };
    if (hasJson) headers['Content-Type'] = 'application/json';
    return headers;
  }

  function api(path, method, body) {
    var opts = { method: method || 'GET', headers: authHeaders(body !== undefined) };
    if (body !== undefined) opts.body = JSON.stringify(body);
    return fetch(path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status));
        return data;
      });
    });
  }

  function td(text, cls) {
    var cell = document.createElement('td');
    cell.textContent = text === undefined || text === null ? '' : String(text);
    if (cls) cell.className = cls;
    return cell;
  }

  function clearChildren(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function fmtNum(n) {
    if (typeof n !== 'number' || !isFinite(n)) return '-';
    if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\\.0$/, '') + 'M';
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\\.0$/, '') + 'k';
    return String(Math.round(n * 100) / 100);
  }

  function usedInUnit(q, unit) {
    if (!q) return 0;
    if (unit === 'total_tokens') return q.usedTotalTokens || 0;
    if (unit === 'input_tokens') return q.usedInputTokens || 0;
    if (unit === 'cache_read_tokens') return q.usedCacheReadTokens || 0;
    if (unit === 'output_tokens') return q.usedOutputTokens || 0;
    if (unit === 'requests') return q.usedRequests || 0;
    return q.usedBillableTokens || 0;
  }

  function renderModels(snapshot) {
    var body = document.getElementById('wb-models-body');
    clearChildren(body);
    var quotas = (snapshot && snapshot.freeQuotas) || {};
    var ids = Object.keys(quotas).sort();
    document.getElementById('wb-status').textContent = ids.length
      ? 'Loaded ' + ids.length + ' tracked free model(s).'
      : 'No free-quota samples recorded yet.';
    if (!selectedModelId && ids.length) selectedModelId = ids[0];
    ids.forEach(function (id) {
      var q = quotas[id];
      var cap = q.manualCapOverride || q.learnedCap;
      var unit = (cap && cap.unit) || q.serverUnit || q.unit || 'billable_tokens';
      var serverPart = (q.serverRemaining !== undefined || q.serverLimit !== undefined)
        ? (fmtNum(q.serverRemaining) + ' / ' + fmtNum(q.serverLimit))
        : (cap ? ('~' + fmtNum(cap.value) + (cap === q.manualCapOverride ? ' (manual)' : ' (learned)')) : '—');
      var usedPart = fmtNum(usedInUnit(q, unit)) + ' ' + unit;
      var statusText = q.exhaustedToday ? ('exhausted · ' + (q.exhaustedReason || '') + ' · resets ' + (q.resetAt || '')) : (q.nearLimitWarned ? 'near limit (>=85%)' : 'ok');
      var tr = document.createElement('tr');
      tr.className = 'clickable' + (id === selectedModelId ? ' selected' : '');
      tr.addEventListener('click', function () {
        selectedModelId = id;
        renderModels(snapshot);
        renderAll();
      });
      tr.appendChild(td(id));
      tr.appendChild(td(q.mode));
      tr.appendChild(td(unit));
      tr.appendChild(td(serverPart));
      tr.appendChild(td(usedPart));
      tr.appendChild(td(statusText, q.exhaustedToday ? 'badge badge--bad' : (q.nearLimitWarned ? 'badge badge--warn' : 'badge badge--ok')));
      tr.appendChild(td((q.recentSamples || []).length + ' / 14'));
      body.appendChild(tr);
    });
    var modelInput = document.getElementById('wb-model-id');
    if (modelInput && !modelInput.value && selectedModelId) modelInput.value = selectedModelId;
    if (selectedModelId && !quotas[selectedModelId] && ids.length) selectedModelId = ids[0];
  }

  function renderSamples(snapshot) {
    var body = document.getElementById('wb-samples-body');
    clearChildren(body);
    var quotas = (snapshot && snapshot.freeQuotas) || {};
    var q = quotas[selectedModelId];
    var samples = (q && q.recentSamples) || [];
    if (!samples.length) {
      var tr = document.createElement('tr');
      tr.appendChild(td('No exhaustion samples yet for ' + (selectedModelId || '—'), 'muted'));
      tr.appendChild(td('')); tr.appendChild(td('')); tr.appendChild(td('')); tr.appendChild(td(''));
      tr.appendChild(td('')); tr.appendChild(td('')); tr.appendChild(td('')); tr.appendChild(td(''));
      body.appendChild(tr);
      return;
    }
    samples.slice().reverse().forEach(function (s) {
      var tr = document.createElement('tr');
      tr.appendChild(td(s.date));
      tr.appendChild(td(s.unit));
      tr.appendChild(td(fmtNum(s.value)));
      tr.appendChild(td(fmtNum(s.billableTokens)));
      tr.appendChild(td(fmtNum(s.totalTokens)));
      tr.appendChild(td(fmtNum(s.inputTokens)));
      tr.appendChild(td(fmtNum(s.cacheReadTokens)));
      tr.appendChild(td(fmtNum(s.outputTokens)));
      tr.appendChild(td(s.requests));
      tr.appendChild(td(s.reason || ''));
      body.appendChild(tr);
    });
  }

  function renderInspect(inspection) {
    var pre = document.getElementById('wb-inspect-fields');
    pre.textContent = JSON.stringify({
      sanitized: inspection.sanitized === true,
      sources: inspection.sources || [],
      fieldPaths: inspection.fieldPaths || [],
      tree: inspection.tree || []
    }, null, 2);
  }

  function refreshInspect() {
    return api('/_hub/workbuddy/free-quota/inspect-fields', 'GET')
      .then(renderInspect)
      .catch(function (err) { document.getElementById('wb-inspect-fields').textContent = String(err.message || err); });
  }

  function renderAll() {
    return api('/_hub/workbuddy/snapshot', 'GET').then(function (snapshot) {
      renderModels(snapshot);
      renderSamples(snapshot);
      return snapshot;
    }).catch(function (err) {
      document.getElementById('wb-status').textContent = 'Error: ' + (err.message || err);
    });
  }

  document.getElementById('wb-override-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var modelId = document.getElementById('wb-model-id').value.trim();
    var unit = document.getElementById('wb-unit').value;
    var value = Number(document.getElementById('wb-value').value);
    if (!modelId) return;
    api('/_hub/workbuddy/free-quota/override', 'PUT', { modelId: modelId, unit: unit, value: value })
      .then(function () { selectedModelId = modelId; return renderAll(); })
      .catch(function (err) { alert('Override failed: ' + (err.message || err)); });
  });

  document.getElementById('wb-clear-override').addEventListener('click', function () {
    var modelId = document.getElementById('wb-model-id').value.trim() || selectedModelId;
    if (!modelId) return;
    api('/_hub/workbuddy/free-quota/override?modelId=' + encodeURIComponent(modelId), 'DELETE')
      .then(renderAll)
      .catch(function (err) { alert('Clear failed: ' + (err.message || err)); });
  });

  document.getElementById('wb-reset-day').addEventListener('click', function () {
    var modelId = document.getElementById('wb-model-id').value.trim() || selectedModelId;
    if (!modelId) return;
    api('/_hub/workbuddy/free-quota/reset-day', 'POST', { modelId: modelId })
      .then(function () { selectedModelId = modelId; return renderAll(); })
      .catch(function (err) { alert('Reset failed: ' + (err.message || err)); });
  });

  renderAll().then(refreshInspect);
})();
</script>
</body>
</html>
`;
}
//# sourceMappingURL=workbuddyUiHtml.js.map