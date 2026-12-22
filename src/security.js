const { isIP } = require('net');

function parseAllowedOrigins(allowedOrigins) {
  const origins = new Set();
  for (const entry of String(allowedOrigins || '').split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        origins.add(parsed.origin.toLowerCase());
      }
    } catch {}
  }
  return origins;
}

function parseHostHeader(host) {
  if (typeof host !== 'string') return null;
  const trimmed = host.trim();
  if (!trimmed || /[\s/@?#\\]/.test(trimmed)) return null;
  let parsed;
  try {
    parsed = new URL(`http://${trimmed}`);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    return null;
  }
  return { hostname: parsed.hostname.toLowerCase(), raw: trimmed.toLowerCase() };
}

function isAllowedLocalHost(host, allowedOrigins = process.env.CLIDECK_ALLOWED_ORIGINS || '') {
  const parsed = parseHostHeader(host);
  if (!parsed) return false;
  if (isLoopbackHost(parsed.hostname)) return true;
  const allowed = parseAllowedOrigins(allowedOrigins);
  if (!allowed.size) return false;
  try {
    const httpOrigin = new URL(`http://${parsed.raw}`).origin.toLowerCase();
    const httpsOrigin = new URL(`https://${parsed.raw}`).origin.toLowerCase();
    return allowed.has(httpOrigin) || allowed.has(httpsOrigin);
  } catch {
    return false;
  }
}

function isAllowedWebSocketOrigin(origin, host, bindHost, allowedOrigins = process.env.CLIDECK_ALLOWED_ORIGINS || '') {
  if (!origin) return true;
  if (typeof origin !== 'string' || typeof host !== 'string' || !host.trim()) return false;
  try {
    const parsed = new URL(origin);
    const parsedHost = parseHostHeader(host);
    if (!parsedHost) return false;
    const normalizedHost = new URL(`${parsed.protocol}//${parsedHost.raw}`).host.toLowerCase();
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && parsed.host.toLowerCase() === normalizedHost
      && (!isLoopbackHost(bindHost) || isLoopbackHost(parsed.hostname)
        || parseAllowedOrigins(allowedOrigins).has(parsed.origin.toLowerCase()));
  } catch {
    return false;
  }
}

function isLoopbackHost(host) {
  const value = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (value === 'localhost' || value === '::1') return true;
  return isIP(value) === 4 && value.startsWith('127.');
}

function isLoopbackAddress(address) {
  const value = String(address || '').trim().toLowerCase();
  return value === '::1' || value === '127.0.0.1'
    || value.startsWith('127.') || value.startsWith('::ffff:127.');
}

module.exports = { isAllowedLocalHost, isAllowedWebSocketOrigin, isLoopbackAddress, isLoopbackHost };
