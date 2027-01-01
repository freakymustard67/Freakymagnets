export const DEFAULT_HDHUB_BASE_URL = 'https://hdhub.thevolecitor.qzz.io/eyJ0b3Jib3giOiJ1bnNldCIsInF1YWxpdGllcyI6IjIxNjBwLDEwODBwLDcyMHAiLCJzb3J0IjoiZGVzYyJ9';
export const DEFAULT_DESIFLIX_BASE_URL = 'https://manifest.desitvhub.eu.org';

function stripTrailingSlash(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

function stripSlashes(segment) {
  return String(segment || '').trim().replace(/^\/+|\/+$/g, '');
}

/**
 * Build the ordered provider list. A provider is enabled when its base URL is set.
 * `configSegment` (Torrentio only) is appended to the base URL path.
 */
export function buildProviders({
  torrentioBaseUrl = '',
  torrentioConfig = '',
  cometBaseUrl = '',
  hdhubBaseUrl = '',
  desiflixBaseUrl = '',
  hdplay4uBaseUrl = '',
} = {}) {
  const providers = [];
  const torrentioBase = stripTrailingSlash(torrentioBaseUrl);
  if (torrentioBase) {
    const config = stripSlashes(torrentioConfig);
    providers.push({
      id: 'torrentio',
      label: 'Torrentio',
      baseUrl: `${torrentioBase}${config ? `/${config}` : ''}`,
    });
  }
  const cometBase = stripTrailingSlash(cometBaseUrl);
  if (cometBase) {
    providers.push({ id: 'comet', label: 'Comet', baseUrl: cometBase });
  }
  const hdhubBase = stripTrailingSlash(hdhubBaseUrl);
  if (hdhubBase) {
    providers.push({ id: 'hdhub', label: 'HDHub', baseUrl: hdhubBase });
  }
  const desiflixBase = stripTrailingSlash(desiflixBaseUrl);
  if (desiflixBase) {
    providers.push({ id: 'desiflix', label: 'DesiFlix', baseUrl: desiflixBase });
  }
  const hdplay4uBase = stripTrailingSlash(hdplay4uBaseUrl);
  if (hdplay4uBase) {
    providers.push({ id: 'hdplay4u', label: 'HDPlay4u', kind: 'hdplay4u', baseUrl: hdplay4uBase });
  }
  return providers;
}

export function providerStreamUrl(provider, type, id) {
  return `${provider.baseUrl}/stream/${encodeURIComponent(type)}/${encodeURIComponent(id)}.json`;
}

export function providerManifestUrl(provider) {
  return `${provider.baseUrl}/manifest.json`;
}

/**
 * Merge streams from multiple providers, dropping duplicates while preserving
 * provider order. Torrent streams dedupe by infoHash+fileIdx, direct streams by URL.
 */
export function mergeProviderStreams(entries) {
  const seen = new Set();
  const streams = [];
  for (const entry of entries) {
    for (const stream of entry.streams) {
      const key = stream.kind === 'hls'
        ? `hls:${stream.sourceUrl || stream.url}`
        : stream.kind === 'direct'
          ? `url:${stream.url}`
          : `torrent:${stream.infoHash}:${stream.fileIdx ?? 'auto'}`;
      if (seen.has(key)) continue;
      seen.add(key);
      streams.push(stream);
    }
  }
  return streams;
}

export default { buildProviders, providerStreamUrl, providerManifestUrl, mergeProviderStreams };
