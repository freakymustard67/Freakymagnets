import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  OFFLOAD_ENV_VARS,
  deriveCacheOffloadBadge,
  deriveJobOffloadView,
  describeGithubConfig,
  envVarList,
  isOffloadBlocking,
  normalizeOffload,
  offloadProgressPercent,
} from '../public/offload.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const configuredStatus = {
  configured: true,
  repo: 'owner/private-store',
  chunkBytes: 2_000_000_000,
  maxChunkBytes: 2_147_482_624,
  reason: null,
};

describe('offload helpers: normalizeOffload', () => {
  it('returns null for missing, non-object, or unknown-state payloads', () => {
    assert.equal(normalizeOffload(null), null);
    assert.equal(normalizeOffload(undefined), null);
    assert.equal(normalizeOffload('offloaded'), null);
    assert.equal(normalizeOffload({ state: 'mystery' }), null);
    assert.equal(normalizeOffload({}), null);
  });

  it('normalizes fields and clamps progress to 0..1', () => {
    const offload = normalizeOffload({
      state: 'UPLOADING',
      progress: 1.7,
      uploadedBytes: 42.9,
      totalBytes: -5,
      chunkIndex: 2,
      chunkCount: 3,
      releaseTag: '  offload-abc-123 ',
      releaseUrl: ' https://github.com/owner/repo/releases/tag/offload-abc-123 ',
      error: '   ',
      updatedAt: '1234',
    });
    assert.equal(offload.state, 'uploading');
    assert.equal(offload.progress, 1);
    assert.equal(offload.uploadedBytes, 42);
    assert.equal(offload.totalBytes, 0);
    assert.equal(offload.chunkIndex, 2);
    assert.equal(offload.chunkCount, 3);
    assert.equal(offload.releaseTag, 'offload-abc-123');
    assert.equal(offload.releaseUrl, 'https://github.com/owner/repo/releases/tag/offload-abc-123');
    assert.equal(offload.error, null);
    assert.equal(offload.updatedAt, 1234);

    const low = normalizeOffload({ state: 'restoring', progress: -0.4 });
    assert.equal(low.progress, 0);
  });
});

describe('offload helpers: progress and blocking', () => {
  it('formats progress percentages', () => {
    assert.equal(offloadProgressPercent(null), 0);
    assert.equal(offloadProgressPercent({ state: 'uploading', progress: 0.426 }), 43);
    assert.equal(offloadProgressPercent({ state: 'restoring', progress: 0.424 }), 42);
    assert.equal(offloadProgressPercent({ state: 'offloaded', progress: 0.1 }), 100);
    assert.equal(offloadProgressPercent({ state: 'queued', progress: 0 }), 0);
  });

  it('blocks playback while queued, uploading, or restoring, but allows streaming when offloaded', () => {
    for (const state of ['queued', 'uploading', 'restoring']) {
      assert.equal(isOffloadBlocking({ state }), true, state);
    }
    assert.equal(isOffloadBlocking({ state: 'offloaded' }), false);
    assert.equal(isOffloadBlocking({ state: 'error', error: 'boom' }), false);
    assert.equal(isOffloadBlocking({ state: 'error', releaseTag: 'offload-1-2', error: 'boom' }), false);
    assert.equal(isOffloadBlocking(null), false);
    assert.equal(isOffloadBlocking(undefined), false);
  });
});

describe('offload helpers: GitHub configuration description', () => {
  it('describes configured status with the storage repo', () => {
    const config = describeGithubConfig(configuredStatus);
    assert.equal(config.configured, true);
    assert.equal(config.repo, 'owner/private-store');
    assert.match(config.hint, /owner\/private-store/);
  });

  it('names every required env var when unconfigured', () => {
    const config = describeGithubConfig({ configured: false, repo: null, reason: 'Missing GITHUB_OFFLOAD_TOKEN' });
    assert.equal(config.configured, false);
    assert.match(config.hint, /Missing GITHUB_OFFLOAD_TOKEN/);
    for (const name of OFFLOAD_ENV_VARS) {
      assert.ok(config.hint.includes(name), `hint should name ${name}`);
    }
    assert.equal(OFFLOAD_ENV_VARS.length, 3);
    assert.match(envVarList(), /GITHUB_OFFLOAD_TOKEN, GITHUB_OFFLOAD_REPO, and GITHUB_OFFLOAD_PASSPHRASE/);
  });

  it('shows a checking hint while the status request is still in flight', () => {
    const config = describeGithubConfig({ loaded: false, configured: false });
    assert.equal(config.configured, false);
    assert.match(config.hint, /Checking GitHub offload configuration/);
  });

  it('treats a null/failed status as unconfigured and still names the env vars', () => {
    const config = describeGithubConfig(null);
    assert.equal(config.configured, false);
    assert.equal(config.repo, null);
    for (const name of OFFLOAD_ENV_VARS) {
      assert.ok(config.hint.includes(name), `hint should name ${name}`);
    }
  });
});

describe('offload helpers: deriveJobOffloadView', () => {
  const readyJob = { id: 'job-1', status: 'ready', title: 'Dune' };

  it('offers Move to GitHub on an idle ready job when configured', () => {
    const view = deriveJobOffloadView(readyJob, configuredStatus);
    assert.equal(view.state, 'idle');
    assert.equal(view.configured, true);
    assert.equal(view.moveVisible, true);
    assert.equal(view.moveLabel, 'Move to GitHub');
    assert.equal(view.moveDisabled, false);
    assert.equal(view.moveAriaDisabled, false);
    assert.equal(view.restoreVisible, false);
    assert.equal(view.badgeText, '');
    assert.equal(view.blocking, false);
    assert.equal(view.errorText, '');
  });

  it('hides Move to GitHub for jobs that are not ready', () => {
    for (const status of ['resolving', 'downloading', 'error']) {
      const view = deriveJobOffloadView({ ...readyJob, status }, configuredStatus);
      assert.equal(view.moveVisible, false, status);
      assert.equal(view.badgeText, '', status);
    }
  });

  it('keeps buttons visible but aria-disabled when unconfigured', () => {
    const view = deriveJobOffloadView(readyJob, { configured: false, reason: 'Missing token' });
    assert.equal(view.moveVisible, true);
    assert.equal(view.moveDisabled, false);
    assert.equal(view.moveAriaDisabled, true);
    assert.equal(view.configured, false);
    assert.match(view.configHint, /GITHUB_OFFLOAD_PASSPHRASE/);

    const offloaded = deriveJobOffloadView(
      { ...readyJob, offload: { state: 'offloaded', releaseUrl: 'https://github.com/o/r/releases/tag/x' } },
      { configured: false }
    );
    assert.equal(offloaded.restoreVisible, true);
    assert.equal(offloaded.restoreDisabled, false);
    assert.equal(offloaded.restoreAriaDisabled, true);
  });

  it('shows queued and uploading progress on the disabled Move button', () => {
    const queued = deriveJobOffloadView({ ...readyJob, offload: { state: 'queued', progress: 0 } }, configuredStatus);
    assert.equal(queued.moveVisible, true);
    assert.equal(queued.moveLabel, 'Queued for GitHub…');
    assert.equal(queued.moveBusy, true);
    assert.equal(queued.moveDisabled, true);
    assert.equal(queued.moveAriaDisabled, true);
    assert.equal(queued.blocking, true);
    assert.equal(queued.progressVisible, false);

    const uploading = deriveJobOffloadView(
      { ...readyJob, offload: { state: 'uploading', progress: 0.42, chunkIndex: 1, chunkCount: 3 } },
      configuredStatus
    );
    assert.equal(uploading.moveVisible, true);
    assert.equal(uploading.moveLabel, 'Moving to GitHub... 42%');
    assert.equal(uploading.moveBusy, true);
    assert.equal(uploading.moveDisabled, true);
    assert.equal(uploading.progressVisible, true);
    assert.equal(uploading.progressPct, 42);
    assert.equal(uploading.showDetail, true);
    assert.equal(uploading.liveText, 'Moving to GitHub... 42%');
    assert.equal(uploading.blocking, true);
    assert.equal(uploading.badgeText, '');
  });

  it('shows the On GitHub badge, release link, and Restore button when offloaded', () => {
    const view = deriveJobOffloadView(
      {
        ...readyJob,
        offload: {
          state: 'offloaded',
          progress: 1,
          releaseTag: 'offload-job-1-1700000000000',
          releaseUrl: 'https://github.com/owner/private-store/releases/tag/offload-job-1-1700000000000',
        },
      },
      configuredStatus
    );
    assert.equal(view.badgeText, 'On GitHub');
    assert.equal(view.releaseVisible, true);
    assert.equal(view.releaseUrl, 'https://github.com/owner/private-store/releases/tag/offload-job-1-1700000000000');
    assert.equal(view.moveVisible, false);
    assert.equal(view.restoreVisible, true);
    assert.equal(view.restoreLabel, 'Restore');
    assert.equal(view.restoreBusy, false);
    assert.equal(view.restoreDisabled, false);
    assert.equal(view.restoreAriaDisabled, false);
    assert.equal(view.blocking, false);
  });

  it('hides the release link when releaseUrl is absent', () => {
    const view = deriveJobOffloadView({ ...readyJob, offload: { state: 'offloaded' } }, configuredStatus);
    assert.equal(view.badgeText, 'On GitHub');
    assert.equal(view.releaseVisible, false);
    assert.equal(view.restoreVisible, true);
    assert.equal(view.errorText, '');
  });

  it('surfaces a restore failure on an offloaded record and still offers Restore', () => {
    const view = deriveJobOffloadView(
      {
        ...readyJob,
        offload: {
          state: 'offloaded',
          progress: 1,
          releaseTag: 'offload-job-1-1700000000000',
          releaseUrl: 'https://github.com/owner/private-store/releases/tag/offload-job-1-1700000000000',
          error: 'Restored file checksum does not match manifest',
        },
      },
      configuredStatus
    );
    assert.equal(view.badgeText, 'On GitHub');
    assert.equal(view.errorText, 'Restore failed: Restored file checksum does not match manifest');
    assert.equal(view.showDetail, true);
    assert.equal(view.restoreVisible, true);
    assert.equal(view.restoreLabel, 'Restore');
    assert.equal(view.restoreDisabled, false);
    assert.equal(view.blocking, false);
    assert.match(view.liveText, /checksum/);
  });

  it('shows restoring progress on the disabled Restore button', () => {
    const view = deriveJobOffloadView(
      {
        ...readyJob,
        offload: {
          state: 'restoring',
          progress: 0.42,
          releaseTag: 'offload-job-1-1700000000000',
          releaseUrl: 'https://github.com/owner/private-store/releases/tag/offload-job-1-1700000000000',
        },
      },
      configuredStatus
    );
    assert.equal(view.moveVisible, false);
    assert.equal(view.restoreVisible, true);
    assert.equal(view.restoreLabel, 'Restoring... 42%');
    assert.equal(view.restoreBusy, true);
    assert.equal(view.restoreDisabled, true);
    assert.equal(view.restoreAriaDisabled, true);
    assert.equal(view.progressVisible, true);
    assert.equal(view.progressPct, 42);
    assert.equal(view.liveText, 'Restoring... 42%');
    assert.equal(view.blocking, true);
  });

  it('routes a queued restore (release present) to the Restore button', () => {
    const view = deriveJobOffloadView(
      { ...readyJob, offload: { state: 'queued', releaseTag: 'offload-job-1-1700000000000' } },
      configuredStatus
    );
    assert.equal(view.moveVisible, false);
    assert.equal(view.restoreVisible, true);
    assert.equal(view.restoreLabel, 'Queued for restore…');
    assert.equal(view.restoreBusy, true);
    assert.equal(view.restoreDisabled, true);
    assert.equal(view.blocking, true);
  });

  it('shows a readable error with Retry for a failed move', () => {
    const view = deriveJobOffloadView(
      { ...readyJob, offload: { state: 'error', error: 'GitHub upload failed (502)' } },
      configuredStatus
    );
    assert.equal(view.errorText, 'GitHub upload failed (502)');
    assert.equal(view.moveVisible, true);
    assert.equal(view.moveLabel, 'Retry');
    assert.equal(view.moveDisabled, false);
    assert.equal(view.retryMode, 'offload');
    assert.equal(view.badgeText, '');
    assert.equal(view.showDetail, true);
    assert.equal(view.blocking, false);
    assert.equal(view.restoreVisible, false);
  });

  it('uses a fallback error message and retries restore when a release exists', () => {
    const view = deriveJobOffloadView(
      { ...readyJob, offload: { state: 'error', releaseTag: 'offload-job-1-1700000000000' } },
      configuredStatus
    );
    assert.equal(view.errorText, 'GitHub offload failed.');
    assert.equal(view.moveLabel, 'Retry');
    assert.equal(view.retryMode, 'restore');
  });
});

describe('offload helpers: deriveCacheOffloadBadge', () => {
  it('returns an On GitHub badge for offloaded entries', () => {
    const badge = deriveCacheOffloadBadge({ state: 'offloaded', progress: 1 });
    assert.deepEqual(badge, { text: 'On GitHub', variant: 'is-offloaded', state: 'offloaded' });
  });

  it('returns progress and error badges for in-flight cache entries', () => {
    assert.equal(deriveCacheOffloadBadge({ state: 'uploading', progress: 0.42 }).text, 'Moving to GitHub... 42%');
    assert.equal(deriveCacheOffloadBadge({ state: 'restoring', progress: 0.1 }).text, 'Restoring... 10%');
    assert.equal(deriveCacheOffloadBadge({ state: 'queued' }).text, 'Queued for GitHub');
    assert.equal(deriveCacheOffloadBadge({ state: 'queued', releaseTag: 'offload-1-2' }).text, 'Queued for restore');
    assert.equal(deriveCacheOffloadBadge({ state: 'error', error: 'x' }).variant, 'is-error');
  });

  it('returns null when there is no offload record', () => {
    assert.equal(deriveCacheOffloadBadge(null), null);
    assert.equal(deriveCacheOffloadBadge(undefined), null);
    assert.equal(deriveCacheOffloadBadge({}), null);
    assert.equal(deriveCacheOffloadBadge({ state: 'bogus' }), null);
  });
});

describe('GitHub offload frontend wiring', () => {
  const indexHtml = fs.readFileSync(path.join(repoRoot, 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(repoRoot, 'public', 'app.js'), 'utf8');
  const stylesCss = fs.readFileSync(path.join(repoRoot, 'public', 'styles.css'), 'utf8');

  it('exposes the cache card Move all to GitHub control and status note', () => {
    assert.match(indexHtml, /id="cacheCard"/);
    assert.match(indexHtml, /id="offloadAllBtn"/);
    assert.match(indexHtml, /id="offloadAllBtnLabel">Move all to GitHub</);
    assert.match(indexHtml, /id="githubOffloadNote"/);
    assert.match(indexHtml, /id="cacheItemsList"/);
    assert.match(indexHtml, /id="jobsList"/);
  });

  it('wires the GitHub offload endpoints and states in app.js', () => {
    assert.match(appJs, /from '\.\/offload\.js(?:\?v=[^']+)?'/);
    for (const endpoint of [
      '/api/github/status',
      '/api/github/offload-all',
      '/api/github/offload',
      '/api/github/restore',
    ]) {
      assert.ok(appJs.includes(endpoint), `app.js should call ${endpoint}`);
    }
    assert.ok(appJs.includes('File is on GitHub - restore it first'));
    assert.ok(appJs.includes("showToast('Nothing to move'"));
    assert.ok(appJs.includes('data-job-offload-move'));
    assert.ok(appJs.includes('data-job-offload-restore'));
    assert.ok(appJs.includes('data-job-offload-release'));
    assert.ok(appJs.includes('data-cache-offload-badge'));
    assert.ok(appJs.includes('data-stream-restore'));
  });

  it('has no inline event handlers in index.html', () => {
    assert.doesNotMatch(indexHtml, /\son(?:click|change|input|submit|keydown|keyup)\s*=/i);
  });

  it('defines styling for the new offload controls', () => {
    for (const selector of [
      '.cache-card-actions',
      '.github-offload-note',
      '.offload-badge',
      '.offload-badge.is-offloaded',
      '.job-offload-detail',
      '.job-offload-error',
      '.toast-action',
      '.btn.is-offload-blocked',
    ]) {
      assert.ok(stylesCss.includes(selector), `styles.css should define ${selector}`);
    }
  });
});
