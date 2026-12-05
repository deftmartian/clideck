// One XMLHttpRequest wrapper for the two uploads the client makes (a file to /upload, an image to the
// clipboard-image route): progress, abort and the JSON reply handled the same way for both.
//
//   xhrUpload(method, url, body, { headers, onProgress(fraction), signal, accept(result), failure })
//
// Resolves to the parsed reply when the status is 2xx and `accept(result)` agrees (default: `result.ok`),
// otherwise rejects with the engine's own message, falling back to `failure` and the status.
export function xhrUpload(method, url, body, { headers = {}, onProgress, signal, accept = (result) => result.ok === true, failure = 'Upload failed' } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('Upload cancelled')); return; }
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    if (xhr.upload && typeof onProgress === 'function') xhr.upload.onprogress = (event) => { if (event.lengthComputable) onProgress(event.loaded / event.total); };
    xhr.onload = () => {
      let result = {};
      try { result = JSON.parse(xhr.responseText || '{}') || {}; } catch {}
      if (xhr.status >= 200 && xhr.status < 300 && accept(result)) resolve(result);
      else reject(new Error(result.message || result.error || `${failure} (${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error(failure));
    xhr.onabort = () => reject(new Error('Upload cancelled'));
    const abort = () => xhr.abort();
    xhr.onloadend = () => signal?.removeEventListener('abort', abort);
    signal?.addEventListener('abort', abort, { once: true });
    xhr.send(body);
  });
}
