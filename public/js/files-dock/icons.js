// Fork: icon templates, formatting and path utilities for the Files dock.
import { el } from '../ui/files.js';
import { svgMarkup } from '../fork-util.js';

const svg = (body) => svgMarkup(body, { strokeWidth: 1.8 });
const FILE_PATH = '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/>';
const FOLDER_PATH = '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>';

export const ICONS = {
  folder: svg(FOLDER_PATH),
  file: svg(FILE_PATH + '<path d="M14 3v5h5"/>'),
  link: svg('<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1"/>'),
  chevron: svg('<path d="M9 6l6 6-6 6"/>'),
  up: svg('<path d="M12 19V5"/><path d="M6 11l6-6 6 6"/>'),
  home: svg('<path d="M4 11l8-7 8 7"/><path d="M6 10v10h12V10"/><path d="M10 20v-5h4v5"/>'),
  refresh: svg('<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>'),
  newFolder: svg(FOLDER_PATH + '<path d="M12 10v6M9 13h6"/>'),
  newFile: svg(FILE_PATH + '<path d="M12 11v6M9 14h6"/>'),
  upload: svg('<path d="M12 16V4"/><path d="M7 9l5-5 5 5"/><path d="M5 20h14"/>'),
  download: svg('<path d="M12 4v12"/><path d="M7 11l5 5 5-5"/><path d="M5 20h14"/>'),
  eye: svg('<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>'),
  rename: svg('<path d="M4 20h4L18.5 9.5a2.1 2.1 0 0 0-4-4L4 16z"/>'),
  move: svg('<path d="M5 12h14"/><path d="M13 6l6 6-6 6"/>'),
  trash: svg('<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/>'),
  path: svg('<path d="M5 8l4 4-4 4"/><path d="M12 17h7"/>'),
  collapse: svg('<path d="M9 6l6 6-6 6"/>'),
  expand: svg('<path d="M15 6l-6 6 6 6"/>'),
  close: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
  // git context markers (files-dock/git.js): a branch, and a worktree (a branch beside a second checkout)
  branch: svg('<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="8" r="2"/><path d="M6 7v10"/><path d="M18 10c0 4-6 3-12 7"/>'),
  worktree: svg('<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="8" r="2"/><path d="M6 7v10"/><path d="M18 10c0 4-6 3-12 7"/><path d="M14 17h7M14 21h7"/>'),
};

const iconTemplates = new Map();
export function icon(name, className) {
  let template = iconTemplates.get(name);
  if (!template) {
    template = el('span');
    template.innerHTML = ICONS[name];
    template.setAttribute('aria-hidden', 'true');
    iconTemplates.set(name, template);
  }
  const node = template.cloneNode(true);
  node.className = className || 'fdock-ic';
  return node;
}

export function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  let value = bytes / 1024;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

let dateFormat = null;
export function formatDate(ms) {
  if (!Number.isFinite(ms)) return '';
  dateFormat = dateFormat || new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return dateFormat.format(new Date(ms));
}

export const join = (base, name) => String(base).replace(/[\\/]+$/, '') + '/' + name;
export const parentOf = (path) => {
  const cut = String(path).replace(/[\\/]+$/, '').lastIndexOf('/');
  return cut <= 0 ? '/' : path.slice(0, cut);
};
export const baseName = (path) => String(path).replace(/[\\/]+$/, '').split('/').pop() || '/';
export const rowKind = (entry) => (entry.kind === 'directory' ? 'folder' : entry.symlink ? 'link' : 'file');
export const signature = (entries) => entries.map((e) => `${e.name}\0${e.kind}\0${e.size ?? ''}\0${e.modified ?? ''}\0${e.target ?? ''}`).join('\n');

export function tooltip(entry) {
  const detail = [entry.kind === 'directory' ? 'Folder' : formatSize(entry.size), formatDate(entry.modified)].filter(Boolean).join(' · ');
  return detail ? `${entry.name}\n${detail}` : entry.name;
}

export function ensureTitle(node) {
  if (node && node._row && !node.title) node.title = tooltip(node._row.entry);
}
