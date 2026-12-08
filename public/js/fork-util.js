// Fork: small shared browser helpers used across fork UI modules (storage, lazy bundle loading,
// structured JSON fetch, and inline SVG markup). Zero npm imports so plain-Node fake-DOM tests load it directly.

export function storageGet(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function storageSet(key, value) {
  try { localStorage.setItem(key, String(value)); } catch { /* storage denied */ }
}

export function createBundleLoader(defaultLoader) {
  let loader = defaultLoader;
  let loading = null;
  return {
    load() {
      if (!loading) loading = Promise.resolve().then(() => loader()).catch((error) => { loading = null; throw error; });
      return loading;
    },
    setLoader(fn) {
      loader = fn;
      loading = null;
    },
  };
}

export async function fetchJson(url, options = {}) {
  const response = await fetch(url, { cache: "no-store", ...options });
  let data = null;
  try { data = await response.json(); } catch {}
  if (response.ok === false || !data || data.ok === false) {
    const error = new Error((data && data.message) || "HTTP " + response.status);
    error.code = data && data.error;
    error.status = response.status;
    error.retry = !!(data && data.retry) || response.status === 503;
    throw error;
  }
  return data;
}

export function svgMarkup(inner, { size, strokeWidth = 1.9 } = {}) {
  const dims = size != null ? `width="${size}" height="${size}" ` : "";
  return `<svg ${dims}viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
}
