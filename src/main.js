import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, Decoration, ViewPlugin, MatchDecorator } from '@codemirror/view';
import { EditorState, EditorSelection, StateField, StateEffect, Compartment } from '@codemirror/state';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxHighlighting, HighlightStyle } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import { autocompletion } from '@codemirror/autocomplete';
import { search, searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import { diffWords } from 'diff';
import { marked } from 'marked';
import { linter, forceLinting, openLintPanel, diagnosticCount, lintKeymap } from '@codemirror/lint';

// ---------- utilities ----------
const $ = (s, el = document) => el.querySelector(s);
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const words = (s) => (s.match(/[A-Za-z0-9À-ɏ'’-]+/g) || []).length;
const fmtDate = (ms) => new Date(ms).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const today = () => new Date().toISOString().slice(0, 10);
function download(name, text, type = 'text/markdown') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function toast(msg) {
  const el = $('#toast'); el.textContent = msg; el.classList.add('show');
  clearTimeout(toast._t); toast._t = setTimeout(() => el.classList.remove('show'), 2600);
}

// ---------- storage ----------
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('folio', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('projects', { keyPath: 'id' });
      r.onsuccess = () => { this.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  tx(mode, fn) {
    return new Promise((res, rej) => {
      const s = this.db.transaction('projects', mode).objectStore('projects');
      const r = fn(s); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
  },
  all() { return this.tx('readonly', (s) => s.getAll()); },
  put(p) { return this.tx('readwrite', (s) => s.put(p)); },
  del(id) { return this.tx('readwrite', (s) => s.delete(id)); },
};

const SETTINGS_KEY = 'folio.settings';
const defaults = {
  theme: 'slate', mode: 'dark', font: 'mono', fontSize: 17, width: 76,
  workerUrl: '', workerToken: '', apiKey: '',
  liveProvider: 'workers-ai', liveModel: '@cf/google/gemma-4-26b-a4b-it',
  deepProvider: 'claude', deepModel: 'claude-sonnet-5-5',
  autoReview: true, reviewOnPause: false, delay: 8, spellcheck: true, words: [], lastProject: null, v: 3,
};
let S = { ...defaults, ...(JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')) };
if ((S.v || 0) < 2) Object.assign(S, { liveProvider: defaults.liveProvider, liveModel: defaults.liveModel, deepProvider: 'claude' });
if ((S.v || 0) < 3) Object.assign(S, { v: 3, reviewOnPause: false, delay: 8, spellcheck: true, words: S.words || [] });
const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(S));

// ---------- model catalogue (relative cost and speed, 1-5) ----------
const MODELS = [
  { id: '@cf/google/gemma-4-26b-a4b-it', provider: 'workers-ai', name: 'Gemma 4 26B', cost: 1, speed: 5, quality: 3, note: 'Open model on Cloudflare. Fast; covered by the free daily allowance.' },
  { id: '@cf/zai-org/glm-4.7-flash', provider: 'workers-ai', name: 'GLM 4.7 Flash', cost: 1, speed: 5, quality: 3, note: 'Open model on Cloudflare. Fast alternative to Gemma.' },
  { id: '@cf/nvidia/nemotron-3-120b-a12b', provider: 'workers-ai', name: 'Nemotron 3 120B', cost: 2, speed: 3, quality: 4, note: 'Larger open model on Cloudflare. Uses the free allowance faster.' },
  { id: 'claude-haiku-5-5', provider: 'claude', name: 'Claude Haiku 5.5', cost: 2, speed: 5, quality: 4, note: 'Fast and cheap Claude model. Billed per use.' },
  { id: 'claude-sonnet-5-5', provider: 'claude', name: 'Claude Sonnet 5.5', cost: 3, speed: 4, quality: 5, note: 'Strong all-rounder; the recommended serious reviewer.' },
  { id: 'claude-opus-5-5', provider: 'claude', name: 'Claude Opus 5.5', cost: 5, speed: 2, quality: 5, note: 'The most capable and most expensive. Best kept for occasional deep reviews.' },
];
const dots = (n) => '●'.repeat(n) + '○'.repeat(5 - n);
const modelInfo = (id) => MODELS.find((m) => m.id === id) || { id, provider: id.startsWith('@cf/') ? 'workers-ai' : 'claude', name: id, cost: 0, speed: 0, quality: 0, note: 'Custom model' };

// ---------- themes ----------
const THEMES = {
  slate: {
    dark: ['#D8DEE9', '#1C1F26', '#343A48', '#E5C07B', '#4C566A', '#81A1C1', '#E5C07B', '#A3BE8C', '#B48EAD', '#88C0D0', '#E06C75'],
    light: ['#2E3440', '#FAFAF7', '#DCE4EE', '#8A5A00', '#A7ADBA', '#3B6EA8', '#8A5A00', '#4F7A3A', '#7A4E8C', '#2F7A8C', '#C0392B'],
  },
  frost: {
    dark: ['#CDD6E4', '#171B22', '#2A3342', '#8FBCDB', '#465264', '#8FBCDB', '#A9C8F0', '#9CC9C1', '#A3AFC2', '#7FB4E0', '#E07A7A'],
    light: ['#26303D', '#F5F8FB', '#D6E2F0', '#2C6BAE', '#A3B0C0', '#2C6BAE', '#1F4F86', '#2E7A72', '#56657A', '#2C6BAE', '#C0392B'],
  },
  dusk: {
    dark: ['#DCD7D2', '#1E1F24', '#3A3640', '#D8A47F', '#57535E', '#C5A3C9', '#D8A47F', '#9FBFA5', '#A9A2B8', '#8FA9D6', '#E2747E'],
    light: ['#2F2C33', '#FAF8F5', '#E7E0EA', '#9A5B34', '#B3ACB6', '#7D5687', '#9A5B34', '#4E7A57', '#6A6378', '#3E66A3', '#B83A45'],
  },
};
const VARS = ['fg', 'bg', 'sel', 'cursor', 'markup', 'accent', 'heading', 'em', 'block', 'link', 'error'];
const FONTS = {
  mono: 'ui-monospace, "Cascadia Code", "JetBrains Mono", Consolas, monospace',
  serif: '"Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif',
  sans: 'system-ui, "Segoe UI", sans-serif',
};
function applyTheme() {
  const pal = THEMES[S.theme][S.mode];
  const r = document.documentElement.style;
  VARS.forEach((v, i) => r.setProperty('--' + v, pal[i]));
  r.setProperty('--efont', FONTS[S.font]);
  r.setProperty('--efs', S.fontSize + 'px');
  r.setProperty('--ewidth', S.width + 'ch');
  document.documentElement.dataset.mode = S.mode;
}

// ---------- project model ----------
const WIKI_TEMPLATES = {
  Characters: '## Summary\n\n## Appearance\n\n## Voice and manner\n\n## Notes\n',
  Locations: '## Summary\n\n## Sights, sounds and smells\n\n## Notes\n',
  Plot: '## What happens\n\n## Why it matters\n\n## Open questions\n',
};
const wikiTemplate = (cat) => WIKI_TEMPLATES[cat] || '## Summary\n\n## Notes\n';

function newProject(title = 'Untitled project') {
  const p = {
    id: uid(), title, created: Date.now(), updated: Date.now(),
    style: 'British English. Past tense, third person. Keep the narrator\'s voice.',
    categories: ['Characters', 'Locations', 'Plot', 'Items', 'Lore'],
    docs: {}, sessionStart: { date: today(), words: null },
  };
  return p;
}
function addDoc(p, d) {
  const doc = { id: uid(), title: 'Untitled', content: '', versions: [], order: Date.now(), parent: null, ...d };
  p.docs[doc.id] = doc; return doc;
}
function seedProject() {
  const p = newProject('My writing');
  const ch = addDoc(p, { kind: 'chapter', title: 'Chapter 1', order: 1 });
  addDoc(p, { kind: 'scene', parent: ch.id, title: 'Welcome', order: 1, content: SEED_TEXT });
  addDoc(p, { kind: 'wiki', category: 'Characters', title: 'Example character', content: '## Summary\nA sample wiki entry. Mention [[Example character]] in a scene and it will show up in the Wiki tab.\n\n## Notes\n' });
  return p;
}
const SEED_TEXT = __SEED__;

const children = (p, parent, kind) => Object.values(p.docs).filter((d) => d.parent === parent && (!kind || d.kind === kind)).sort((a, b) => a.order - b.order);
const wikiOf = (p, cat) => Object.values(p.docs).filter((d) => d.kind === 'wiki' && d.category === cat).sort((a, b) => a.title.localeCompare(b.title));
const manuscriptDocs = (p) => children(p, null, 'chapter').flatMap((c) => [c, ...children(p, c.id, 'scene')]).concat(children(p, null, 'scene'));
const projectWords = (p) => manuscriptDocs(p).reduce((n, d) => n + words(d.content), 0);

// ---------- app state ----------
let projects = [];
let P = null;          // current project
let cur = null;        // current doc
let saveTimer = null;
let rightTab = 'cowriter';

function persist() {
  if (!P) return;
  clearTimeout(saveTimer);
  delete P._seed;
  $('#savestate').textContent = 'Saving…';
  saveTimer = setTimeout(async () => {
    P.updated = Date.now();
    await DB.put(P);
    $('#savestate').textContent = 'Saved';
    scheduleSync();
  }, 600);
}

// ---------- central sync (Cloudflare D1 via the Worker) ----------
let syncTimer = null, syncing = false, applyingRemote = false;
const syncOn = () => !!(S.workerUrl && S.workerToken);
const strHash = (str) => { let h = 5381; for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0; return (h >>> 0).toString(36) + str.length.toString(36); };
const cleanDoc = (d) => { const o = {}; for (const k of Object.keys(d)) if (k[0] !== '_' && k !== 'updated') o[k] = d[k]; return o; };
const hashDoc = (d) => strHash(JSON.stringify(cleanDoc(d)));
const metaOf = (p) => ({ title: p.title, style: p.style, categories: p.categories, collapsed: p.collapsed || [], created: p.created, words: p.words || [] });
const hashMeta = (m) => strHash(JSON.stringify(m));
function setSync(text) { const el = $('#syncstate'); if (el) el.textContent = text; }
async function api(method, path, body) {
  const res = await fetch(workerBase() + path, { method, headers: workerHeaders(), body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data?.error?.message || `Sync failed (${res.status})`); e.status = res.status; throw e; }
  return data;
}
function scheduleSync(ms = 2000) {
  clearTimeout(syncTimer);
  if (!syncOn() || !P) return;
  syncTimer = setTimeout(() => pushProject(P).catch(syncError), ms);
}
function syncError(e) { setSync(e.status === 401 ? 'Sync: wrong token' : navigator.onLine ? 'Sync error: ' + e.message : 'Offline · saved on this device'); }

async function pushProject(p) {
  if (!syncOn()) return;
  const st = p._sync || (p._sync = { hashes: {}, meta: '', lastSync: 0 });
  const docs = [], hashes = {};
  for (const d of Object.values(p.docs)) { const h = hashDoc(d); hashes[d.id] = h; if (st.hashes[d.id] !== h) docs.push(cleanDoc(d)); }
  const deleted = Object.keys(st.hashes).filter((id) => !p.docs[id]);
  const meta = metaOf(p), mh = hashMeta(meta);
  if (!docs.length && !deleted.length && mh === st.meta && st.lastSync) { setSync('Synced'); return; }
  setSync('Syncing…');
  const r = await api('PUT', '/data/projects/' + p.id, { meta, docs, deleted });
  for (const d of docs) st.hashes[d.id] = hashes[d.id];
  for (const id of deleted) delete st.hashes[id];
  st.meta = mh; st.lastSync = r.updated;
  await DB.put(p);
  setSync('Synced ' + new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }));
}

function mergeRemote(p, remote) {
  const st = p._sync || (p._sync = { hashes: {}, meta: '', lastSync: 0 });
  let touchedCurrent = false;
  const remoteIds = new Set();
  for (const rd of remote.docs) {
    remoteIds.add(rd.id);
    const rclean = cleanDoc(rd), rh = hashDoc(rclean), local = p.docs[rd.id];
    if (!local) { if (!(rd.id in st.hashes)) { p.docs[rd.id] = rclean; st.hashes[rd.id] = rh; } continue; }
    const lh = hashDoc(local);
    if (lh === rh) { st.hashes[rd.id] = rh; continue; }
    const localChanged = st.hashes[rd.id] !== lh, remoteChanged = st.hashes[rd.id] !== rh;
    if (remoteChanged && !localChanged) {
      for (const k of Object.keys(local)) if (k[0] !== '_') delete local[k];
      Object.assign(local, rclean); st.hashes[rd.id] = rh;
      if (cur === local) touchedCurrent = true;
    } else if (remoteChanged && localChanged) {
      local.versions = local.versions || [];
      local.versions.push({ id: uid(), name: 'From another device · ' + fmtDate(Date.now()), at: Date.now(), content: rclean.content });
    }
  }
  for (const id of Object.keys(st.hashes)) {
    if (!remoteIds.has(id) && p.docs[id] && hashDoc(p.docs[id]) === st.hashes[id]) {
      if (cur && cur.id === id) cur = null;
      delete p.docs[id]; delete st.hashes[id];
    }
  }
  const rmh = hashMeta(remote.meta);
  if (rmh !== st.meta && hashMeta(metaOf(p)) === st.meta) { Object.assign(p, remote.meta); st.meta = rmh; }
  else if (!st.meta) st.meta = rmh === hashMeta(metaOf(p)) ? rmh : '';
  return touchedCurrent;
}

async function pullProject(p) {
  let remote;
  try { remote = await api('GET', '/data/projects/' + p.id); }
  catch (e) { if (e.status === 404) return false; throw e; }
  const touched = mergeRemote(p, remote);
  await DB.put(p);
  if (p === P) {
    if (!cur || !P.docs[cur.id]) { cur = null; loadDoc(firstDoc()); }
    else if (touched && view.state.doc.toString() !== cur.content) {
      applyingRemote = true;
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: cur.content } });
      applyingRemote = false;
      $('#doctitle').value = cur.title;
    }
    renderTree(); renderStatus(); renderProjectPicker();
  }
  return true;
}

async function syncAll() {
  if (!syncOn() || syncing) return;
  syncing = true; setSync('Syncing…');
  try {
    const { projects: remote } = await api('GET', '/data/projects');
    const remoteIds = new Set(remote.map((r) => r.id));
    const seeds = remote.length ? projects.filter((p) => p._seed && !remoteIds.has(p.id)) : [];
    for (const r of remote) {
      if (projects.some((p) => p.id === r.id)) continue;
      const full = await api('GET', '/data/projects/' + r.id);
      const p = { id: r.id, ...full.meta, docs: {}, sessionStart: { date: today(), words: null }, _sync: { hashes: {}, meta: '', lastSync: 0 } };
      mergeRemote(p, full); p._sync.meta = hashMeta(full.meta); p._sync.lastSync = full.updated;
      await DB.put(p); projects.push(p);
    }
    for (const sp of seeds) {
      await DB.del(sp.id); projects = projects.filter((x) => x !== sp);
      if (sp === P) { P = projects[0]; cur = null; S.lastProject = P.id; saveSettings(); loadDoc(firstDoc()); }
    }
    for (const p of [...projects]) {
      if (!remoteIds.has(p.id) && p._sync?.lastSync && (p.updated || 0) <= p._sync.lastSync + 5000 && projects.length > 1) {
        await DB.del(p.id); projects = projects.filter((x) => x !== p);
        if (p === P) { P = projects[0]; cur = null; loadDoc(firstDoc()); }
        continue;
      }
      if (remoteIds.has(p.id)) await pullProject(p);
      await pushProject(p);
    }
    renderProjectPicker(); renderTree();
    setSync('Synced ' + new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }));
  } catch (e) { syncError(e); }
  finally { syncing = false; }
}

// ---------- local spelling, grammar and punctuation (Harper, no AI) ----------
const HARPER = new URL('harper/', location.href).href;
let harper = null, harperState = 'off';
const ignored = new Set();
async function loadHarper() {
  if (harper || harperState === 'loading') return harper;
  harperState = 'loading'; renderCheckState();
  try {
    const idx = HARPER + 'index.js', bin = HARPER + 'binary.js';
    const [{ LocalLinter, Dialect }, { binary }] = await Promise.all([import(idx), import(bin)]);
    const l = new LocalLinter({ binary });
    await l.setup();
    await l.setDialect(Dialect.British);
    try {
      const cfg = await binary.getDefaultLintConfig();
      for (const k of Object.keys(cfg)) if (/ctrl/i.test(k)) cfg[k] = false;
      Object.assign(cfg, { UseTitleCase: false, OxfordComma: false });
      await l.setLintConfig(cfg);
    } catch (e) { console.warn('Harper config', e); }
    if (S.words.length) await l.importWords(S.words);
    harper = l; harperState = 'ready';
  } catch (e) {
    console.warn('Harper failed to load', e); harperState = 'failed';
  }
  renderCheckState();
  if (view) { view.dispatch({ effects: nativeSpell.reconfigure(nativeSpellExt()) }); relintNow(); }
  return harper;
}
const nativeSpell = new Compartment();
const relint = StateEffect.define();
function relintNow() { if (!view) return; view.dispatch({ effects: relint.of(null) }); forceLinting(view); }
const nativeSpellExt = () => EditorView.contentAttributes.of({ spellcheck: S.spellcheck && harperState === 'failed' ? 'true' : 'false', lang: 'en-GB' });
function charToUtf16(text) {
  if (!/[\uD800-\uDFFF]/.test(text)) return (i) => i;
  const map = []; let u = 0;
  for (const ch of text) { map.push(u); u += ch.length; }
  map.push(u);
  return (i) => map[Math.min(i, map.length - 1)];
}
const SEVERITY = { Spelling: 'error', Grammar: 'warning', Agreement: 'warning', Punctuation: 'warning', Capitalization: 'warning', Repetition: 'warning', WordChoice: 'info', Style: 'info', Readability: 'info', Formatting: 'info', Miscellaneous: 'info', Enhancement: 'info', Usage: 'warning' };
async function harperSource(v) {
  if (!S.spellcheck) return [];
  const h = harper || await loadHarper();
  if (!h) return [];
  const text = v.state.doc.toString();
  await syncWikiWords(h);
  // read [[Name]]'s as [[Name's]] so possessives after links aren't flagged (same length, so positions still line up)
  const masked = text.replace(/\]\](['’]s)\b/g, (m, poss) => poss + ']]');
  const lints = await h.lint(masked, { language: 'markdown' });
  const conv = charToUtf16(text);
  const out = [];
  for (const l of lints) {
    const sp = l.span(), from = conv(sp.start), to = conv(sp.end);
    if (to > v.state.doc.length || from >= to) continue;
    const kind = l.lint_kind(), word = text.slice(from, to);
    if (/^ctrl$/i.test(word) || (word.length === 1 && text[from - 1] === '+')) continue;
    const key = kind + '|' + word;
    if (ignored.has(key)) continue;
    if (kind === 'Spelling' && knownWord(word)) continue;
    const seen = new Set();
    const reps = l.suggestions().map((sg) => sg.get_replacement_text()).filter((r) => !seen.has(r) && seen.add(r)).slice(0, kind === 'Spelling' ? 3 : 2);
    const actions = reps.map((rep, i) => ({
      name: rep ? rep : `Remove “${word.trim()}”`,
      markClass: i === 0 ? 'cm-act-primary' : 'cm-act-alt',
      apply: (view, f, t) => view.dispatch({ changes: { from: f, to: t, insert: rep } }),
    }));
    if (kind === 'Spelling') actions.push({ name: 'Add to dictionary', markClass: 'cm-act-link', apply: () => addWord(word) });
    actions.push({ name: 'Ignore', markClass: 'cm-act-link', apply: () => { ignored.add(key); relintNow(); } });
    const label = kind === 'Spelling' ? 'Spelling' : l.lint_kind_pretty();
    const msg = kind === 'Spelling' ? `Possible misspelling of <b>${esc(word)}</b>` : esc(l.message()).replace(/`([^`]+)`/g, '<b>$1</b>');
    out.push({
      from, to, severity: SEVERITY[kind] || 'warning', message: l.message(), actions,
      renderMessage: () => { const el = document.createElement('span'); el.innerHTML = `<span class="lchip lchip-${SEVERITY[kind] || 'warning'}">${esc(label)}</span>${msg}`; return el; },
    });
  }
  setTimeout(renderCheckState, 0);
  return out;
}
const importedWiki = new Set();
function knownWord(w) {
  const k = w.trim().toLowerCase().replace(/['’]s$/, '');
  if (!k) return false;
  if ((P?.words || []).some((x) => x.toLowerCase() === k) || S.words.some((x) => x.toLowerCase() === k)) return true;
  return wikiEntries().some((d) => namesOf(d).some((n) => n.toLowerCase().split(/\s+/).includes(k)));
}
async function syncWikiWords(h) {
  if (!P) return;
  const fresh = [];
  for (const d of Object.values(P.docs)) {
    if (d.kind !== 'wiki') continue;
    for (const w of namesOf(d).join(' ').split(/[\s,.;:!?()"“”]+/)) if (w && !importedWiki.has(w)) { importedWiki.add(w); fresh.push(w); }
  }
  if (fresh.length) await h.importWords(fresh);
}
async function addWord(w) {
  w = w.trim(); if (!w || !P) return;
  P.words = P.words || [];
  if (!P.words.some((x) => x.toLowerCase() === w.toLowerCase())) { P.words.push(w); persist(); }
  relintNow(); toast(`Added "${w}" to this project's dictionary`);
  if (harper) harper.importWords([w]).catch(() => {});
}
function renderCheckState() {
  const el = $('#checkstate'); if (!el) return;
  if (!S.spellcheck) { el.textContent = 'Checks off'; return; }
  if (harperState === 'loading') { el.textContent = 'Loading checker…'; return; }
  if (harperState === 'failed') { el.textContent = 'Browser spellcheck'; return; }
  const n = view ? diagnosticCount(view.state) : 0;
  el.textContent = n ? `${n} issue${n === 1 ? '' : 's'}` : 'No issues';
}

// ---------- editor ----------
const highlight = HighlightStyle.define([
  { tag: [t.heading1, t.heading2, t.heading3, t.heading4, t.heading5, t.heading6, t.heading], color: 'var(--heading)', fontWeight: '600' },
  { tag: t.emphasis, color: 'var(--em)', fontStyle: 'italic' },
  { tag: t.strong, color: 'var(--em)', fontWeight: '700' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: [t.link, t.url], color: 'var(--link)' },
  { tag: [t.processingInstruction, t.contentSeparator, t.meta], color: 'var(--markup)' },
  { tag: [t.quote, t.monospace], color: 'var(--block)' },
  { tag: t.list, color: 'var(--fg)' },
]);

const wikiLinkDeco = new MatchDecorator({
  regexp: /\[\[([^\]\n]+)\]\]/g,
  decoration: (m) => Decoration.mark({ class: 'cm-wikilink', attributes: { 'data-wiki': m[1] } }),
});
// ---------- wiki entities: names, aliases, selection and highlighting ----------
const aliasList = (d) => (d.aliases || []).map((a) => (typeof a === 'string' ? { name: a, note: '' } : { name: a.name || '', note: a.note || '' })).filter((a) => a.name.trim());
const namesOf = (d) => [d.title, ...aliasList(d).map((a) => a.name)].map((n) => n.trim()).filter(Boolean);
const reEsc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function wikiEntries() { return P ? Object.values(P.docs).filter((d) => d.kind === 'wiki') : []; }
function entityByName(name) {
  const n = name.trim().toLowerCase();
  return wikiEntries().find((d) => namesOf(d).some((x) => x.toLowerCase() === n));
}
function nameRegex(names) {
  const alts = [...names].sort((a, b) => b.length - a.length).map(reEsc).join('|');
  return alts ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${alts})(?![\\p{L}\\p{N}])`, 'giu') : null;
}
function mentions(text, d) {
  const re = nameRegex(namesOf(d)); if (!re) return [];
  const out = []; let m;
  while ((m = re.exec(text))) out.push({ from: m.index, to: m.index + m[0].length });
  return out;
}
const mentionsAny = (text, d) => { const re = nameRegex(namesOf(d)); return !!re && re.test(text); };
function entityAt(state, pos) {
  const line = state.doc.lineAt(pos), rel = pos - line.from, t = line.text;
  const linkRe = /\[\[([^\]\n]+)\]\]/g; let m;
  while ((m = linkRe.exec(t))) if (rel >= m.index && rel <= m.index + m[0].length) return entityByName(m[1]) || null;
  for (const d of wikiEntries()) {
    if (cur && d.id === cur.id) continue;
    for (const r of mentions(t, d)) if (rel >= r.from && rel <= r.to) return d;
  }
  return null;
}
const setEntity = StateEffect.define();
const entityHits = StateField.define({
  create: () => ({ id: null, deco: Decoration.none }),
  update(v, tr) {
    let id = v.id;
    for (const e of tr.effects) if (e.is(setEntity)) id = e.value;
    if (!tr.effects.some((e) => e.is(setEntity)) && !tr.docChanged) return v;
    const d = id && P?.docs[id];
    if (!d) return { id: null, deco: Decoration.none };
    const marks = mentions(tr.state.doc.toString(), d).map((r) => Decoration.mark({ class: 'cm-entity-hit' }).range(r.from, r.to));
    return { id, deco: Decoration.set(marks, true) };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});
let selectedEntity = null;
function selectEntity(d, force = false) {
  const id = d ? d.id : null;
  if (!force && id === (selectedEntity && selectedEntity.id)) return;
  selectedEntity = d || null;
  view.dispatch({ effects: setEntity.of(id) });
  renderWikiCard();
}
marked.setOptions({ gfm: true, breaks: true });
function wikiMarkdown(md) {
  const linked = md.replace(/\[\[([^\]\n]+)\]\]/g, (m, n) => `<a class="wl" data-wiki="${esc(n)}">${esc(n)}</a>`);
  return marked.parse(linked.replace(/<(?!\/?a\b)/g, '&lt;'));
}
function renderWikiCard() {
  const el = $('#wikicard'); const d = selectedEntity && P.docs[selectedEntity.id];
  if (!d) { el.classList.remove('show'); el.innerHTML = ''; return; }
  el.innerHTML = `<div class="wchead"><span class="chip">${esc(d.category)}</span><b>${esc(d.title)}</b><button class="link" data-act="wc-open">Open</button><button class="link" data-act="wc-close" title="Close (Esc)">×</button></div>
    <div class="wcbody md">${d.content.trim() ? wikiMarkdown(d.content) : '<p class="hint">No notes yet.</p>'}</div>`;
  el.classList.add('show');
}

// ---------- alias list editor ----------
function renderAliases() {
  $('#aliaslist').innerHTML = aliasList(cur).map((a, i) => `<div class="arow"><span class="atag">${esc(a.name)}</span><input class="anote" data-i="${i}" value="${esc(a.note)}" placeholder="Note, e.g. Elvish name, what the locals call it"><button class="link" data-rm="${i}" title="Remove">×</button></div>`).join('');
}
function aliasesChanged(rerender = true) {
  persist(); if (rerender) renderAliases();
  if (selectedEntity) selectEntity(selectedEntity, true);
  relintNow();
}
function addAlias(v) {
  const name = v.replace(/,/g, ' ').trim(); if (!name || !cur || cur.kind !== 'wiki') return;
  const clash = entityByName(name);
  if (clash && clash.id !== cur.id) return toast(`"${name}" already belongs to ${clash.title}`);
  if (namesOf(cur).some((x) => x.toLowerCase() === name.toLowerCase())) return;
  cur.aliases = [...aliasList(cur), { name, note: '' }]; aliasesChanged();
  document.querySelector(`.anote[data-i="${cur.aliases.length - 1}"]`)?.focus();
}
function removeAlias(i) { cur.aliases = aliasList(cur).filter((_, j) => j !== i); aliasesChanged(); }

// ---------- new [[links]] become wiki entries ----------
const dismissedLinks = new Set();
let linkTimer = null, pendingLink = null;
function checkNewLink() {
  clearTimeout(linkTimer);
  linkTimer = setTimeout(() => {
    if (!cur) return;
    const st = view.state, head = st.selection.main.head, line = st.doc.lineAt(head), rel = head - line.from;
    const re = /\[\[([^\]\n]+)\]\]/g; let m, found = null;
    while ((m = re.exec(line.text))) {
      const end = m.index + m[0].length, name = m[1].trim();
      if (rel > m.index && rel < end) return;
      if (end <= rel + 3 && name && !entityByName(name) && !dismissedLinks.has(name.toLowerCase())) found = { name, pos: line.from + m.index };
    }
    if (found) showLinkPrompt(found); else hideLinkPrompt();
  }, 500);
}
function showLinkPrompt({ name, pos }) {
  pendingLink = name;
  const el = $('#linkprompt');
  const opts = wikiEntries().sort((a, b) => a.title.localeCompare(b.title)).map((d) => `<option value="${d.id}">${esc(d.title)}</option>`).join('');
  el.innerHTML = `<div class="lphead">Add <b>${esc(name)}</b> to the wiki</div>
    <div class="lpcats">${P.categories.map((c) => `<button data-lp="cat" data-cat="${esc(c)}">${esc(c)}</button>`).join('')}<button data-lp="newcat" class="subtle">+ New category</button></div>
    ${opts ? `<div class="lpalias"><select id="lpalias"><option value="">…or make it another name for</option>${opts}</select></div>` : ''}
    <div class="lpfoot"><button data-lp="dismiss" class="link">Not now</button></div>`;
  const c = view.coordsAtPos(pos);
  el.style.left = Math.min(window.innerWidth - 340, Math.max(8, (c?.left ?? 300))) + 'px';
  el.style.top = Math.min(window.innerHeight - 220, (c?.bottom ?? 120) + 8) + 'px';
  el.classList.add('show');
}
function hideLinkPrompt() { $('#linkprompt').classList.remove('show'); pendingLink = null; }
function createFromLink(category) {
  const name = pendingLink; if (!name) return;
  if (!P.categories.includes(category)) P.categories.push(category);
  const d = addDoc(P, { kind: 'wiki', category, title: name, content: wikiTemplate(category) });
  persist(); renderTree(); hideLinkPrompt(); relintNow();
  selectEntity(d); toast(`Added ${name} to ${category}`); view.focus(); checkNewLink();
}
function linkPromptClick(e) {
  const b = e.target.closest('[data-lp]'); if (!b) return;
  const a = b.dataset.lp;
  if (a === 'cat') createFromLink(b.dataset.cat);
  if (a === 'newcat') { const c = prompt('New category name (e.g. Factions, Creatures, Events)'); if (c && c.trim()) createFromLink(c.trim()); }
  if (a === 'dismiss') { dismissedLinks.add((pendingLink || '').toLowerCase()); hideLinkPrompt(); view.focus(); checkNewLink(); }
}
function linkAliasPicked(e) {
  const d = P.docs[e.target.value]; const name = pendingLink; if (!d || !name) return;
  d.aliases = [...aliasList(d), { name, note: '' }]; persist(); hideLinkPrompt(); relintNow();
  selectEntity(d, true); toast(`${name} is now another name for ${d.title}`); view.focus(); checkNewLink();
}

const wikiLinks = ViewPlugin.fromClass(class {
  constructor(v) { this.decorations = wikiLinkDeco.createDeco(v); }
  update(u) { this.decorations = wikiLinkDeco.updateDeco(u, this.decorations); }
}, {
  decorations: (v) => v.decorations,
  eventHandlers: {
    mousedown(e) {
      const el = e.target.closest?.('.cm-wikilink');
      if (el && (e.ctrlKey || e.metaKey)) { e.preventDefault(); openWikiByName(el.dataset.wiki); return true; }
    },
  },
});

function wikiCompletion(ctx) {
  const m = ctx.matchBefore(/\[\[[^\]\n]*/);
  if (!m || !P) return null;
  return {
    from: m.from + 2,
    options: wikiEntries().flatMap((d) => namesOf(d).map((n, i) => ({ label: n, detail: i ? '→ ' + d.title : d.category, apply: n + ']]' }))),
    validFor: /^[^\]\n]*$/,
  };
}

// suggestion underlines
const setSugg = StateEffect.define();
const suggField = StateField.define({
  create: () => Decoration.none,
  update(set, tr) {
    set = set.map(tr.changes);
    for (const e of tr.effects) if (e.is(setSugg)) set = e.value;
    if (tr.docChanged) {
      const doc = tr.state.doc;
      set = set.update({ filter: (f, to, d) => doc.sliceString(f, to) === d.spec.quote });
    }
    return set;
  },
  provide: (f) => EditorView.decorations.from(f),
});
const suggMark = (s) => Decoration.mark({ class: 'cm-sugg cm-sugg-' + s.type, id: s.id, quote: s.quote, attributes: { 'data-sid': s.id } });

const editorTheme = EditorView.theme({
  '&': { height: '100%', color: 'var(--fg)', backgroundColor: 'transparent', fontSize: 'var(--efs)' },
  '.cm-scroller': { fontFamily: 'var(--efont)', lineHeight: '1.75', padding: '28px 0 40vh', paddingLeft: 'max(0px, calc((100% - var(--ewidth) - 90px) / 2))' },
  '.cm-content': { caretColor: 'var(--cursor)', maxWidth: 'var(--ewidth)', paddingRight: '24px' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--cursor)', borderLeftWidth: '2px' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': { backgroundColor: 'var(--sel) !important' },
  '.cm-gutters': { backgroundColor: 'transparent', color: 'var(--markup)', border: 'none', fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '12px' },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 14px 0 18px', minWidth: '44px', lineHeight: 'calc(var(--efs) * 1.75)' },
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--fg) 4%, transparent)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--accent)' },
  '.cm-searchMatch': { backgroundColor: 'color-mix(in srgb, var(--accent) 30%, transparent)' },
  '.cm-tooltip': { backgroundColor: 'var(--panel2)', color: 'var(--fg)', border: '1px solid var(--line)' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: 'var(--sel)', color: 'var(--fg)' },
  '.cm-panels': { backgroundColor: 'var(--panel2)', color: 'var(--fg)' },
  '.cm-entity-hit': { backgroundColor: 'color-mix(in srgb, var(--heading) 22%, transparent)', borderRadius: '3px', boxShadow: '0 0 0 1px color-mix(in srgb, var(--heading) 45%, transparent)' },
  '.cm-lintRange-error': { backgroundImage: 'none', textDecoration: 'underline wavy var(--error)', textDecorationSkipInk: 'none', textUnderlineOffset: '4px' },
  '.cm-lintRange-warning': { backgroundImage: 'none', textDecoration: 'underline wavy var(--accent)', textDecorationSkipInk: 'none', textUnderlineOffset: '4px' },
  '.cm-lintRange-info': { backgroundImage: 'none', textDecoration: 'underline dotted var(--markup)', textUnderlineOffset: '4px' },
  '.cm-tooltip-lint': { padding: '4px 0', maxWidth: '480px' },
  '.cm-diagnostic-error': { borderLeftColor: 'var(--error)' }, '.cm-diagnostic-warning': { borderLeftColor: 'var(--accent)' }, '.cm-diagnostic-info': { borderLeftColor: 'var(--markup)' },
  '.cm-diagnostic': { padding: '8px 12px 10px', borderLeftWidth: '3px', fontFamily: 'system-ui, sans-serif', fontSize: '13px', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px' },
  '.cm-diagnosticText': { flexBasis: '100%', marginBottom: '4px', lineHeight: '1.5' },
  '.cm-diagnosticText b': { fontWeight: '600', color: 'var(--fg)' },
  '.lchip': { display: 'inline-block', fontSize: '10px', textTransform: 'uppercase', letterSpacing: '.07em', padding: '1px 7px', borderRadius: '10px', marginRight: '8px', background: 'var(--panel2)', verticalAlign: '1px' },
  '.lchip-error': { color: 'var(--error)' }, '.lchip-warning': { color: 'var(--accent)' }, '.lchip-info': { color: 'var(--dim)' },
  '.cm-diagnosticAction': { font: 'inherit', fontSize: '13px', cursor: 'pointer', borderRadius: '6px', padding: '3px 10px', margin: '0', border: '1px solid var(--line)', backgroundColor: 'transparent', color: 'var(--fg)' },
  '.cm-diagnosticAction u': { textDecoration: 'none' },
  '.cm-diagnosticAction:hover': { backgroundColor: 'var(--sel)' },
  '.cm-diagnosticAction.cm-act-primary': { backgroundColor: 'var(--accent)', borderColor: 'var(--accent)', color: 'var(--bg)', fontWeight: '600' },
  '.cm-diagnosticAction.cm-act-primary:hover': { filter: 'brightness(1.08)', backgroundColor: 'var(--accent)' },
  '.cm-diagnosticAction.cm-act-link': { border: 'none', padding: '3px 4px', color: 'var(--dim)', fontSize: '12px' },
  '.cm-diagnosticAction.cm-act-link:hover': { color: 'var(--fg)', backgroundColor: 'transparent', textDecoration: 'underline' },
  '.cm-diagnosticSource': { display: 'none' },
});

// typing a bracket, quote or Markdown mark with text selected wraps the selection instead of replacing it
const WRAP = { '(': ['(', ')'], '[': ['[[', ']]'], '{': ['{', '}'], '"': ['"', '"'], "'": ["'", "'"], '“': ['“', '”'], '‘': ['‘', '’'], '*': ['*', '*'], '_': ['_', '_'], '`': ['`', '`'], '~': ['~~', '~~'] };
const wrapSelection = EditorView.inputHandler.of((view, from, to, text) => {
  const pair = WRAP[text];
  const sel = view.state.selection;
  if (!pair || sel.ranges.every((r) => r.empty)) return false;
  view.dispatch(view.state.changeByRange((r) => {
    if (r.empty) return { changes: { from: r.from, insert: text }, range: EditorSelection.cursor(r.from + text.length) };
    return {
      changes: [{ from: r.from, insert: pair[0] }, { from: r.to, insert: pair[1] }],
      range: EditorSelection.range(r.from + pair[0].length, r.to + pair[0].length),
    };
  }), { userEvent: 'input.type' });
  return true;
});

const editable = new Compartment();
let view;
function makeEditor() {
  view = new EditorView({
    parent: $('#editor'),
    state: EditorState.create({ doc: '', extensions: baseExtensions() }),
  });
}
function baseExtensions() {
  return [
    lineNumbers(), highlightActiveLine(), highlightActiveLineGutter(), drawSelection(), history(),
    EditorView.lineWrapping, markdown({ base: markdownLanguage }), syntaxHighlighting(highlight),
    search({ top: true }), highlightSelectionMatches(),
    autocompletion({ override: [wikiCompletion], icons: false }),
    keymap.of([
      { key: 'Mod-Enter', run: () => { reviewParagraph(true); return true; } },
      { key: 'Mod-Shift-Enter', run: () => { reviewDocument(); return true; } },
      { key: 'Mod-s', run: () => { saveDraftPrompt(); return true; } },
      { key: 'Mod-.', run: () => { toggleFocus(); return true; } },
      { key: 'Mod-Shift-o', run: () => { enterPlan(cur?.parent); return true; } },
      { key: 'Mod-Shift-p', run: () => { openBook(); return true; } },
      ...defaultKeymap, ...historyKeymap, ...searchKeymap, ...lintKeymap, indentWithTab,
    ]),
    wrapSelection, wikiLinks, entityHits, suggField, editorTheme, editable.of(EditorView.editable.of(true)),
    linter(harperSource, { delay: 500, needsRefresh: (u) => u.transactions.some((tr) => tr.effects.some((e) => e.is(relint))) }), nativeSpell.of(nativeSpellExt()),
    EditorView.updateListener.of(onEditorUpdate),
  ];
}

function loadDoc(doc) {
  if (doc && doc.kind === 'chapter') return enterPlan(doc.id);
  if (cur && view) cur.content = view.state.doc.toString();
  cur = doc;
  setMode('write', false);
  suggestions = []; lastReviewed = '';
  view.setState(EditorState.create({ doc: doc.content, extensions: baseExtensions() }));
  $('#doctitle').value = doc.title;
  const parentCh = doc.parent && P.docs[doc.parent];
  $('#dockind').textContent = doc.kind === 'wiki' ? doc.category : parentCh ? parentCh.title : 'Scene';
  $('#scenebar').classList.toggle('show', doc.kind === 'scene');
  if (doc.kind === 'scene') { $('#sb-syn').value = doc.synopsis || ''; $('#sb-status').value = doc.status || 'idea'; }
  hideLinkPrompt();
  const wb = $('#wikibar'); wb.classList.toggle('show', doc.kind === 'wiki');
  if (doc.kind === 'wiki') renderAliases();
  if (selectedEntity && !P.docs[selectedEntity.id]) selectedEntity = null;
  if (selectedEntity) view.dispatch({ effects: setEntity.of(selectedEntity.id) });
  renderWikiCard();
  renderTree(); renderStatus(); renderRight();
  view.focus();
}

function onEditorUpdate(u) {
  if (u.docChanged && cur && applyingRemote) { cur.content = u.state.doc.toString(); renderStatus(); return; }
  if (u.docChanged && cur) {
    cur.content = u.state.doc.toString();
    autoVersion(cur);
    persist(); renderStatus();
    if (rightTab === 'outline') renderOutline();
    const newPara = u.transactions.some((tr) => tr.isUserEvent('input') && (() => { let nl = false; tr.changes.iterChanges((a, b, c, d, ins) => { if (ins.toString().includes('\n')) nl = true; }); return nl; })());
    newPara ? reviewSoon() : scheduleReview();
  }
  if (u.docChanged || u.transactions.some((tr) => tr.effects.some((e) => e.is(setSugg)))) syncSuggestionList();
  if (u.selectionSet && rightTab === 'outline') highlightOutline();
  if (u.selectionSet && u.transactions.some((tr) => tr.isUserEvent('select'))) {
    const d = entityAt(u.state, u.state.selection.main.head);
    if (d && d.id !== cur?.id) selectEntity(d);
  }
  if (u.docChanged && selectedEntity) queueMicrotask(renderWikiCard);
  if (u.docChanged && u.transactions.some((tr) => tr.isUserEvent('input'))) checkNewLink();
}

// ---------- tree ----------
function renderTree() {
  const el = $('#tree');
  let h = `<div class="sect"><span>Manuscript</span><span class="acts"><button data-act="add-chapter" title="New chapter">+ chapter</button><button data-act="add-scene-root" title="New scene outside a chapter">+ scene</button></span></div>`;
  const row = (d, cls, extra = '') => `<div class="row ${cls} ${cur && cur.id === d.id && mode === 'write' ? 'on' : ''}" data-id="${d.id}" ${d.synopsis ? `title="${esc(d.synopsis)}"` : ''}>${d.kind === 'scene' ? `<span class="sdot st-${d.status || 'idea'}"></span>` : ''}<span class="t">${esc(d.title)}</span><span class="wc">${words(d.content) || ''}</span><span class="acts">${extra}<button data-act="up" title="Move up">↑</button><button data-act="down" title="Move down">↓</button><button data-act="rename" title="Rename">✎</button><button data-act="delete" title="Delete">×</button></span></div>`;
  for (const ch of children(P, null, 'chapter')) {
    const n = children(P, ch.id, 'scene').reduce((a, sc) => a + words(sc.content), 0);
    h += row({ ...ch, content: '' }, 'chapter', `<button data-act="add-scene" title="New scene in this chapter">+</button>`).replace('<span class="wc"></span>', `<span class="wc">${n || ''}</span>`);
    for (const sc of children(P, ch.id, 'scene')) h += row(sc, 'scene indent');
  }
  for (const sc of children(P, null, 'scene')) h += row(sc, 'scene');
  h += `<div class="sect wikisect"><span>Wiki</span><span class="acts"><button data-act="add-category" title="New category">+ category</button></span></div>`;
  for (const cat of P.categories) {
    const open = !(P.collapsed || []).includes(cat);
    h += `<div class="row cat" data-cat="${esc(cat)}"><span class="t">${open ? '▾' : '▸'} ${esc(cat)}</span><span class="wc">${wikiOf(P, cat).length || ''}</span><span class="acts"><button data-act="add-entry" title="New entry">+</button><button data-act="rename-cat" title="Rename">✎</button><button data-act="delete-cat" title="Delete">×</button></span></div>`;
    if (open) for (const w of wikiOf(P, cat)) h += row(w, 'wiki indent');
  }
  el.innerHTML = h;
}

function treeClick(e) {
  const btn = e.target.closest('button');
  const rowEl = e.target.closest('.row');
  const act = btn?.dataset.act;
  const id = rowEl?.dataset.id;
  const cat = rowEl?.dataset.cat;
  const doc = id && P.docs[id];
  if (act === 'add-chapter') { const t = prompt('Chapter title', 'New chapter'); if (t) { const d = addDoc(P, { kind: 'chapter', title: t }); persist(); loadDoc(addDoc(P, { kind: 'scene', parent: d.id, title: 'Scene 1', status: 'idea' })); } return; }
  if (act === 'add-scene-root') { const t = prompt('Scene title', 'New scene'); if (t) { persist(); loadDoc(addDoc(P, { kind: 'scene', title: t })); } return; }
  if (act === 'add-scene') { const t = prompt('Scene title', 'New scene'); if (t) { persist(); loadDoc(addDoc(P, { kind: 'scene', parent: id, title: t })); } return; }
  if (act === 'add-category') { const t = prompt('Category name (e.g. Factions, Timeline, Research)'); if (t && !P.categories.includes(t)) { P.categories.push(t); persist(); renderTree(); } return; }
  if (act === 'add-entry') { const t = prompt(`New ${cat} entry`); if (t) { persist(); loadDoc(addDoc(P, { kind: 'wiki', category: cat, title: t, content: wikiTemplate(cat) })); } return; }
  if (act === 'rename-cat') {
    const t = prompt('Rename category', cat); if (t && t !== cat) {
      P.categories = P.categories.map((c) => (c === cat ? t : c));
      Object.values(P.docs).forEach((d) => { if (d.category === cat) d.category = t; });
      persist(); renderTree();
    } return;
  }
  if (act === 'delete-cat') {
    const n = wikiOf(P, cat).length;
    if (confirm(n ? `Delete "${cat}" and its ${n} entries?` : `Delete "${cat}"?`)) {
      wikiOf(P, cat).forEach((d) => delete P.docs[d.id]);
      P.categories = P.categories.filter((c) => c !== cat);
      if (cur && !P.docs[cur.id]) cur = null, loadDoc(firstDoc());
      persist(); renderTree();
    } return;
  }
  if (act === 'rename' && doc) { const t = prompt('Rename', doc.title); if (t) { doc.title = t; if (cur === doc) $('#doctitle').value = t; persist(); renderTree(); } return; }
  if (act === 'delete' && doc) {
    const kids = children(P, doc.id);
    if (confirm(kids.length ? `Delete "${doc.title}" and its ${kids.length} scenes?` : `Delete "${doc.title}"?`)) {
      kids.forEach((k) => delete P.docs[k.id]); delete P.docs[doc.id];
      if (!P.docs[cur?.id]) { cur = null; loadDoc(firstDoc()); }
      persist(); renderTree();
    } return;
  }
  if ((act === 'up' || act === 'down') && doc) {
    const sibs = doc.kind === 'wiki' ? wikiOf(P, doc.category) : children(P, doc.parent, doc.kind);
    const i = sibs.indexOf(doc), j = act === 'up' ? i - 1 : i + 1;
    if (j >= 0 && j < sibs.length) { const o = sibs[j].order; sibs[j].order = doc.order; doc.order = o; persist(); renderTree(); }
    return;
  }
  if (cat && !btn) { P.collapsed = P.collapsed || []; P.collapsed = P.collapsed.includes(cat) ? P.collapsed.filter((c) => c !== cat) : [...P.collapsed, cat]; persist(); renderTree(); return; }
  if (doc && !btn) return doc.kind === 'chapter' ? enterPlan(doc.id) : loadDoc(doc);
}
function firstDoc() {
  const m = manuscriptDocs(P);
  return m.find((d) => d.kind === 'scene') || Object.values(P.docs).find((d) => d.kind !== 'chapter') || addDoc(P, { kind: 'scene', title: 'Scene 1', status: 'idea' });
}
function openWikiByName(name) {
  const d = entityByName(name);
  if (d) return loadDoc(d);
  const cat = prompt(`No wiki entry called "${name}". Create it in which category?\n${P.categories.join(', ')}`, P.categories[0]);
  if (cat) { if (!P.categories.includes(cat)) P.categories.push(cat); persist(); loadDoc(addDoc(P, { kind: 'wiki', category: cat, title: name, content: wikiTemplate(cat) })); }
}

// ---------- Plan and Write modes ----------
// Chapters are containers with a plan (synopsis). Scenes hold the prose, plus their own synopsis and status.
let mode = 'write';
const STATUS = { idea: 'Idea', drafting: 'Drafting', revised: 'Revised', done: 'Done' };
function migrateChapters(p) {
  for (const d of Object.values(p.docs)) if (d.kind === 'chapter' && d.content && d.content.trim() && !d.synopsis) { d.synopsis = d.content.trim(); d.content = ''; }
}
function setMode(m, render = true) {
  mode = m;
  document.body.classList.toggle('planmode', m === 'plan');
  document.querySelectorAll('#modeswitch button').forEach((b) => b.classList.toggle('on', b.dataset.mode === m));
  if (m === 'plan') { $('#doctitle').value = P.title; $('#dockind').textContent = 'Plan'; hideLinkPrompt(); }
  else if (cur) { $('#doctitle').value = cur.title; }
  if (render) { renderTree(); if (m === 'plan') renderPlan(); else view.focus(); }
}
function enterPlan(chapterId) {
  if (cur && view) cur.content = view.state.doc.toString();
  setMode('plan');
  if (chapterId) setTimeout(() => document.querySelector(`.pch[data-id="${chapterId}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' }), 30);
}
function renderPlan() {
  const card = (sc) => `<div class="pcard st-${sc.status || 'idea'}" data-id="${sc.id}">
      <div class="pchead"><span class="sdot st-${sc.status || 'idea'}"></span><input class="ptitle" data-f="title" value="${esc(sc.title)}"></div>
      <textarea data-f="synopsis" rows="4" placeholder="What happens? Whose point of view? What changes by the end?">${esc(sc.synopsis || '')}</textarea>
      <div class="pcfoot"><select data-f="status">${Object.entries(STATUS).map(([k, v]) => `<option value="${k}" ${(sc.status || 'idea') === k ? 'selected' : ''}>${v}</option>`).join('')}</select><span class="pwc">${words(sc.content).toLocaleString()} words</span><span class="sp"></span><button class="link" data-pa="left" title="Move earlier">←</button><button class="link" data-pa="right" title="Move later">→</button><button class="link" data-pa="del" title="Delete scene">×</button><button class="primary small" data-pa="write">Write</button></div>
    </div>`;
  const chapter = (ch, i) => {
    const scenes = children(P, ch.id, 'scene'); const n = scenes.reduce((a, s) => a + words(s.content), 0);
    return `<section class="pch" data-id="${ch.id}">
      <div class="pchhead"><span class="pnum">Chapter ${i + 1}</span><input class="pchtitle" data-f="title" value="${esc(ch.title)}"><span class="pwc">${scenes.length} scene${scenes.length === 1 ? '' : 's'} · ${n.toLocaleString()} words</span><span class="sp"></span><button class="link" data-pa="up" title="Move chapter up">↑</button><button class="link" data-pa="down" title="Move chapter down">↓</button><button class="link" data-pa="delch" title="Delete chapter">×</button></div>
      <textarea class="pchsyn" data-f="synopsis" rows="2" placeholder="Chapter plan: what this chapter does in the story">${esc(ch.synopsis || '')}</textarea>
      <div class="pcards">${scenes.map(card).join('')}<button class="padd" data-pa="addscene">+ Add scene</button></div>
    </section>`;
  };
  const loose = children(P, null, 'scene');
  const done = manuscriptDocs(P).filter((d) => d.kind === 'scene');
  const counts = Object.keys(STATUS).map((k) => `${done.filter((d) => (d.status || 'idea') === k).length} ${STATUS[k].toLowerCase()}`).join(' · ');
  $('#planview').innerHTML = `<div class="planinner">
    <div class="phead"><div><b>${esc(P.title)}</b><span class="pwc">${projectWords(P).toLocaleString()} words · ${counts}</span></div>
    <p class="hint">Plan here: chapters hold scenes, and each scene card is a short plan of what happens. Press <b>Write</b> on a card to draft that scene's prose. The manuscript is the scenes, in this order.</p></div>
    ${children(P, null, 'chapter').map(chapter).join('')}
    ${loose.length ? `<section class="pch" data-id=""><div class="pchhead"><span class="pnum">Not in a chapter</span></div><div class="pcards">${loose.map(card).join('')}</div></section>` : ''}
    <button class="padd wide" data-pa="addchapter">+ Add chapter</button>
  </div>`;
}
function planInput(e) {
  const f = e.target.dataset.f; if (!f) return;
  const host = e.target.closest('[data-id]'); const d = P.docs[host?.dataset.id]; if (!d) return;
  d[f] = e.target.value;
  if (f === 'status') { const c = e.target.closest('.pcard'); c.className = c.className.replace(/st-\w+/, 'st-' + d.status); c.querySelector('.sdot').className = 'sdot st-' + d.status; }
  persist(); if (f !== 'synopsis') renderTree();
}
function planClick(e) {
  const b = e.target.closest('[data-pa]'); if (!b) return;
  const a = b.dataset.pa, sec = b.closest('.pch'), cardEl = b.closest('.pcard');
  const d = cardEl ? P.docs[cardEl.dataset.id] : sec && P.docs[sec.dataset.id];
  const move = (doc, dir) => { const sibs = children(P, doc.parent, doc.kind); const i = sibs.indexOf(doc), j = i + dir; if (j < 0 || j >= sibs.length) return; const o = sibs[j].order; sibs[j].order = doc.order; doc.order = o; };
  if (a === 'write') return loadDoc(d);
  if (a === 'left' || a === 'up') move(d, -1);
  if (a === 'right' || a === 'down') move(d, 1);
  if (a === 'del' && confirm(`Delete the scene "${d.title}"? Its text will be lost.`)) delete P.docs[d.id];
  if (a === 'delch') { const k = children(P, d.id); if (confirm(k.length ? `Delete "${d.title}" and its ${k.length} scenes?` : `Delete "${d.title}"?`)) { k.forEach((x) => delete P.docs[x.id]); delete P.docs[d.id]; } }
  if (a === 'addscene') { const n = children(P, sec.dataset.id, 'scene').length + 1; addDoc(P, { kind: 'scene', parent: sec.dataset.id, title: `Scene ${n}`, status: 'idea' }); }
  if (a === 'addchapter') { const n = children(P, null, 'chapter').length + 1; const ch = addDoc(P, { kind: 'chapter', title: `Chapter ${n}` }); addDoc(P, { kind: 'scene', parent: ch.id, title: 'Scene 1', status: 'idea' }); }
  if (cur && !P.docs[cur.id]) cur = null;
  persist(); renderTree(); renderPlan();
}

// ---------- status ----------
function renderStatus() {
  if (!P || !cur) return;
  const pw = projectWords(P);
  if (P.sessionStart.date !== today() || P.sessionStart.words == null) P.sessionStart = { date: today(), words: pw };
  const sess = pw - P.sessionStart.words;
  const sel = view.state.selection.main;
  const selW = sel.empty ? '' : ` · ${words(view.state.sliceDoc(sel.from, sel.to))} selected`;
  $('#stat').textContent = `${words(cur.content).toLocaleString()} words${selW} · project ${pw.toLocaleString()} · today ${sess >= 0 ? '+' : ''}${sess.toLocaleString()}`;
}

// ---------- right panel ----------
function setTab(tab) {
  rightTab = tab;
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  renderRight();
}
function renderRight() {
  if (!cur) return;
  if (rightTab === 'cowriter') renderCowriter();
  if (rightTab === 'outline') renderOutline();
  if (rightTab === 'refs') renderRefs();
  if (rightTab === 'drafts') renderDrafts();
}

// outline
function renderOutline() {
  const doc = view.state.doc; const items = [];
  for (let i = 1; i <= doc.lines; i++) {
    const m = /^(#{1,6})\s+(.*)/.exec(doc.line(i).text);
    if (m) items.push({ n: i, level: m[1].length, text: m[2] });
  }
  $('#panel').innerHTML = items.length
    ? `<div class="list">${items.map((it) => `<button class="oitem" data-line="${it.n}" style="padding-left:${(it.level - 1) * 14 + 10}px"><span class="ln">${it.n}</span>${esc(it.text)}</button>`).join('')}</div>`
    : `<p class="hint">Add headings (# Title, ## Section) to build an outline you can click to jump around.</p>`;
  highlightOutline();
}
function highlightOutline() {
  const line = view.state.doc.lineAt(view.state.selection.main.head).number;
  let best = null;
  document.querySelectorAll('.oitem').forEach((b) => { b.classList.remove('on'); if (+b.dataset.line <= line) best = b; });
  best?.classList.add('on');
}
function jumpToLine(n) {
  const l = view.state.doc.line(n);
  view.dispatch({ selection: { anchor: l.from }, effects: EditorView.scrollIntoView(l.from, { y: 'start', yMargin: 60 }) });
  view.focus();
}

// refs
function renderRefs() {
  const text = view.state.doc.toString();
  const lower = text.toLowerCase();
  const wiki = Object.values(P.docs).filter((d) => d.kind === 'wiki' && d.id !== cur.id);
  const mentioned = wiki.filter((w) => mentionsAny(text, w));
  let backlinks = [];
  if (cur.kind === 'wiki') {
    backlinks = Object.values(P.docs).filter((d) => d.id !== cur.id && mentionsAny(d.content, cur));
  }
  const card = (d) => {
    const summary = d.content.replace(/^#+.*$/gm, '').replace(/\[\[|\]\]/g, '').trim().slice(0, 140);
    return `<button class="ref" data-open="${d.id}"><span class="chip">${esc(d.kind === 'wiki' ? d.category : d.kind)}</span><b>${esc(d.title)}</b><span class="sum">${esc(summary)}</span></button>`;
  };
  $('#panel').innerHTML =
    `<h4>Wiki entries in this document</h4>` + (mentioned.length ? mentioned.map(card).join('') : `<p class="hint">None yet. Type [[ to link a wiki entry, or mention one by name. Ctrl+click a link to open it.</p>`) +
    (cur.kind === 'wiki' ? `<h4>Mentioned in</h4>` + (backlinks.length ? backlinks.map(card).join('') : `<p class="hint">Nothing mentions ${esc(cur.title)} yet.</p>`) : '');
}

// ---------- drafts ----------
function autoVersion(doc) {
  const d = today();
  if (doc._autoDay === d) return;
  doc._autoDay = d;
  const last = doc.versions[doc.versions.length - 1];
  if (doc.content.trim() && (!last || last.content !== doc.content)) {
    doc.versions.push({ id: uid(), name: 'Auto · start of ' + new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }), at: Date.now(), content: doc.content, auto: true });
    const autos = doc.versions.filter((v) => v.auto);
    if (autos.length > 10) doc.versions = doc.versions.filter((v) => v !== autos[0]);
    if (rightTab === 'drafts') renderDrafts();
  }
}
function saveDraftPrompt() {
  if (!cur) return;
  const n = cur.versions.filter((v) => !v.auto).length + 1;
  const name = prompt('Name this draft', `Draft ${n}`);
  if (!name) return;
  cur.versions.push({ id: uid(), name, at: Date.now(), content: view.state.doc.toString() });
  persist(); toast(`Saved "${name}"`); if (rightTab === 'drafts') renderDrafts();
}
function renderDrafts() {
  const vs = [...cur.versions].reverse();
  const nowW = words(view.state.doc.toString());
  $('#panel').innerHTML = `<button class="primary wide" data-act="save-draft">Save current as a draft <kbd>Ctrl+S</kbd></button>` +
    (vs.length ? vs.map((v) => {
      const w = words(v.content), dlt = nowW - w;
      return `<div class="draft"><div><b>${esc(v.name)}</b><span class="meta">${fmtDate(v.at)} · ${w} words · now ${dlt >= 0 ? '+' : ''}${dlt}</span></div><div class="acts2"><button data-act="compare" data-v="${v.id}">Compare</button><button data-act="restore" data-v="${v.id}">Restore</button><button data-act="del-draft" data-v="${v.id}" title="Delete">×</button></div></div>`;
    }).join('') : `<p class="hint">Drafts are snapshots of this document. Save one before a big revision, then compare or restore later. Folio also keeps an automatic snapshot at the start of each day you edit.</p>`);
}
function compareDraft(v) {
  const parts = diffWords(v.content, view.state.doc.toString());
  const html = parts.map((p) => p.added ? `<ins>${esc(p.value)}</ins>` : p.removed ? `<del>${esc(p.value)}</del>` : esc(p.value)).join('');
  openModal(`<div class="mhead"><b>${esc(v.name)} → current</b><span class="meta"><del>removed</del> <ins>added</ins></span><button data-close>Close</button></div><div class="diff">${html}</div>`, true);
}
function restoreDraft(v) {
  if (!confirm(`Replace the current text with "${v.name}"? The current text will be saved as a draft first.`)) return;
  cur.versions.push({ id: uid(), name: 'Before restoring ' + v.name, at: Date.now(), content: view.state.doc.toString() });
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: v.content } });
  persist(); renderDrafts(); toast('Draft restored');
}

// ---------- co-writer ----------
let suggestions = [];
let lastReviewed = '';
let reviewTimer = null;
let inflight = null;
let cwStatus = 'idle';
let askAnswer = '';

function canUse(tier) {
  const prov = S[tier + 'Provider'];
  return prov === 'workers-ai' ? !!S.workerUrl : !!(S.workerUrl || S.apiKey);
}
function connected() { return canUse('live') || canUse('deep'); }
const workerBase = () => S.workerUrl.replace(/\/+$/, '');
const workerHeaders = () => ({ 'content-type': 'application/json', ...(S.workerToken ? { 'x-folio-token': S.workerToken } : {}) });

async function callModel({ tier, system, user, maxTokens = 900, signal, json = false }) {
  const provider = S[tier + 'Provider'], model = S[tier + 'Model'];
  let res, data;
  if (provider === 'workers-ai') {
    if (!S.workerUrl) throw new Error('Add your Worker URL in Settings');
    res = await fetch(workerBase() + '/cf', { method: 'POST', signal, headers: workerHeaders(),
      body: JSON.stringify({ model, system, user, max_tokens: maxTokens, json }) });
    data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || (res.status === 405 || res.status === 404 ? `The Worker URL doesn't point at folio-claude (${res.status}). Check it in Settings.` : `Workers AI request failed (${res.status})`));
    if (!data.text && data.finish === 'length') throw new Error(`${modelInfo(model).name} ran out of room before answering. Try a smaller section or a different model.`);
    return data.text || '';
  }
  const body = JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] });
  if (S.workerUrl) {
    res = await fetch(workerBase(), { method: 'POST', signal, headers: workerHeaders(), body });
  } else {
    res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal, body,
      headers: { 'content-type': 'application/json', 'x-api-key': S.apiKey, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
    });
  }
  data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `Request failed (${res.status})`);
  return (data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
}

function paragraphAt(pos) {
  const doc = view.state.doc;
  let a = doc.lineAt(pos), b = a;
  if (!a.text.trim()) {
    let n = a.number - 1;
    while (n >= 1 && !doc.line(n).text.trim()) n--;
    if (n < 1) return null;
    a = b = doc.line(n);
  }
  while (a.number > 1 && doc.line(a.number - 1).text.trim()) a = doc.line(a.number - 1);
  while (b.number < doc.lines && doc.line(b.number + 1).text.trim()) b = doc.line(b.number + 1);
  return { from: a.from, to: b.to, text: doc.sliceString(a.from, b.to) };
}
function previousParagraph(from) {
  const doc = view.state.doc; let n = doc.lineAt(from).number - 1;
  while (n >= 1 && !doc.line(n).text.trim()) n--;
  return n >= 1 ? paragraphAt(doc.line(n).from)?.text || '' : '';
}
function wikiContext(text) {
  const lower = text.toLowerCase();
  return wikiEntries().filter((d) => mentionsAny(text, d))
    .slice(0, 6).map((d) => `- ${d.title}${aliasList(d).length ? ' (also called ' + aliasList(d).map((a) => a.name + (a.note ? ' – ' + a.note : '')).join('; ') + ')' : ''} [${d.category}]: ${d.content.replace(/\s+/g, ' ').slice(0, 300)}`).join('\n');
}

const REVIEW_SYSTEM = (max) => `You are a quiet co-writer inside a prose editor, like a code assistant but for creative writing.
Review only the TARGET text. Offer at most ${max} small, high-value suggestions: tense consistency, word choice, phrasing, consistency with the project notes and wiki, or a short question for the author.\nSpelling, basic grammar and punctuation are already handled by a separate checker: do not flag them unless an error changes the meaning.
Preserve the author's voice, style and intent. Prefer minimal edits; never rewrite a whole paragraph. If the text is fine, return no suggestions. Never flag something purely as a matter of taste.
Respond with JSON only, no prose, in this shape:
{"suggestions":[{"type":"tense|word|phrasing|grammar|consistency|question","quote":"the shortest exact span copied verbatim from TARGET","replacement":"replacement text for quote (empty string for a question)","note":"why, in 15 words or fewer"}]}`;

function buildUser(target, prev) {
  return `PROJECT NOTES (style and conventions):\n${P.style || '(none)'}\n\n` +
    (wikiContext(target + ' ' + prev) ? `RELEVANT WIKI ENTRIES:\n${wikiContext(target + ' ' + prev)}\n\n` : '') +
    (prev ? `PREVIOUS PARAGRAPH (context only, do not review):\n${prev}\n\n` : '') +
    `TARGET:\n${target}`;
}

function scheduleReview() {
  clearTimeout(reviewTimer);
  if (!S.autoReview || !S.reviewOnPause || !canUse('live') || !cur) return;
  reviewTimer = setTimeout(() => reviewParagraph(false), S.delay * 1000);
}
function reviewSoon() {
  clearTimeout(reviewTimer);
  if (!S.autoReview || !canUse('live') || !cur) return;
  reviewTimer = setTimeout(() => reviewParagraph(false), 400);
}

async function reviewParagraph(manual) {
  if (!canUse('live')) { if (manual) { setTab('cowriter'); toast('Add your Worker URL in Settings first'); } return; }
  const para = paragraphAt(view.state.selection.main.head);
  if (!para || words(para.text) < 6) { if (manual) toast('Put the cursor in a paragraph to review'); return; }
  if (!manual && para.text === lastReviewed) return;
  lastReviewed = para.text;
  await runReview({ tier: 'live', target: para.text, range: para, prev: previousParagraph(para.from), max: 4 });
}

async function reviewDocument() {
  if (!canUse('deep')) { setTab('cowriter'); toast('Connect Claude in Settings first'); return; }
  const text = view.state.doc.toString();
  if (!text.trim()) return;
  // review long documents in sections of roughly 900 words so every reply stays small and complete
  const chunks = []; let start = 0, wc = 0, pos = 0;
  for (const para of text.split(/(\n\s*\n)/)) {
    pos += para.length; wc += words(para);
    if (wc >= 900) { chunks.push({ from: start, to: pos }); start = pos; wc = 0; }
  }
  if (start < text.length) chunks.push({ from: start, to: text.length });
  await runReview({ tier: 'deep', chunks, max: 8, maxTokens: 3000 });
}

function parseSuggestions(out, modelName) {
  const t = (out || '').replace(/```(?:json)?/gi, '').trim();
  if (!t) throw new Error(`${modelName} sent back an empty reply. Try again, or pick a different model in Settings.`);
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b <= a) {
    if (/no (issues|suggestions)|looks good|nothing to/i.test(t)) return { suggestions: [] };
    throw new Error(`${modelName} didn't reply in the expected format ("${t.slice(0, 80)}…"). Try again, or pick a different model.`);
  }
  try { return JSON.parse(t.slice(a, b + 1)); }
  catch { throw new Error(`${modelName}'s reply was cut off or malformed. Try again, or pick a different model.`); }
}

async function runReview({ tier, target, range, prev, max, maxTokens, chunks }) {
  inflight?.abort();
  const ctrl = new AbortController(); inflight = ctrl;
  const docId = cur.id;
  const modelName = modelInfo(S[tier + 'Model']).name;
  const jobs = chunks ? chunks.map((c) => ({ range: c, target: view.state.doc.sliceString(c.from, c.to), prev: '' })) : [{ range, target, prev }];
  setCw('thinking');
  try {
    const found = [];
    for (let j = 0; j < jobs.length; j++) {
      const job = jobs[j];
      if (jobs.length > 1) { cwStatus_msg = ''; $('#panel .cwstat') && ($('#panel .cwstat').textContent = `Reading section ${j + 1} of ${jobs.length}…`); }
      const out = await callModel({ tier, system: REVIEW_SYSTEM(max), user: buildUser(job.target, job.prev), maxTokens, signal: ctrl.signal, json: true });
      if (ctrl.signal.aborted || !cur || cur.id !== docId) return;
      const json = parseSuggestions(out, modelName);
      const doc = view.state.doc;
      for (const s of (json.suggestions || []).slice(0, max)) {
        if (!s || !s.quote) continue;
        let at = doc.sliceString(job.range.from, Math.min(job.range.to + 50, doc.length)).indexOf(s.quote);
        at = at >= 0 ? at + job.range.from : doc.toString().indexOf(s.quote);
        if (at < 0) continue;
        if (found.some((f) => at < f.to && at + s.quote.length > f.from)) continue;
        found.push({ id: uid(), type: ['tense', 'word', 'phrasing', 'grammar', 'consistency', 'question'].includes(s.type) ? s.type : 'phrasing', quote: s.quote, replacement: s.replacement ?? '', note: s.note || '', from: at, to: at + s.quote.length });
      }
    }
    const span = { from: jobs[0].range.from, to: jobs[jobs.length - 1].range.to };
    // keep suggestions outside the reviewed range, replace those inside it
    const keep = suggestions.filter((s) => { const r = liveRange(s.id); return r && (r.to < span.from || r.from > span.to); });
    suggestions = [...keep, ...found];
    pushDecorations();
    setCw(found.length ? 'idle' : 'clean');
  } catch (e) {
    if (e.name === 'AbortError') return;
    setCw('error', e.message);
  } finally { if (inflight === ctrl) inflight = null; }
}

function liveRange(id) {
  let r = null;
  view.state.field(suggField).between(0, view.state.doc.length, (f, to, d) => { if (d.spec.id === id) r = { from: f, to }; });
  return r;
}
function pushDecorations() {
  const marks = suggestions.map((s) => { const r = liveRange(s.id) || { from: s.from, to: s.to }; return suggMark(s).range(r.from, r.to); })
    .sort((a, b) => a.from - b.from);
  view.dispatch({ effects: setSugg.of(Decoration.set(marks, true)) });
}
function syncSuggestionList() {
  const live = new Set();
  view.state.field(suggField).between(0, view.state.doc.length, (f, to, d) => { live.add(d.spec.id); });
  const before = suggestions.length;
  suggestions = suggestions.filter((s) => live.has(s.id));
  if (rightTab === 'cowriter' && (before !== suggestions.length || cwDirty)) { cwDirty = false; renderCowriter(); }
}
let cwDirty = false;
function setCw(state, msg = '') { cwStatus = state; cwStatus_msg = msg; cwDirty = true; if (rightTab === 'cowriter') renderCowriter(); $('#cwdot').className = 'dot ' + state; }
let cwStatus_msg = '';

function acceptSuggestion(id) {
  const s = suggestions.find((x) => x.id === id); const r = liveRange(id);
  if (!s || !r) return;
  if (s.type === 'question') return dismissSuggestion(id);
  view.dispatch({ changes: { from: r.from, to: r.to, insert: s.replacement } });
  suggestions = suggestions.filter((x) => x.id !== id); pushDecorations(); renderCowriter(); view.focus();
}
function dismissSuggestion(id) { suggestions = suggestions.filter((x) => x.id !== id); pushDecorations(); renderCowriter(); }
function showSuggestion(id) {
  const r = liveRange(id); if (!r) return;
  view.dispatch({ selection: { anchor: r.from, head: r.to }, effects: EditorView.scrollIntoView(r.from, { y: 'center' }) }); view.focus();
}

const TYPE_LABEL = { tense: 'Tense', word: 'Word choice', phrasing: 'Phrasing', grammar: 'Grammar', consistency: 'Consistency', question: 'Question' };
function renderCowriter() {
  if (!connected()) {
    $('#panel').innerHTML = `<p class="hint">Spelling and grammar checks already run on this device. Connect the co-writer to have an AI read each paragraph when you finish it, suggesting improvements to tense, word choice and phrasing, or asking a question.</p><button class="primary wide" data-act="settings">Connect the co-writer</button>`;
    return;
  }
  const ordered = [...suggestions].sort((a, b) => (liveRange(a.id)?.from ?? 0) - (liveRange(b.id)?.from ?? 0));
  const status = cwStatus === 'thinking' ? 'Reading…' : cwStatus === 'error' ? `Couldn't review: ${esc(cwStatus_msg)}` : cwStatus === 'clean' && !ordered.length ? 'Looks good. Nothing to suggest.' : S.autoReview ? `${S.liveProvider === 'workers-ai' ? 'Workers AI' : 'Claude'} · reviews each finished paragraph${S.reviewOnPause ? ` or ${S.delay}s pause` : ''}` : 'Auto-review off';
  let h = `<div class="cwbar"><span class="cwstat ${cwStatus}">${status}</span><span class="acts2"><button data-act="review-para" title="Ctrl+Enter">Paragraph</button><button data-act="review-doc" title="Ctrl+Shift+Enter">Whole doc</button></span></div>`;
  h += ordered.map((s) => `<div class="sugg t-${s.type}" data-sid="${s.id}">
    <div class="shead"><span class="chip c-${s.type}">${TYPE_LABEL[s.type]}</span><button class="link" data-act="show" data-sid="${s.id}">Show</button></div>
    ${s.type === 'question' ? `<div class="q">“${esc(s.quote)}”</div>` : `<div class="chg"><del>${esc(s.quote)}</del> <span class="arrow">→</span> <ins>${esc(s.replacement) || '<i>remove</i>'}</ins></div>`}
    <div class="note">${esc(s.note)}</div>
    <div class="acts2">${s.type === 'question' ? '' : `<button class="primary" data-act="accept" data-sid="${s.id}">Accept</button>`}<button data-act="dismiss" data-sid="${s.id}">Dismiss</button></div></div>`).join('');
  if (ordered.length > 1) h += `<button class="wide subtle" data-act="dismiss-all">Dismiss all</button>`;
  h += `<div class="ask"><h4>Ask about the selection or paragraph</h4><textarea id="askq" rows="2" placeholder="Three alternatives for this sentence?"></textarea><button data-act="ask" class="wide">Ask Claude</button>${askAnswer ? `<div class="answer">${esc(askAnswer).replace(/\n/g, '<br>')}</div>` : ''}</div>`;
  $('#panel').innerHTML = h;
}

async function askClaude() {
  const q = $('#askq').value.trim(); if (!q) return;
  const sel = view.state.selection.main;
  const focus = sel.empty ? (paragraphAt(sel.head)?.text || '') : view.state.sliceDoc(sel.from, sel.to);
  askAnswer = 'Thinking…'; renderCowriter();
  try {
    askAnswer = await callModel({
      tier: 'deep', maxTokens: 900,
      system: 'You are a thoughtful writing partner. Answer concisely and concretely, in British English. Respect the author\'s voice. Plain text only, no markdown headings.',
      user: `PROJECT NOTES:\n${P.style}\n\n${wikiContext(focus) ? 'RELEVANT WIKI:\n' + wikiContext(focus) + '\n\n' : ''}PASSAGE:\n${focus || '(none selected)'}\n\nQUESTION:\n${q}`,
    });
  } catch (e) { askAnswer = 'Error: ' + e.message; }
  renderCowriter();
}

// ---------- panel clicks ----------
function panelClick(e) {
  const b = e.target.closest('[data-act],[data-open],[data-line]'); if (!b) return;
  if (b.dataset.line) return jumpToLine(+b.dataset.line);
  if (b.dataset.open) return loadDoc(P.docs[b.dataset.open]);
  const a = b.dataset.act, sid = b.dataset.sid, v = cur.versions.find((x) => x.id === b.dataset.v);
  ({
    settings: openSettings, 'review-para': () => reviewParagraph(true), 'review-doc': reviewDocument,
    accept: () => acceptSuggestion(sid), dismiss: () => dismissSuggestion(sid), show: () => showSuggestion(sid),
    'dismiss-all': () => { suggestions = []; pushDecorations(); renderCowriter(); },
    ask: askClaude, 'save-draft': saveDraftPrompt,
    compare: () => compareDraft(v), restore: () => restoreDraft(v),
    'del-draft': () => { if (confirm(`Delete "${v.name}"?`)) { cur.versions = cur.versions.filter((x) => x !== v); persist(); renderDrafts(); } },
  })[a]?.();
}

// ---------- modal / settings ----------
function openModal(html, wide = false) {
  const m = $('#modal'); m.innerHTML = `<div class="mbox ${wide ? 'wide' : ''}">${html}</div>`; m.classList.add('show');
}
function closeModal() { $('#modal').classList.remove('show'); }
function openSettings() {
  const opt = (v, cur, label = v) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${label}</option>`;
  openModal(`<div class="mhead"><b>Settings</b><button data-close>Close</button></div>
  <div class="form">
    <h4>Appearance</h4>
    <label>Theme <select id="s-theme">${opt('slate', S.theme, 'Slate')}${opt('frost', S.theme, 'Frost')}${opt('dusk', S.theme, 'Dusk')}</select></label>
    <label>Mode <select id="s-mode">${opt('dark', S.mode, 'Dark')}${opt('light', S.mode, 'Light')}</select></label>
    <label>Font <select id="s-font">${opt('mono', S.font, 'Monospace')}${opt('serif', S.font, 'Serif')}${opt('sans', S.font, 'Sans')}</select></label>
    <label>Text size <input id="s-size" type="number" min="12" max="28" value="${S.fontSize}"></label>
    <label>Line width (characters) <input id="s-width" type="number" min="50" max="120" value="${S.width}"></label>
    <h4>Project notes for the co-writer</h4>
    <textarea id="s-style" rows="3">${esc(P.style)}</textarea>
    <h4>Connection</h4>
    <p class="hint">Your folio-claude Worker holds the Claude API key as a Cloudflare secret and runs the open models, so no keys live in this page.</p>
    <label>Worker URL <input id="s-worker" value="${esc(S.workerUrl)}" placeholder="https://folio-claude.yourname.workers.dev"></label>
    <label>Worker token <input id="s-token" type="password" value="${esc(S.workerToken)}" placeholder="your FOLIO_TOKEN"></label>
    <div class="btnrow"><button data-act2="test-conn">Test connection</button><span id="conn-result" class="hint"></span></div>
    <h4>Live co-writing (each finished paragraph)</h4>
    ${modelPicker('s-livem', S.liveModel)}
    <h4>Serious review (whole document and Ask)</h4>
    ${modelPicker('s-deepm', S.deepModel)}
    <p class="hint">Cost ● is relative: one dot is the cheapest. Cloudflare models use your free daily allowance first; Claude models are billed per use.</p>
    <h4>Checks</h4>
    <label class="chk"><input id="s-spell" type="checkbox" ${S.spellcheck ? 'checked' : ''}> Spelling, grammar and punctuation (runs on this device, British English, no AI)</label>
    <label class="chk"><input id="s-auto" type="checkbox" ${S.autoReview ? 'checked' : ''}> AI co-writer reviews each paragraph when I finish it (press Enter)</label>
    <label class="chk"><input id="s-pause" type="checkbox" ${S.reviewOnPause ? 'checked' : ''}> Also review when I pause mid-paragraph</label>
    <label>Pause length (seconds) <input id="s-delay" type="number" min="2" max="60" value="${S.delay}"></label>
    <label>Personal dictionary <input id="s-words" value="${esc(S.words.join(', '))}" placeholder="Ardenfall, Irving"></label>
    <h4>Project</h4>
    <div class="btnrow"><button data-act2="export-ms">Export manuscript (.md)</button><button data-act2="export-json">Back up project</button><button data-act2="import">Import .md or backup</button></div>
  </div>`);
  const live = () => {
    for (const id of ['s-livem', 's-deepm']) $('#' + id + '-info').innerHTML = modelBlurb($('#' + id).value);
    Object.assign(S, {
      theme: $('#s-theme').value, mode: $('#s-mode').value, font: $('#s-font').value,
      fontSize: +$('#s-size').value || 17, width: +$('#s-width').value || 76,
      workerUrl: normaliseWorkerUrl($('#s-worker').value), workerToken: $('#s-token').value.trim(),
      liveModel: $('#s-livem').value, liveProvider: modelInfo($('#s-livem').value).provider,
      deepModel: $('#s-deepm').value, deepProvider: modelInfo($('#s-deepm').value).provider,
      autoReview: $('#s-auto').checked, reviewOnPause: $('#s-pause').checked, delay: Math.max(2, +$('#s-delay').value || 8),
      spellcheck: $('#s-spell').checked, words: $('#s-words').value.split(',').map((w) => w.trim()).filter(Boolean),
    });
    if (P.style !== $('#s-style').value) { P.style = $('#s-style').value; persist(); }
    saveSettings(); applyTheme(); renderRight();
    if (harper) harper.importWords(S.words).catch(() => {});
    view.dispatch({ effects: nativeSpell.reconfigure(nativeSpellExt()) }); relintNow(); renderCheckState();
    clearTimeout(live._s); live._s = setTimeout(syncAll, 1500);
  };
  $('#modal .form').addEventListener('input', live);
  $('#modal .form').addEventListener('change', live);
}

function normaliseWorkerUrl(v) {
  v = v.trim(); if (!v) return '';
  if (!/^https?:\/\//i.test(v)) v = 'https://' + v;
  try { const u = new URL(v.replace(/^http:/i, 'https:')); return u.origin; } catch { return v; }
}
async function testConnection() {
  const out = $('#conn-result'); const say = (t, bad) => { out.textContent = t; out.style.color = bad ? 'var(--error)' : 'var(--em)'; };
  if (!S.workerUrl) return say('Enter your Worker URL first.', true);
  if (/github\.io$/i.test(new URL(S.workerUrl).hostname)) return say('That is the Folio site address. Use your folio-claude …workers.dev address instead.', true);
  say('Testing…');
  const results = [];
  try { const d = await api('GET', '/data/projects'); results.push(`Storage OK (${d.projects.length} project${d.projects.length === 1 ? '' : 's'} saved)`); }
  catch (e) { return say(e.status === 401 ? 'The Worker rejected the token. Check it matches FOLIO_TOKEN.' : e.status === 405 || e.status === 404 ? 'That address answered, but it is not the updated folio-claude Worker. Check the URL, and that the latest worker.js is deployed.' : 'Could not reach the Worker: ' + e.message, true); }
  try {
    const t = await callModel({ tier: 'live', system: 'Reply with the single word OK.', user: 'Say OK.', maxTokens: 20 });
    results.push(`co-writer OK (${modelInfo(S.liveModel).name})`);
  } catch (e) { results.push('co-writer failed: ' + e.message); say(results.join(' · '), true); return; }
  say(results.join(' · '));
  syncAll();
}
function modelBlurb(id) {
  const m = modelInfo(id);
  return `<span class="mstat">Cost <b>${dots(m.cost)}</b> · Speed <b>${dots(m.speed)}</b> · Quality <b>${dots(m.quality)}</b></span><br>${esc(m.note)}`;
}
function modelPicker(elId, current) {
  const group = (prov, label) => `<optgroup label="${label}">${MODELS.filter((m) => m.provider === prov).map((m) =>
    `<option value="${m.id}" ${m.id === current ? 'selected' : ''}>${esc(m.name)}  ·  cost ${dots(m.cost)}</option>`).join('')}</optgroup>`;
  const custom = MODELS.some((m) => m.id === current) ? '' : `<option value="${esc(current)}" selected>${esc(current)} (custom)</option>`;
  return `<select id="${elId}" class="mpick">${custom}${group('workers-ai', 'Cloudflare Workers AI (free allowance)')}${group('claude', 'Claude (billed per use)')}</select><p class="hint minfo" id="${elId}-info">${modelBlurb(current)}</p>`;
}

function compileManuscript() {
  let out = `# ${P.title}\n\n`;
  for (const ch of children(P, null, 'chapter')) {
    out += `## ${ch.title}\n\n`;
    for (const sc of children(P, ch.id, 'scene')) out += sc.content.trim() + '\n\n* * *\n\n';
  }
  for (const sc of children(P, null, 'scene')) out += sc.content.trim() + '\n\n* * *\n\n';
  return out.replace(/\n\* \* \*\n\n$/, '\n');
}
function importFiles() {
  const inp = document.createElement('input'); inp.type = 'file'; inp.multiple = true; inp.accept = '.md,.markdown,.txt,.json';
  inp.onchange = async () => {
    for (const f of inp.files) {
      const text = await f.text();
      if (f.name.endsWith('.json')) {
        try {
          const p = JSON.parse(text); if (!p.docs) throw 0;
          p.id = uid(); p.title += ' (imported)'; delete p._sync; await DB.put(p); projects.push(p); await switchProject(p.id); toast('Project imported');
        } catch { toast(`${f.name} isn't a Folio backup`); }
      } else {
        loadDoc(addDoc(P, { kind: 'scene', title: f.name.replace(/\.(md|markdown|txt)$/i, ''), content: text }));
      }
    }
    persist(); closeModal();
  };
  inp.click();
}

// ---------- projects ----------
function renderProjectPicker() {
  $('#project').innerHTML = projects.map((p) => `<option value="${p.id}" ${p.id === P.id ? 'selected' : ''}>${esc(p.title)}</option>`).join('') +
    `<option value="__new">+ New project…</option><option value="__rename">Rename this project…</option><option value="__delete">Delete this project…</option>`;
}
async function switchProject(id) {
  if (cur && view) cur.content = view.state.doc.toString();
  if (P) await DB.put(P);
  P = projects.find((p) => p.id === id); cur = null; migrateChapters(P);
  S.lastProject = id; saveSettings();
  renderProjectPicker(); loadDoc(firstDoc());
}
async function projectPicked(v) {
  if (v === '__new') {
    const t = prompt('Project title', 'New project');
    if (t) { const p = newProject(t); const c = addDoc(p, { kind: 'chapter', title: 'Chapter 1', order: 1 }); addDoc(p, { kind: 'scene', parent: c.id, title: 'Scene 1', order: 1 }); projects.push(p); await DB.put(p); return switchProject(p.id); }
  } else if (v === '__rename') {
    const t = prompt('Rename project', P.title); if (t) { P.title = t; persist(); }
  } else if (v === '__delete') {
    if (projects.length > 1 && confirm(`Delete "${P.title}" permanently? Back it up first if unsure.`)) {
      await DB.del(P.id); if (syncOn()) api('DELETE', '/data/projects/' + P.id).catch(syncError); projects = projects.filter((p) => p !== P); P = null; return switchProject(projects[0].id);
    } else if (projects.length === 1) toast("You can't delete your only project");
  } else return switchProject(v);
  renderProjectPicker();
}

// ---------- Review: book-style preview with select-and-click formatting ----------
const BOOK_FONTS = {
  garamond: { label: 'EB Garamond', css: '"EB Garamond", Garamond, "Iowan Old Style", Georgia, serif' },
  baskerville: { label: 'Libre Baskerville', css: '"Libre Baskerville", Baskerville, Georgia, serif' },
  crimson: { label: 'Crimson Pro', css: '"Crimson Pro", "Palatino Linotype", Georgia, serif' },
  system: { label: 'System serif', css: 'Georgia, "Times New Roman", serif' },
};
const bookDefaults = { font: 'garamond', size: 'm', spacing: 'normal', justify: true, dropcap: true, mode: 'light', scope: 'doc', page: 'bformat' };
let B = { ...bookDefaults, ...(JSON.parse(localStorage.getItem('folio.book') || '{}')) };
const saveBook = () => localStorage.setItem('folio.book', JSON.stringify(B));

// Markdown -> HTML where every text run remembers where it came from in the source,
// so a selection in the preview can be mapped back and edited in the Markdown.
function inlineRuns(src, base) {
  const out = []; let i = 0, text = '', textStart = 0;
  const flush = () => { if (text) out.push(`<span data-s="${base + textStart}">${esc(text)}</span>`); text = ''; };
  const stack = [];
  while (i < src.length) {
    const rest = src.slice(i);
    let m;
    if ((m = /^\[\[([^\]\n]+)\]\]/.exec(rest))) { flush(); out.push(`<span class="bk-link" data-s="${base + i + 2}">${esc(m[1])}</span>`); i += m[0].length; textStart = i; continue; }
    if ((m = /^`([^`\n]+)`/.exec(rest))) { flush(); out.push(`<code data-s="${base + i + 1}">${esc(m[1])}</code>`); i += m[0].length; textStart = i; continue; }
    const mk = rest.startsWith('***') ? '***' : rest.startsWith('**') ? '**' : rest.startsWith('__') ? '__' : (rest[0] === '*' || rest[0] === '_') ? rest[0] : null;
    if (mk) {
      const top = stack[stack.length - 1];
      const prev = src[i - 1] || ' ', next = src[i + mk.length] || ' ';
      if (top === mk && !/\s/.test(prev)) { flush(); out.push(mk === '***' ? '</em></strong>' : mk.length === 2 ? '</strong>' : '</em>'); stack.pop(); i += mk.length; textStart = i; continue; }
      if (!/\s/.test(next) && src.indexOf(mk, i + mk.length) > -1 && !(mk[0] === '_' && /\w/.test(prev))) { flush(); out.push(mk === '***' ? '<strong><em>' : mk.length === 2 ? '<strong>' : '<em>'); stack.push(mk); i += mk.length; textStart = i; continue; }
    }
    if (!text) textStart = i;
    text += src[i]; i++;
  }
  flush();
  while (stack.length) { const mk = stack.pop(); out.push(mk === '***' ? '</em></strong>' : mk.length === 2 ? '</strong>' : '</em>'); }
  return out.join('');
}
function bookBlocks(doc) {
  const text = doc.content, blocks = [];
  const lines = text.split('\n'); let pos = 0, para = null;
  const endPara = () => { if (para) { blocks.push(para); para = null; } };
  for (const line of lines) {
    const from = pos, to = pos + line.length; pos = to + 1;
    if (!line.trim()) { endPara(); continue; }
    let m;
    if ((m = /^(#{1,6})\s+(.*)$/.exec(line))) { endPara(); blocks.push({ type: 'h', level: m[1].length, from, to, inner: from + m[1].length + 1, text: m[2] }); continue; }
    if (/^\s*(\*\s*\*\s*\*|-{3,}|_{3,}|⁂)\s*$/.test(line)) { endPara(); blocks.push({ type: 'break', from, to }); continue; }
    const q = /^>\s?/.exec(line), li = /^\s*[-*+]\s+/.exec(line);
    const type = q ? 'quote' : li ? 'li' : 'p';
    const prefix = q ? q[0].length : li ? li[0].length : 0;
    if (type === 'li') { endPara(); blocks.push({ type, from, to, lines: [{ from, inner: from + prefix, text: line.slice(prefix) }] }); continue; }
    if (para && para.type === type) { para.to = to; para.lines.push({ from, inner: from + prefix, text: line.slice(prefix) }); continue; }
    endPara(); para = { type, from, to, lines: [{ from, inner: from + prefix, text: line.slice(prefix) }] };
  }
  endPara();
  return blocks;
}
function renderBookDoc(doc, chapterTitle) {
  let html = '', afterHeading = true;
  if (chapterTitle) { html += `<h1 class="bk-chapter" data-doc="${doc.id}">${esc(chapterTitle)}</h1>`; afterHeading = true; }
  for (const b of bookBlocks(doc)) {
    const attrs = `data-doc="${doc.id}" data-from="${b.from}" data-to="${b.to}"`;
    if (b.type === 'h') { html += `<h${Math.min(b.level + 1, 4)} class="bk-h bk-h${b.level}" ${attrs}>${inlineRuns(b.text, b.inner)}</h${Math.min(b.level + 1, 4)}>`; afterHeading = true; continue; }
    if (b.type === 'break') { html += `<div class="bk-break" ${attrs}>⁂</div>`; afterHeading = true; continue; }
    const body = b.lines.map((l) => inlineRuns(l.text, l.inner)).join(' ');
    if (b.type === 'quote') { html += `<blockquote ${attrs}>${body}</blockquote>`; continue; }
    if (b.type === 'li') { html += `<p class="bk-li" ${attrs}>${body}</p>`; continue; }
    html += `<p class="${afterHeading ? 'bk-first' : ''}" ${attrs}>${body}</p>`; afterHeading = false;
  }
  return html;
}
function renderBook() {
  const page = $('#bookpage'); if (!page) return;
  const scrollTop = $('#bookscroll').scrollTop;
  let html = '';
  if (B.scope === 'doc' || cur.kind === 'wiki') html = renderBookDoc(cur);
  else {
    html = `<div class="bk-title">${esc(P.title)}</div>`;
    for (const ch of children(P, null, 'chapter')) {
      html += `<h1 class="bk-chapter">${esc(ch.title)}</h1>`;
      children(P, ch.id, 'scene').forEach((sc, i) => { if (i) html += '<div class="bk-break">⁂</div>'; html += renderBookDoc(sc); });
    }
    for (const sc of children(P, null, 'scene')) html += renderBookDoc(sc);
  }
  page.innerHTML = html || '<p class="bk-first"><em>Nothing written yet.</em></p>';
  const ov = $('#book');
  ov.dataset.mode = B.mode; ov.dataset.size = B.size; ov.dataset.spacing = B.spacing;
  ov.classList.toggle('justify', B.justify); ov.classList.toggle('dropcap', B.dropcap);
  page.style.fontFamily = BOOK_FONTS[B.font].css;
  const w = words(B.scope === 'doc' ? cur.content : manuscriptDocs(P).map((d) => d.content).join('\n'));
  $('#bookinfo').textContent = `${w.toLocaleString()} words · about ${Math.max(1, Math.round(w / 275))} printed page${Math.round(w / 275) === 1 ? '' : 's'}`;
  syncBookControls();
  $('#bookscroll').scrollTop = scrollTop;
}
function syncBookControls() {
  document.querySelectorAll('#book [data-bk]').forEach((el) => {
    const [k, v] = el.dataset.bk.split(':');
    el.classList.toggle('on', v === undefined ? !!B[k] : String(B[k]) === v);
  });
  $('#bkfont').value = B.font; $('#bkpage').value = B.page;
}
function openBook() {
  if (!cur) return;
  $('#book').classList.add('show'); renderBook(); $('#bookscroll').scrollTop = 0;
}
function closeBook() { $('#book').classList.remove('show'); hideBookTools(); view.focus(); }

// selection in the preview -> source ranges
function srcOffset(node, offset) {
  const el = node.nodeType === 3 ? node.parentElement : node;
  const run = el.closest('[data-s]');
  if (!run) return null;
  return { doc: run.closest('[data-doc]')?.dataset.doc, pos: +run.dataset.s + (node.nodeType === 3 ? offset : 0) };
}
function bookSelection() {
  const sel = window.getSelection();
  if (!sel.rangeCount || sel.isCollapsed) return null;
  const r = sel.getRangeAt(0);
  if (!$('#bookpage').contains(r.commonAncestorContainer)) return null;
  const a = srcOffset(r.startContainer, r.startOffset), b = srcOffset(r.endContainer, r.endOffset);
  const blocks = [...$('#bookpage').querySelectorAll('[data-from]')].filter((el) => r.intersectsNode(el));
  return { a, b, range: r, blocks: blocks.map((el) => ({ doc: el.dataset.doc, from: +el.dataset.from, to: +el.dataset.to, el })) };
}
function editDoc(docId, changes) {
  const d = P.docs[docId]; if (!d) return;
  changes.sort((x, y) => y.from - x.from);
  if (cur && d.id === cur.id) view.dispatch({ changes, userEvent: 'input.format' });
  else { let t = d.content; for (const c of changes) t = t.slice(0, c.from) + (c.insert || '') + t.slice(c.to); d.content = t; persist(); }
}
function setBlockType(kind) {
  const s = bookSelection() || lastBookSel; if (!s || !s.blocks.length) return;
  const byDoc = {};
  for (const b of s.blocks) {
    const d = P.docs[b.doc]; const text = d.content;
    let pos = b.from;
    while (pos <= b.to) {
      const end = text.indexOf('\n', pos) === -1 ? text.length : Math.min(text.indexOf('\n', pos), text.length);
      const line = text.slice(pos, end);
      if (line.trim()) {
        const prefix = (/^(#{1,6}\s+|>\s?|\s*[-*+]\s+)/.exec(line) || [''])[0];
        const want = kind === 'p' ? '' : kind === 'quote' ? '> ' : kind === 'li' ? '- ' : '#'.repeat(+kind.slice(1)) + ' ';
        if (prefix !== want) (byDoc[b.doc] = byDoc[b.doc] || []).push({ from: pos, to: pos + prefix.length, insert: want });
      }
      pos = end + 1;
    }
  }
  for (const [docId, ch] of Object.entries(byDoc)) editDoc(docId, ch);
  afterBookEdit();
}
function toggleInline(mk) {
  const s = bookSelection() || lastBookSel;
  if (!s || !s.a || !s.b || s.a.doc !== s.b.doc) return toast('Select text within one paragraph to format it');
  const d = P.docs[s.a.doc]; let from = Math.min(s.a.pos, s.b.pos), to = Math.max(s.a.pos, s.b.pos);
  const t = d.content;
  while (from < to && /\s/.test(t[from])) from++;
  while (to > from && /\s/.test(t[to - 1])) to--;
  if (from >= to) return;
  const L = mk.length;
  const wrapped = (f, e) => t.slice(f - L, f) === mk && t.slice(e, e + L) === mk && (mk !== '*' || (t[f - L - 1] !== '*' && t[e + L] !== '*'));
  if (wrapped(from, to)) editDoc(d.id, [{ from: from - L, to: from, insert: '' }, { from: to, to: to + L, insert: '' }]);
  else {
    const inner = t.slice(from, to);
    const cleaned = mk === '**' ? inner.replace(/\*\*/g, '') : inner.replace(/(?<!\*)\*(?!\*)/g, '');
    editDoc(d.id, [{ from, to, insert: mk + cleaned + mk }]);
  }
  afterBookEdit();
}
function clearInline() {
  const s = bookSelection() || lastBookSel; if (!s || !s.blocks.length) return;
  const byDoc = {};
  for (const b of s.blocks) {
    const d = P.docs[b.doc], seg = d.content.slice(b.from, b.to);
    const cleaned = seg.replace(/(\*\*\*|\*\*|__|(?<![\w*])\*(?!\s)|(?<![\w*])_(?!\s))/g, (m) => m).replace(/\*\*\*|\*\*|__/g, '').replace(/(?<![\w])\*(?=\S)|(?<=\S)\*(?![\w])/g, '').replace(/(?<![\w])_(?=\S)|(?<=\S)_(?![\w])/g, '');
    if (cleaned !== seg) (byDoc[b.doc] = byDoc[b.doc] || []).push({ from: b.from, to: b.to, insert: cleaned });
  }
  for (const [docId, ch] of Object.entries(byDoc)) editDoc(docId, ch);
  afterBookEdit();
}
function insertBreak() {
  const s = bookSelection() || lastBookSel; if (!s || !s.blocks.length) return;
  const b = s.blocks[s.blocks.length - 1];
  editDoc(b.doc, [{ from: b.to, to: b.to, insert: '\n\n* * *' }]);
  afterBookEdit();
}
let lastBookSel = null;
function afterBookEdit() { lastBookSel = null; hideBookTools(); window.getSelection().removeAllRanges(); renderBook(); persist(); renderTree(); }
function showBookTools() {
  const s = bookSelection(); if (!s) return hideBookTools();
  lastBookSel = s;
  const rect = s.range.getBoundingClientRect(), tb = $('#booktools');
  const el = s.blocks[0]?.el; const tag = el ? el.tagName : 'P';
  const cur = el ? (el.classList.contains('bk-h1') ? 'h1' : el.classList.contains('bk-h2') ? 'h2' : el.classList.contains('bk-h3') ? 'h3' : tag === 'BLOCKQUOTE' ? 'quote' : el.classList.contains('bk-li') ? 'li' : 'p') : 'p';
  tb.querySelectorAll('[data-fmt]').forEach((b) => b.classList.toggle('on', b.dataset.fmt === cur));
  tb.classList.add('show');
  const w = tb.offsetWidth;
  tb.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, rect.left + rect.width / 2 - w / 2)) + 'px';
  const above = rect.top - tb.offsetHeight - 10;
  tb.style.top = Math.max(56, Math.min(window.innerHeight - tb.offsetHeight - 8, above > 56 ? above : rect.bottom + 10)) + 'px';
}
function hideBookTools() { $('#booktools')?.classList.remove('show'); }
function bookClick(e) {
  const b = e.target.closest('[data-bk],[data-fmt],[data-inl],[data-bkact]'); if (!b) return;
  if (b.dataset.bk) {
    const [k, v] = b.dataset.bk.split(':');
    B[k] = v === undefined ? !B[k] : v; saveBook(); renderBook(); return;
  }
  if (b.dataset.fmt) return setBlockType(b.dataset.fmt);
  if (b.dataset.inl === 'b') return toggleInline('**');
  if (b.dataset.inl === 'i') return toggleInline('*');
  if (b.dataset.inl === 'clear') return clearInline();
  if (b.dataset.bkact === 'break') return insertBreak();
  if (b.dataset.bkact === 'close') return closeBook();
  if (b.dataset.bkact === 'pdf') return exportPdf();
  if (b.dataset.bkact === 'html') return exportHtml();
  if (b.dataset.bkact === 'md') return exportMd();
  if (b.dataset.bkact === 'txt') return exportTxt();
}

// ---------- export ----------
const PAGE_SIZES = { bformat: { label: 'Paperback (B-format)', size: '129mm 198mm', margin: '17mm 15mm 19mm' }, a5: { label: 'A5', size: 'A5', margin: '18mm 16mm 20mm' }, a4: { label: 'A4', size: 'A4', margin: '25mm 25mm 28mm' } };
function exportName() { return (B.scope === 'doc' ? cur.title : P.title).replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'Folio'; }
function exportPdf() {
  hideBookTools(); window.getSelection().removeAllRanges();
  const pg = PAGE_SIZES[B.page] || PAGE_SIZES.bformat;
  $('#pagestyle').textContent = `@page{size:${pg.size};margin:${pg.margin}}`;
  const t = document.title; document.title = exportName();
  document.body.classList.add('printing');
  setTimeout(() => { window.print(); document.body.classList.remove('printing'); document.title = t; }, 50);
}
async function exportHtml() {
  const css = [...document.querySelectorAll('style')].map((x) => x.textContent).join('\n');
  const bookCss = css.split('\n').filter((l) => /#book|#bookpage|@font-face/.test(l)).join('\n');
  let fonts = '';
  for (const m of bookCss.matchAll(/url\((fonts\/[^)]+)\)/g)) {
    try {
      const buf = await (await fetch(m[1])).arrayBuffer();
      let bin = ''; const bytes = new Uint8Array(buf); for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      fonts += `@font-face{font-family:${JSON.stringify(m[1].includes('eb-garamond') ? 'EB Garamond' : m[1].includes('baskerville') ? 'Libre Baskerville' : 'Crimson Pro')};src:url(data:font/woff2;base64,${btoa(bin)}) format('woff2');font-weight:${(/-(\d00)-/.exec(m[1]) || [, 400])[1]};font-style:${m[1].includes('italic') ? 'italic' : 'normal'}}\n`;
    } catch {}
  }
  const ov = $('#book');
  const html = `<!DOCTYPE html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(exportName())}</title><style>${fonts}${bookCss.replace(/@font-face[^}]*}/g, '')}
body{margin:0} #book{display:block;position:static} #bookscroll{overflow:visible}</style></head>
<body><div id="book" class="show ${ov.className.replace('show', '')}" data-mode="${B.mode}" data-size="${B.size}" data-spacing="${B.spacing}"><div id="bookscroll"><article id="bookpage" lang="en-GB" style="font-family:${esc(BOOK_FONTS[B.font].css)}">${$('#bookpage').innerHTML}</article></div></div></body></html>`;
  download(exportName() + '.html', html, 'text/html');
}
function exportMd() { download(exportName() + '.md', B.scope === 'doc' ? cur.content : compileManuscript()); }
function exportTxt() { download(exportName() + '.txt', $('#bookpage').innerText.replace(/\n{3,}/g, '\n\n'), 'text/plain'); }

// ---------- focus ----------
function toggleFocus() { document.body.classList.toggle('focus'); view.focus(); }

// ---------- boot ----------
async function boot() {
  applyTheme();
  await DB.open();
  projects = await DB.all();
  if (!projects.length) { const p = seedProject(); p._seed = true; await DB.put(p); projects = [p]; }
  P = projects.find((p) => p.id === S.lastProject) || projects[0];
  projects.forEach(migrateChapters);
  if (!P.sessionStart || P.sessionStart.date !== today() || P.sessionStart.words == null) P.sessionStart = { date: today(), words: projectWords(P) };
  makeEditor();
  renderProjectPicker();
  loadDoc(firstDoc());
  setTab(connected() ? 'cowriter' : 'cowriter');

  $('#tree').addEventListener('click', treeClick);
  $('#panel').addEventListener('click', panelClick);
  $('#tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setTab(b.dataset.tab); });
  $('#doctitle').addEventListener('input', (e) => { if (mode === 'plan') { P.title = e.target.value || 'Untitled project'; renderProjectPicker(); } else cur.title = e.target.value || 'Untitled'; persist(); renderTree(); });
  $('#modeswitch').addEventListener('click', (e) => { const b = e.target.closest('[data-mode]'); if (b) b.dataset.mode === 'plan' ? enterPlan() : loadDoc(cur && P.docs[cur.id] ? cur : firstDoc()); });
  $('#planview').addEventListener('input', planInput);
  $('#planview').addEventListener('change', planInput);
  $('#planview').addEventListener('click', planClick);
  $('#sb-syn').addEventListener('input', (e) => { cur.synopsis = e.target.value; persist(); });
  $('#sb-status').addEventListener('change', (e) => { cur.status = e.target.value; persist(); renderTree(); });
  $('#project').addEventListener('change', (e) => projectPicked(e.target.value));
  $('#btn-settings').addEventListener('click', openSettings);
  $('#aliasadd').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',' || e.key === 'Tab' && e.target.value.trim()) { e.preventDefault(); const v = e.target.value; e.target.value = ''; addAlias(v); }

  });
  $('#aliasadd').addEventListener('blur', (e) => { if (e.target.value.trim()) { addAlias(e.target.value); e.target.value = ''; } });
  $('#aliaslist').addEventListener('click', (e) => { const b = e.target.closest('[data-rm]'); if (b) removeAlias(+b.dataset.rm); });
  $('#aliaslist').addEventListener('input', (e) => { const i = e.target.dataset.i; if (i == null) return; const list = aliasList(cur); list[+i].note = e.target.value; cur.aliases = list; aliasesChanged(false); });
  $('#linkprompt').addEventListener('click', linkPromptClick);
  $('#linkprompt').addEventListener('change', (e) => { if (e.target.id === 'lpalias') linkAliasPicked(e); });
  $('#wikicard').addEventListener('click', (e) => {
    const a = e.target.closest('[data-act]')?.dataset.act, wl = e.target.closest('.wl');
    if (a === 'wc-open' && selectedEntity) loadDoc(P.docs[selectedEntity.id]);
    if (a === 'wc-close') selectEntity(null);
    if (wl) { const d = entityByName(wl.dataset.wiki); if (d) selectEntity(d); }
  });
  $('#checkstate').addEventListener('click', () => { openLintPanel(view); });
  $('#btn-focus').addEventListener('click', toggleFocus);
  $('#btn-draft').addEventListener('click', saveDraftPrompt);
  $('#btn-review').addEventListener('click', openBook);
  $('#book').addEventListener('click', bookClick);
  $('#booktools').addEventListener('mousedown', (e) => { e.preventDefault(); bookClick(e); });
  $('#bkfont').addEventListener('change', (e) => { B.font = e.target.value; saveBook(); renderBook(); });
  $('#bkpage').addEventListener('change', (e) => { B.page = e.target.value; saveBook(); });
  document.addEventListener('selectionchange', () => { if ($('#book').classList.contains('show')) { clearTimeout(showBookTools._t); showBookTools._t = setTimeout(showBookTools, 120); } });
  $('#modal').addEventListener('click', (e) => {
    if (e.target.id === 'modal' || e.target.closest('[data-close]')) return closeModal();
    const a = e.target.closest('[data-act2]')?.dataset.act2;
    if (a === 'export-ms') download(`${P.title}.md`, compileManuscript());
    if (a === 'export-json') download(`${P.title} backup ${today()}.json`, JSON.stringify({ ...P, _sync: undefined }, null, 1), 'application/json');
    if (a === 'import') importFiles();
    if (a === 'test-conn') testConnection();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { if ($('#modal').classList.contains('show')) closeModal(); else if ($('#book').classList.contains('show')) closeBook(); else if (pendingLink) hideLinkPrompt(); else if (selectedEntity) selectEntity(null); else document.body.classList.remove('focus'); } });
  view.dom.addEventListener('keyup', renderStatus);
  view.dom.addEventListener('mouseup', renderStatus);
  window.addEventListener('beforeunload', () => { if (P) DB.put(P); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && syncOn() && P) pullProject(P).then(() => pushProject(P)).catch(syncError); });
  setInterval(() => { if (document.visibilityState === 'visible' && syncOn() && P && !syncing) pullProject(P).then(() => pushProject(P)).catch(syncError); }, 60000);
  window.addEventListener('online', () => syncAll());
  setSync(syncOn() ? 'Syncing…' : 'Sync off');
  syncAll();
}
boot();
