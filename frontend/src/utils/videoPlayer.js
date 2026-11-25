const PLAYBACK_RATES = [0.5, 1, 1.25, 1.5, 2];

export function formatVideoTime(seconds = 0) {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const mm = String(mins).padStart(hours > 0 ? 2 : 1, '0');
  const ss = String(secs).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function resolveInlineVideoUrl(downloadUrl = '', backendUrl = '') {
  const raw = String(downloadUrl || '').trim();
  if (!raw) return '';
  const resolved = /^(?:https?:|blob:|data:)/i.test(raw) ? raw : `${backendUrl}${raw}`;
  if (/^(?:blob:|data:)/i.test(resolved)) return resolved;
  if (/[?&]inline=1(?:&|$)/.test(resolved)) return resolved;
  return `${resolved}${resolved.includes('?') ? '&' : '?'}inline=1`;
}

export function extractVideoObservationUrl(observation = '') {
  const raw = String(observation || '').trim();
  if (!raw || /^Error:/i.test(raw)) return '';
  const apiMatch = raw.match(/(\/api\/files\/download\?[^\s)"'<>]+)/i);
  if (apiMatch?.[1]) return apiMatch[1];
  const remoteMatch = raw.match(/(https?:\/\/[^\s)"'<>]+?\.(?:mp4|webm|mov|m4v)(?:\?[^\s)"'<>]*)?)/i);
  return remoteMatch?.[1] || '';
}

export function nextPlaybackRate(currentRate = 1) {
  const idx = PLAYBACK_RATES.findIndex((rate) => Math.abs(rate - Number(currentRate || 1)) < 0.01);
  return PLAYBACK_RATES[(idx + 1) % PLAYBACK_RATES.length];
}

export function formatVideoResolution(width = 0, height = 0) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (w <= 0 || h <= 0) return '';
  const shortSide = Math.min(w, h);
  if (shortSide >= 2160) return '4K';
  if (shortSide >= 1080) return '1080p';
  if (shortSide >= 720) return '720p';
  if (shortSide >= 480) return '480p';
  return `${w}×${h}`;
}
