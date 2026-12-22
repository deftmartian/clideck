import { store } from '../store.js';
import { uploadFile } from '../ws.js';
import { xhrUpload } from '../xhr-upload.js';
import { FORK_PROTOCOL } from '../terminal-shared.js';
import { createImageUploadQueue } from '../image-upload-queue.js';
import { beginDraftAttachment, finishDraftAttachment, updateDraftAttachment, removeDraftAttachment, getDraft, onDraftChange } from './terminal-draft.js';
import { onPluginCompositionChange } from './plugin-composition.js';
import { toast } from './toast.js';
import { overTabDrop } from './content-dock.js';
import { onTouchUiChange } from '../touch-ui.js';

const queue = createImageUploadQueue({maxActive:2,maxWaiting:8,maxBytes:100*1024*1024}, upload);
const imageType = file => /^image\/(png|jpeg|webp|gif)$/.test(file.type);

async function prepare(file, ticket, resize) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
    const thumb = document.createElement('canvas');
    const ratio = Math.min(1,96/Math.max(bitmap.width,bitmap.height));
    thumb.width = Math.max(1,Math.round(bitmap.width*ratio)); thumb.height = Math.max(1,Math.round(bitmap.height*ratio));
    thumb.getContext('2d').drawImage(bitmap,0,0,thumb.width,thumb.height);
    const preview = await new Promise(resolve => thumb.toBlob(resolve,'image/png'));
    if (preview && ticket.draft.pending.has(ticket)) updateDraftAttachment(ticket,{preview:URL.createObjectURL(preview)});
    if (!resize || file.type === 'image/gif') return file;
    const scale = Math.min(1,2048/Math.max(bitmap.width,bitmap.height));
    if (scale === 1) return file;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width*scale); canvas.height = Math.round(bitmap.height*scale);
    canvas.getContext('2d').drawImage(bitmap,0,0,canvas.width,canvas.height);
    // Preserve screenshot alpha; JPEG conversion otherwise turns transparency black.
    const blob = await new Promise(resolve => canvas.toBlob(resolve,file.type === 'image/png' ? 'image/png' : 'image/jpeg',.88));
    return blob && blob.size < file.size ? blob : file;
  } catch { return file; } finally { bitmap?.close(); }
}
function uploadImage(id, body, signal, progress) {
  return xhrUpload('POST', `/api/session/${encodeURIComponent(id)}/clipboard-image`, body, {
    headers: {'Content-Type':body.type,'X-Clideck-Protocol':FORK_PROTOCOL},
    onProgress: progress, signal, accept: result => !!result.path, failure: 'Image upload failed',
  });
}
async function upload(job) {
  const {file,ticket,controller,directory,resolve} = job;
  try {
    if (!updateDraftAttachment(ticket,{status:'uploading'})) return;
    const progress = fraction => updateDraftAttachment(ticket,{progress:Math.round(fraction*100)});
    const body = imageType(file) ? await prepare(file,ticket,!directory) : file;
    const result = imageType(file) && !directory
      ? await uploadImage(ticket.id,body,controller.signal,progress)
      : await uploadFile(ticket.id,file.name,file,progress,directory,controller.signal);
    if (!controller.signal.aborted) finishDraftAttachment(ticket,result.path);
  } catch (error) {
    if (!controller.signal.aborted) {
      finishDraftAttachment(ticket);
      toast.error({title:'Attachment failed',body:error.message});
    }
  } finally { resolve(); }
}
export function stageFiles(session, files, directory) {
  if (!session || session.live === false) return Promise.resolve();
  return Promise.all([...files].map(file => new Promise(resolve => {
    const asImage = imageType(file) && !directory;
    const limit = asImage ? 25 : 100;
    if (file.size > limit*1024*1024) { toast.warn({title:'File not attached',body:`Each ${asImage ? 'image' : 'file'} must be ${limit} MiB or smaller.`}); resolve(); return; }
    const ticket = beginDraftAttachment(session.id,file);
    if (!ticket) { toast.warn({title:'Attachment limit',body:'Send or remove attachments before adding more (32 per draft).'}); resolve(); return; }
    const controller = new AbortController();
    const job = {file,ticket,controller,directory,resolve,bytes:file.size};
    updateDraftAttachment(ticket,{cancel:() => {controller.abort();queue.remove(job);resolve();}});
    if (!queue.enqueue(job).ok) {
      removeDraftAttachment(session.id,ticket.attachment.key);
      toast.warn({title:'Attachment queue full',body:'Two files can upload at once and eight can wait.'});
      resolve();
    }
  })));
}
export function initAttachmentTray() {
  const tray = document.createElement('div'); tray.className = 'attachment-tray';
  tray.setAttribute('aria-label','Draft attachments'); tray.setAttribute('role','list');
  const items = new Map();
  let renderedId = null;
  function render() {
    const id = store.activeId;
    const mobile = document.body.classList.contains('mobile-ui');
    const parent = mobile ? document.getElementById('mobile-composer') : document.querySelector('.terminal-draft .pc-content');
    if (!parent || !id) { tray.remove(); return; }
    if (tray.parentNode !== parent) parent.prepend(tray);
    if (renderedId !== id) {
      for (const entry of items.values()) entry.item.remove();
      items.clear();
      renderedId = id;
    }
    const attachments = getDraft(id).attachments;
    tray.hidden = !attachments.length;
    const nextKeys = new Set(attachments.map(a => a.key));
    for (const [key, entry] of items) {
      if (!nextKeys.has(key)) {
        entry.item.remove();
        items.delete(key);
      }
    }
    attachments.forEach((a, index) => {
      let entry = items.get(a.key);
      if (!entry) {
        const item = document.createElement('div'); item.className = 'attachment-item'; item.setAttribute('role','listitem');
        const label = document.createElement('span'); label.className = 'attachment-label';
        const name = document.createElement('strong');
        const status = document.createElement('small');
        label.append(name, status);
        const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = '×';
        entry = { item, img: null, name, status, remove, sessionId: id, state: null, title: null, fileName: null, statusText: null, preview: '' };
        remove.onclick = () => removeDraftAttachment(entry.sessionId, a.key);
        item.append(label, remove);
        items.set(a.key, entry);
      }
      entry.sessionId = id;
      const title = a.path || a.name;
      const statusText = a.status === 'ready' ? 'Ready' : a.status === 'error' ? a.error : a.status === 'queued' ? 'Queued' : `Uploading ${a.progress || 0}%`;
      if (entry.state !== a.status) { entry.state = a.status; entry.item.dataset.state = a.status; }
      if (entry.title !== title) { entry.title = title; entry.item.title = title; }
      if (entry.fileName !== a.name) { entry.fileName = a.name; entry.name.textContent = a.name; entry.remove.setAttribute('aria-label', `Remove ${a.name}`); }
      if (entry.statusText !== statusText) { entry.statusText = statusText; entry.status.textContent = statusText; }
      const preview = a.preview || '';
      if (entry.preview !== preview) {
        entry.preview = preview;
        if (preview) {
          if (!entry.img) {
            entry.img = document.createElement('img');
            entry.img.alt = '';
            entry.item.prepend(entry.img);
          }
          entry.img.src = preview;
        } else if (entry.img) {
          entry.img.remove();
          entry.img = null;
        }
      }
      const current = tray.children[index];
      if (current !== entry.item) tray.insertBefore(entry.item, current || null);
    });
  }
  onDraftChange(render); onPluginCompositionChange(() => queueMicrotask(render)); store.on('active',render);
  onTouchUiChange(render); render();   // the tray moves between the composer and the draft panel when the layout does
}

// ── drops ────────────────────────────────────────────────────────────────────────────────────────────────
// ui/drop.js is upstream's: a file dropped on the terminal uploads at once and its path is pasted, a folder's path
// is pasted, a drop on the tab strip opens a document. The fork wants the files of a terminal drop in the draft
// tray instead, so this takes those drops first (capture phase on the same element) and hands upstream's handler
// an empty drop, which still lowers its veil. Left to upstream: drops on the tab strip, and any drop that
// carries a folder (its files then follow upstream's rules too, as a folder's path can only be read there).
const carriesFiles = (event) => !!event.dataTransfer && Array.from(event.dataTransfer.types || []).includes('Files');
const NOTHING_DROPPED = { types: ['Files'], files: [], items: [], getData: () => '' };

function takeDrop(event) {
  Object.defineProperty(event, 'dataTransfer', { value: NOTHING_DROPPED, configurable: true });
}

function onTerminalDrop(event) {
  if (!carriesFiles(event)) return;
  // A side shell is not a drop target; its files must not land in the agent's draft.
  if (event.target?.closest?.('.side-term')) {
    takeDrop(event);
    toast.info({ id: 'side-shell-drop', title: 'Not attached', body: 'Drop files on the agent terminal or the tab strip.' });
    return;
  }
  const session = store.active();
  if (!session || session.live === false || overTabDrop(event.clientX || 0, event.clientY || 0)) return;
  // Read everything now: the dataTransfer is neutered the moment the handler returns.
  const items = Array.from(event.dataTransfer.items || []);
  const entries = items.map(item => item.webkitGetAsEntry?.());
  const folders = items.filter((item, i) => entries[i]?.isDirectory);
  if (!folders.length) {
    const files = Array.from(event.dataTransfer.files || []);
    takeDrop(event);
    void stageFiles(session, files);
    return;
  }
  // Folders: upstream pastes each path (read from the drag's uri list, matched to the items by position).
  // The drop's files go to the tray, and upstream is handed the folders alone, with a uri list cut down to match
  // left whole, its positions would be the files' and a folder would paste a file's path.
  const files = items.filter((item, i) => item.kind === 'file' && !entries[i]?.isDirectory).map(item => item.getAsFile()).filter(Boolean);
  if (!files.length) return;   // folders alone: upstream's drop as it is
  const names = new Set(folders.map(item => item.webkitGetAsEntry().name));
  const original = event.dataTransfer;
  const base = (line) => line.replace(/\/+$/, '').split('/').pop();
  const getData = (type) => {
    const raw = original.getData?.(type) || '';
    if (type !== 'text/uri-list' && type !== 'text/plain') return raw;
    return raw.split(/\r?\n/).filter(line => !line.trim() || line.trim()[0] === '#' || names.has(decodeURIComponent(base(line.trim())))).join('\n');
  };
  Object.defineProperty(event, 'dataTransfer', { value: { types: Array.from(original.types || []), files: [], items: folders, getData, dropEffect: original.dropEffect }, configurable: true });
  void stageFiles(session, files);
}

// Upstream's veil promises "Drop to send to <name>" and, for an archive or executable, "isn't supported". Neither is
// true here: files go to the draft tray, any type is accepted, and a side shell takes nothing. Upstream paints on
// dragenter/dragover; the same events reach this bubble-phase listener afterwards and repaint the text. (Over
// the tab strip, or with no live session, upstream's text is accurate and is left alone.)
function repaintVeil(event, upIcon) {
  const zone = document.querySelector('.drop-zone');
  if (!zone || !carriesFiles(event)) return;
  const session = store.active();
  if (!session || session.live === false || overTabDrop(event.clientX || 0, event.clientY || 0)) return;
  const title = zone.querySelector('.drop-title'), sub = zone.querySelector('.drop-sub'), icon = zone.querySelector('.drop-ic');
  if (!title || !sub) return;
  zone.classList.remove('reject');
  if (icon && upIcon) icon.innerHTML = upIcon;
  const lead = document.createElement('span'), name = document.createElement('b');
  if (event.target?.closest?.('.side-term')) {
    lead.textContent = 'Not a drop target — use the ';
    name.textContent = 'agent terminal';
    sub.textContent = 'A side shell takes no files';
  } else {
    lead.textContent = 'Drop to attach to ';
    name.textContent = session.name || 'this session';
    sub.textContent = 'Added to your draft, any type — a folder pastes its path';
  }
  title.replaceChildren(lead, name);
}

export function initAttachmentDrop() {
  const main = document.querySelector('.main');
  main?.addEventListener('drop', onTerminalDrop, true);
  const upIcon = main?.querySelector('.drop-ic')?.innerHTML || '';
  for (const type of ['dragenter', 'dragover']) main?.addEventListener(type, (event) => repaintVeil(event, upIcon));
  // A file dropped anywhere nothing accepts it would make the browser leave CliDeck for the file. Nothing here
  // does accept it, so say so: no drop effect on dragover, and no navigation on drop.
  window.addEventListener('dragover', (event) => {
    if (!carriesFiles(event) || event.defaultPrevented) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
  });
  window.addEventListener('drop', (event) => { if (carriesFiles(event)) event.preventDefault(); });
}
