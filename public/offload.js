// Freakymagnets — GitHub offload UI helpers (pure, DOM-free so they can be unit tested).

export const OFFLOAD_ENV_VARS = [
  'GITHUB_OFFLOAD_TOKEN',
  'GITHUB_OFFLOAD_REPO',
  'GITHUB_OFFLOAD_PASSPHRASE',
];

export const OFFLOAD_STATES = ['queued', 'uploading', 'offloaded', 'restoring', 'error'];

const BLOCKING_STATES = new Set(['queued', 'uploading', 'offloaded', 'restoring']);

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function normalizeOffload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const state = String(raw.state || '').toLowerCase();
  if (!OFFLOAD_STATES.includes(state)) return null;
  return {
    state,
    progress: clamp01(raw.progress),
    uploadedBytes: Math.max(0, Math.floor(Number(raw.uploadedBytes) || 0)),
    totalBytes: Math.max(0, Math.floor(Number(raw.totalBytes) || 0)),
    chunkIndex: Math.max(0, Math.floor(Number(raw.chunkIndex) || 0)),
    chunkCount: Math.max(0, Math.floor(Number(raw.chunkCount) || 0)),
    releaseTag: nonEmptyString(raw.releaseTag),
    releaseUrl: nonEmptyString(raw.releaseUrl),
    error: nonEmptyString(raw.error),
    updatedAt: Number(raw.updatedAt) || 0,
  };
}

export function offloadProgressPercent(raw) {
  const offload = normalizeOffload(raw);
  if (!offload) return 0;
  if (offload.state === 'offloaded') return 100;
  return Math.round(offload.progress * 100);
}

export function isOffloadBlocking(raw) {
  const offload = normalizeOffload(raw);
  return Boolean(offload && BLOCKING_STATES.has(offload.state));
}

export function offloadHasRelease(raw) {
  const offload = normalizeOffload(raw);
  return Boolean(offload && (offload.releaseTag || offload.releaseUrl));
}

export function envVarList() {
  if (OFFLOAD_ENV_VARS.length <= 1) return OFFLOAD_ENV_VARS.join('');
  return `${OFFLOAD_ENV_VARS.slice(0, -1).join(', ')}, and ${OFFLOAD_ENV_VARS[OFFLOAD_ENV_VARS.length - 1]}`;
}

export function describeGithubConfig(status) {
  if (status && status.loaded === false) {
    return {
      configured: false,
      repo: null,
      reason: null,
      hint: 'Checking GitHub offload configuration…',
    };
  }
  const configured = Boolean(status && status.configured);
  const repo = nonEmptyString(status?.repo);
  const reason = nonEmptyString(status?.reason);
  if (configured) {
    return {
      configured: true,
      repo,
      reason: null,
      hint: repo
        ? `Encrypted chunks are stored in the GitHub repo ${repo}.`
        : 'Encrypted chunks are stored in GitHub.',
    };
  }
  const envList = envVarList();
  const missing = `Set ${envList} on the server to enable it.`;
  return {
    configured: false,
    repo,
    reason,
    hint: reason
      ? `GitHub offload is not configured (${reason}). ${missing}`
      : `GitHub offload is not configured. ${missing}`,
  };
}

export function deriveJobOffloadView(job, githubStatus) {
  const config = describeGithubConfig(githubStatus);
  const offload = normalizeOffload(job?.offload);
  const state = offload ? offload.state : 'idle';
  const isReady = job?.status === 'ready';
  const pct = offload ? offloadProgressPercent(offload) : 0;
  const blocking = isOffloadBlocking(offload);
  const releaseUrl = offload?.releaseUrl || '';
  const hasRelease = Boolean(offload?.releaseTag || offload?.releaseUrl);
  const restoreSide = state === 'restoring' || ((state === 'queued' || state === 'error') && hasRelease);

  let badgeText = '';
  let moveVisible = false;
  let moveLabel = 'Move to GitHub';
  let moveBusy = false;
  let restoreVisible = false;
  let restoreLabel = 'Restore';
  let restoreBusy = false;
  let progressVisible = false;
  let errorText = '';
  let liveText = '';
  let releaseVisible = false;

  if (state === 'uploading') {
    moveVisible = true;
    moveBusy = true;
    moveLabel = `Moving to GitHub... ${pct}%`;
    progressVisible = true;
    liveText = moveLabel;
  } else if (state === 'restoring') {
    restoreVisible = true;
    restoreBusy = true;
    restoreLabel = `Restoring... ${pct}%`;
    progressVisible = true;
    liveText = restoreLabel;
  } else if (state === 'queued') {
    if (restoreSide) {
      restoreVisible = true;
      restoreBusy = true;
      restoreLabel = 'Queued for restore…';
      liveText = restoreLabel;
    } else {
      moveVisible = true;
      moveBusy = true;
      moveLabel = 'Queued for GitHub…';
      liveText = moveLabel;
    }
  } else if (state === 'offloaded') {
    badgeText = 'On GitHub';
    releaseVisible = Boolean(releaseUrl);
    restoreVisible = true;
    restoreLabel = 'Restore';
    if (offload?.error) {
      errorText = `Restore failed: ${offload.error}`;
      liveText = `On GitHub. ${errorText}`;
    } else {
      liveText = 'On GitHub';
    }
  } else if (state === 'error') {
    errorText = offload?.error || 'GitHub offload failed.';
    liveText = `GitHub offload failed: ${errorText}`;
    if (isReady || restoreSide) {
      moveVisible = true;
      moveLabel = 'Retry';
    }
  } else if (isReady) {
    moveVisible = true;
    moveLabel = 'Move to GitHub';
  }

  return {
    state,
    blocking,
    configured: config.configured,
    configHint: config.hint,
    badgeText,
    moveVisible,
    moveLabel,
    moveBusy,
    moveDisabled: moveBusy,
    moveAriaDisabled: moveBusy || !config.configured,
    restoreVisible,
    restoreLabel,
    restoreBusy,
    restoreDisabled: restoreBusy,
    restoreAriaDisabled: restoreBusy || !config.configured,
    progressVisible,
    progressPct: progressVisible ? pct : null,
    errorText,
    liveText,
    releaseVisible,
    releaseUrl,
    showDetail: progressVisible || Boolean(errorText),
    retryMode: state === 'error' && restoreSide ? 'restore' : 'offload',
  };
}

export function deriveCacheOffloadBadge(raw) {
  const offload = normalizeOffload(raw);
  if (!offload) return null;
  const pct = offloadProgressPercent(offload);
  switch (offload.state) {
    case 'offloaded':
      return { text: 'On GitHub', variant: 'is-offloaded', state: 'offloaded' };
    case 'uploading':
      return { text: `Moving to GitHub... ${pct}%`, variant: 'is-active', state: 'uploading' };
    case 'restoring':
      return { text: `Restoring... ${pct}%`, variant: 'is-active', state: 'restoring' };
    case 'queued':
      return {
        text: offload.releaseTag || offload.releaseUrl ? 'Queued for restore' : 'Queued for GitHub',
        variant: 'is-active',
        state: 'queued',
      };
    case 'error':
      return { text: 'GitHub move failed', variant: 'is-error', state: 'error' };
    default:
      return null;
  }
}
