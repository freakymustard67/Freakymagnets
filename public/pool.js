// Freakymagnets — Multi-box storage pool UI helpers & renderer.

const GiB = 1024 ** 3;

function fmtBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '0 B';
  if (n >= GiB) return `${(n / GiB).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / (1024 ** 2)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${Math.floor(n)} B`;
}

function fmtGbInput(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '0';
  const gb = n / GiB;
  return Number.isInteger(gb) ? String(gb) : gb.toFixed(1);
}

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function createPoolController({ apiFetch, showToast, onPoolChanged } = {}) {
  const els = {
    card: document.getElementById('poolCard'),
    summary: document.getElementById('poolSummaryText'),
    totalCap: document.getElementById('poolTotalCap'),
    totalFree: document.getElementById('poolTotalFree'),
    onlineCount: document.getElementById('poolOnlineCount'),
    bulkInput: document.getElementById('poolBulkGbInput'),
    bulkBtn: document.getElementById('poolBulkApplyBtn'),
    moveAllBtn: document.getElementById('poolMoveAllBtn'),
    autoToggleBtn: document.getElementById('poolAutoToggleBtn'),
    maintenanceBanner: document.getElementById('poolMaintenanceBanner'),
    probeBtn: document.getElementById('poolProbeBtn'),
    addToggleBtn: document.getElementById('poolAddToggleBtn'),
    addForm: document.getElementById('poolAddForm'),
    addLabel: document.getElementById('poolAddLabel'),
    addUrl: document.getElementById('poolAddUrl'),
    addGb: document.getElementById('poolAddGb'),
    addSecret: document.getElementById('poolAddSecret'),
    addCancel: document.getElementById('poolAddCancelBtn'),
    list: document.getElementById('poolNodesList'),
  };

  let poolData = null;
  let busyIds = new Set();
  let lastRenderSig = '';

  function renderNodeRow(node) {
    const quota = Number(node.requestedQuotaBytes ?? node.quotaBytes) || 0;
    const preferredIds = Array.isArray(poolData?.preferredNodeIds) ? poolData.preferredNodeIds : [];
    const isTargeted = !node.isLocal && (preferredIds.length === 0 || preferredIds.includes(node.id));
    const effectiveQuota = Number(node.quotaBytes) || 0;
    const used = Number(node.usedBytes) || 0;
    const diskFree = Number(node.freeDiskBytes) || 0;
    const diskTotal = Number(node.totalDiskBytes) || 0;
    const maxGb = node.maxAllocBytes > 0
      ? Math.max(1, Math.floor(node.maxAllocBytes / GiB))
      : Math.max(25, Math.ceil(quota / GiB));
    const pct = effectiveQuota > 0 ? Math.min(100, Math.max(0, (used / effectiveQuota) * 100)) : 0;
    const busy = busyIds.has(node.id);
    const statusClass = !node.enabled
      ? 'is-disabled'
      : (node.online ? 'is-online' : 'is-offline');
    const statusLabel = !node.enabled
      ? 'Off'
      : (node.online
        ? (node.isLocal ? 'Primary' : (node.latencyMs !== null ? `${node.latencyMs}ms` : 'Online'))
        : (node.error ? 'Offline' : 'Pending'));
    let hostLabel = 'local disk';
    if (!node.isLocal && node.url) {
      try {
        hostLabel = new URL(node.url).hostname;
      } catch {
        hostLabel = node.url;
      }
    }

    return `
      <div class="pool-node-row ${statusClass}" data-pool-node="${esc(node.id)}">
        <div class="pool-node-main">
          <div class="pool-node-title-row">
            <span class="pool-status-dot ${statusClass}" title="${esc(node.error || statusLabel)}"></span>
            <span class="pool-node-name">${esc(node.label)}</span>
            <span class="pool-node-badge">${esc(statusLabel)}</span>
            ${node.isLocal ? '' : `<label class="pool-target-chip" title="Target this box for new downloads and split files"><input type="checkbox" data-pool-target="${esc(node.id)}" ${isTargeted ? 'checked' : ''} /> Target</label>`}
            <span class="pool-node-host">${esc(hostLabel)}</span>
          </div>
          <div class="pool-node-meta">
            <span>${fmtBytes(used)} / ${fmtBytes(effectiveQuota)} used</span>
            <span>·</span>
            <span>${diskTotal > 0 ? `${fmtBytes(diskFree)} free on ${fmtBytes(diskTotal)} disk` : 'disk stats pending'}</span>
            ${node.fileCount > 0 ? `<span>·</span><span>${node.fileCount} file${node.fileCount === 1 ? '' : 's'}</span>` : ''}
            ${node.error ? `<span>·</span><span class="pool-node-err">${esc(node.error)}</span>` : ''}
          </div>
          <div class="progress-track progress-track-sm">
            <div class="progress-fill ${pct >= 88 ? 'is-danger progress-amber' : 'progress-sky'}" style="width: ${pct.toFixed(1)}%"></div>
          </div>
        </div>
        <div class="pool-node-controls">
          <input
            type="range"
            class="pool-quota-slider"
            min="0"
            max="${maxGb}"
            step="1"
            value="${Math.min(maxGb, Math.round(quota / GiB))}"
            aria-label="${esc(node.label)} quota slider in GB"
            data-pool-slider="${esc(node.id)}"
            ${busy ? 'disabled' : ''}
          />
          <label class="pool-gb-field">
            <input
              type="number"
              class="pool-gb-input"
              min="0"
              max="500"
              step="1"
              value="${esc(fmtGbInput(quota))}"
              aria-label="${esc(node.label)} quota in GB"
              data-pool-input="${esc(node.id)}"
              ${busy ? 'disabled' : ''}
            />
            <span>GB</span>
          </label>
          <button type="button" class="btn btn-secondary btn-sm" data-pool-save="${esc(node.id)}" ${busy ? 'disabled' : ''}>
            ${busy ? '…' : 'Set'}
          </button>
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            data-pool-toggle="${esc(node.id)}"
            data-enabled="${node.enabled ? '1' : '0'}"
            title="${node.enabled ? 'Exclude box from pool' : 'Include box in pool'}"
            ${busy ? 'disabled' : ''}
          >${node.enabled ? 'On' : 'Off'}</button>
          ${node.isLocal ? '' : `
            <button type="button" class="btn btn-ghost btn-sm" data-pool-probe="${esc(node.id)}" title="Check box health" ${busy ? 'disabled' : ''}>↻</button>
            <button type="button" class="btn btn-danger-ghost btn-sm" data-pool-remove="${esc(node.id)}" title="Remove box" ${busy ? 'disabled' : ''}>×</button>
          `}
        </div>
      </div>
    `;
  }

  function render() {
    if (!els.card || !poolData) return;
    const nodes = Array.isArray(poolData.nodes) ? poolData.nodes : [];
    const totalCap = Number(poolData.totalCapBytes) || 0;
    const totalUsed = Number(poolData.totalUsedBytes) || 0;
    const totalFree = Number(poolData.totalFreeBytes) || Math.max(0, totalCap - totalUsed);
    const online = Number(poolData.onlineCount) || 0;
    const enabled = Number(poolData.enabledCount) || 0;

    if (els.totalCap) els.totalCap.textContent = fmtBytes(totalCap);
    if (els.totalFree) els.totalFree.textContent = fmtBytes(totalFree);
    if (els.onlineCount) els.onlineCount.textContent = `${online} / ${enabled}`;
    if (els.summary) {
      els.summary.textContent = nodes.length <= 1
        ? 'Add peer boxes below or adjust the primary box quota.'
        : `${fmtBytes(totalUsed)} used across ${nodes.length} boxes (${online} online).`;
    }

    if (els.autoToggleBtn) {
      const autoOn = poolData.autoPool !== false;
      els.autoToggleBtn.textContent = `Auto-Pool: ${autoOn ? 'On' : 'Off'}`;
      els.autoToggleBtn.setAttribute('data-enabled', autoOn ? '1' : '0');
    }
    if (els.maintenanceBanner) {
      const transfers = Array.isArray(poolData.transfers) ? poolData.transfers : [];
      const paused = Boolean(poolData.maintenancePaused || transfers.length > 0);
      els.maintenanceBanner.hidden = !paused;
      if (paused) {
        const detail = transfers.length > 0
          ? transfers.map((t) => `${Math.round((t.progress || 0) * 100)}% → ${t.label}`).join(', ')
          : 'finalizing transfer';
        els.maintenanceBanner.textContent = `Pool transfer in progress (${detail}) — maintenance paused so active streams stay safe.`;
      }
    }

    if (els.list) {
      // Avoid blowing away an actively focused GB input while typing.
      const active = document.activeElement;
      const editingInput = active && els.list.contains(active)
        && (active.matches('[data-pool-input]') || active.matches('[data-pool-slider]'));
      const sig = JSON.stringify({
        preferred: poolData.preferredNodeIds || [],
        nodes: nodes.map((n) => [n.id, n.label, n.enabled, n.online, n.usedBytes, n.quotaBytes, n.requestedQuotaBytes, n.freeDiskBytes, n.fileCount, n.error, n.latencyMs]),
        busy: [...busyIds],
      });
      if (!editingInput && sig !== lastRenderSig) {
        lastRenderSig = sig;
        els.list.innerHTML = nodes.map(renderNodeRow).join('');
      }
    }
  }

  async function load({ refresh = false } = {}) {
    try {
      const data = await apiFetch(`/api/pool${refresh ? '?refresh=1' : ''}`);
      poolData = data;
      render();
      if (typeof onPoolChanged === 'function') onPoolChanged(poolData);
      return data;
    } catch {
      return null;
    }
  }

  async function saveQuota(nodeId, gbVal) {
    const gb = Number(gbVal);
    if (!Number.isFinite(gb) || gb < 0) {
      showToast('Enter a valid non-negative GB value.', 'error');
      return;
    }
    busyIds.add(nodeId);
    render();
    try {
      const data = await apiFetch(`/api/pool/nodes/${encodeURIComponent(nodeId)}`, {
        method: 'PATCH',
        body: { quotaGb: gb },
      });
      poolData = data.pool;
      lastRenderSig = '';
      showToast(`Allocated ${gb} GB for ${data.node?.label || nodeId}.`, 'success');
      if (typeof onPoolChanged === 'function') onPoolChanged(poolData, data.cache);
    } catch (err) {
      showToast(err?.message || 'Failed to update quota', 'error');
    } finally {
      busyIds.delete(nodeId);
      render();
    }
  }

  async function toggleNode(nodeId, nextEnabled) {
    busyIds.add(nodeId);
    render();
    try {
      const data = await apiFetch(`/api/pool/nodes/${encodeURIComponent(nodeId)}`, {
        method: 'PATCH',
        body: { enabled: nextEnabled },
      });
      poolData = data.pool;
      lastRenderSig = '';
      showToast(`${data.node?.label || nodeId} ${nextEnabled ? 'enabled' : 'disabled'} in pool.`, 'info');
      if (typeof onPoolChanged === 'function') onPoolChanged(poolData, data.cache);
    } catch (err) {
      showToast(err?.message || 'Failed to toggle box', 'error');
    } finally {
      busyIds.delete(nodeId);
      render();
    }
  }

  async function probeOne(nodeId) {
    busyIds.add(nodeId);
    render();
    try {
      const data = await apiFetch(`/api/pool/nodes/${encodeURIComponent(nodeId)}/probe`, { method: 'POST' });
      poolData = data.pool;
      lastRenderSig = '';
      if (typeof onPoolChanged === 'function') onPoolChanged(poolData);
    } catch (err) {
      showToast(err?.message || 'Probe failed', 'error');
    } finally {
      busyIds.delete(nodeId);
      render();
    }
  }

  async function removeNode(nodeId) {
    busyIds.add(nodeId);
    render();
    try {
      const data = await apiFetch(`/api/pool/nodes/${encodeURIComponent(nodeId)}`, { method: 'DELETE' });
      poolData = data.pool;
      lastRenderSig = '';
      showToast(`Removed ${nodeId} from pool.`, 'info');
      if (typeof onPoolChanged === 'function') onPoolChanged(poolData);
    } catch (err) {
      showToast(err?.message || 'Failed to remove box', 'error');
    } finally {
      busyIds.delete(nodeId);
      render();
    }
  }

  function bindEvents() {
    if (!els.card) return;

    els.bulkBtn?.addEventListener('click', async () => {
      const gb = Number(els.bulkInput?.value);
      if (!Number.isFinite(gb) || gb < 0) {
        showToast('Enter a valid GB allocation.', 'error');
        return;
      }
      els.bulkBtn.disabled = true;
      try {
        const data = await apiFetch('/api/pool/bulk-quota', {
          method: 'POST',
          body: { quotaGb: gb, includeLocal: false },
        });
        poolData = data.pool;
        lastRenderSig = '';
        render();
        showToast(`Set every peer box to ${gb} GB.`, 'success');
        if (typeof onPoolChanged === 'function') onPoolChanged(poolData, data.cache);
      } catch (err) {
        showToast(err?.message || 'Failed to apply bulk quota', 'error');
      } finally {
        els.bulkBtn.disabled = false;
      }
    });

    els.moveAllBtn?.addEventListener('click', async () => {
      els.moveAllBtn.disabled = true;
      try {
        const res = await apiFetch('/api/pool/move-all', { method: 'POST' });
        poolData = res.pool;
        lastRenderSig = '';
        render();
        const count = Array.isArray(res.queued) ? res.queued.length : 0;
        showToast(count > 0 ? `Queued ${count} file${count === 1 ? '' : 's'} to move into the pool.` : 'All eligible files are already in the pool.', 'success');
        if (typeof onPoolChanged === 'function') onPoolChanged(poolData);
      } catch (err) {
        showToast(err?.message || 'Failed to queue pool transfer', 'error');
      } finally {
        els.moveAllBtn.disabled = false;
      }
    });

    els.autoToggleBtn?.addEventListener('click', async () => {
      const nextVal = els.autoToggleBtn.getAttribute('data-enabled') !== '1';
      try {
        const res = await apiFetch('/api/pool/settings', {
          method: 'POST',
          body: { autoPool: nextVal },
        });
        poolData = res.pool;
        render();
        showToast(`Auto-Pool ${nextVal ? 'enabled' : 'disabled'}.`, 'info');
      } catch (err) {
        showToast(err?.message || 'Failed to update Auto-Pool', 'error');
      }
    });

    els.probeBtn?.addEventListener('click', async () => {
      els.probeBtn.disabled = true;
      try {
        poolData = await apiFetch('/api/pool/probe', { method: 'POST' });
        lastRenderSig = '';
        render();
        showToast('Refreshed all pool boxes.', 'info');
        if (typeof onPoolChanged === 'function') onPoolChanged(poolData);
      } catch (err) {
        showToast(err?.message || 'Failed to probe boxes', 'error');
      } finally {
        els.probeBtn.disabled = false;
      }
    });

    els.addToggleBtn?.addEventListener('click', () => {
      if (!els.addForm) return;
      els.addForm.hidden = !els.addForm.hidden;
    });

    els.addCancel?.addEventListener('click', () => {
      if (els.addForm) els.addForm.hidden = true;
    });

    els.addForm?.addEventListener('submit', async (evt) => {
      evt.preventDefault();
      const label = els.addLabel?.value.trim() || '';
      const url = els.addUrl?.value.trim() || '';
      const quotaGb = Number(els.addGb?.value || 25);
      const secret = els.addSecret?.value.trim() || '';
      try {
        const data = await apiFetch('/api/pool/nodes', {
          method: 'POST',
          body: { label, url, quotaGb, secret },
        });
        poolData = data.pool;
        lastRenderSig = '';
        els.addForm.reset();
        els.addForm.hidden = true;
        render();
        showToast(`Added ${data.node?.label || label} to pool.`, 'success');
        if (typeof onPoolChanged === 'function') onPoolChanged(poolData);
      } catch (err) {
        showToast(err?.message || 'Failed to add box', 'error');
      }
    });

    els.list?.addEventListener('change', async (evt) => {
      const cb = evt.target.closest('[data-pool-target]');
      if (!cb) return;
      const checkedIds = [...els.list.querySelectorAll('[data-pool-target]:checked')].map((el) => el.getAttribute('data-pool-target'));
      const totalPeers = els.list.querySelectorAll('[data-pool-target]').length;
      const nextPreferred = checkedIds.length === totalPeers ? [] : checkedIds;
      try {
        const res = await apiFetch('/api/pool/settings', {
          method: 'POST',
          body: { preferredNodeIds: nextPreferred },
        });
        poolData = res.pool;
        showToast(nextPreferred.length === 0 ? 'Targeting all enabled boxes.' : `Targeting: ${nextPreferred.join(', ')}`, 'info');
      } catch (err) {
        showToast(err?.message || 'Failed to update target boxes', 'error');
      }
    });

    els.list?.addEventListener('input', (evt) => {
      const slider = evt.target.closest('[data-pool-slider]');
      if (!slider) return;
      const nodeId = slider.getAttribute('data-pool-slider');
      const input = els.list.querySelector(`[data-pool-input="${CSS.escape(nodeId)}"]`);
      if (input) input.value = slider.value;
    });

    els.list?.addEventListener('keydown', (evt) => {
      if (evt.key !== 'Enter') return;
      const input = evt.target.closest('[data-pool-input]');
      if (!input) return;
      evt.preventDefault();
      saveQuota(input.getAttribute('data-pool-input'), input.value);
    });

    els.list?.addEventListener('click', (evt) => {
      const saveBtn = evt.target.closest('[data-pool-save]');
      if (saveBtn) {
        const nodeId = saveBtn.getAttribute('data-pool-save');
        const input = els.list.querySelector(`[data-pool-input="${CSS.escape(nodeId)}"]`);
        saveQuota(nodeId, input ? input.value : 0);
        return;
      }
      const toggleBtn = evt.target.closest('[data-pool-toggle]');
      if (toggleBtn) {
        const nodeId = toggleBtn.getAttribute('data-pool-toggle');
        toggleNode(nodeId, toggleBtn.getAttribute('data-enabled') !== '1');
        return;
      }
      const probeBtn = evt.target.closest('[data-pool-probe]');
      if (probeBtn) {
        probeOne(probeBtn.getAttribute('data-pool-probe'));
        return;
      }
      const removeBtn = evt.target.closest('[data-pool-remove]');
      if (removeBtn) {
        removeNode(removeBtn.getAttribute('data-pool-remove'));
      }
    });
  }

  bindEvents();
  return {
    load,
    render,
    setSummary: (summary) => {
      if (!summary) return;
      poolData = poolData ? { ...poolData, ...summary } : { ...summary, nodes: [] };
      if (els.totalCap) els.totalCap.textContent = fmtBytes(poolData.totalCapBytes);
      if (els.totalFree) els.totalFree.textContent = fmtBytes(poolData.totalFreeBytes);
      if (els.onlineCount) els.onlineCount.textContent = `${poolData.onlineCount || 0} / ${poolData.enabledCount || 0}`;
    },
    getData: () => poolData,
  };
}
