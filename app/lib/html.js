'use strict';
/**
 * html.js — 零依赖的极简 HTML 解析 + CSS 选择器子集
 * 支撑「多源刮削」里的 HTML 源配置：
 *   支持 tag / .class / #id / [attr] / [attr=value] 以及后代组合（空格）
 *   不支持伪类、兄弟选择器等高级语法（配置页有说明）
 */

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link',
  'meta', 'param', 'source', 'track', 'wbr',
]);
const RAW_TAGS = new Set(['script', 'style', 'textarea', 'title']);

function createNode(name, attrs) {
  return { type: 'tag', name, attrs: attrs || {}, children: [], parent: null };
}

function parseAttrString(str) {
  const attrs = {};
  const re = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(str))) {
    const key = m[1].toLowerCase();
    const val = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : '';
    attrs[key] = decodeEntities(val);
  }
  return attrs;
}

function decodeEntities(s) {
  if (!s || s.indexOf('&') < 0) return s || '';
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

function parse(html) {
  const root = createNode('#root', {});
  let cur = root;
  const src = String(html || '');
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt < 0) {
      const text = src.slice(i);
      if (text.trim()) cur.children.push({ type: 'text', text: decodeEntities(text) });
      break;
    }
    if (lt > i) {
      const text = src.slice(i, lt);
      if (text.trim()) cur.children.push({ type: 'text', text: decodeEntities(text) });
    }
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      i = end < 0 ? src.length : end + 3;
      continue;
    }
    if (src.startsWith('<!', lt)) {
      const end = src.indexOf('>', lt);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    const closeM = /^<\s*\/\s*([a-zA-Z0-9:-]+)\s*>/.exec(src.slice(lt, lt + 120));
    if (closeM) {
      const name = closeM[1].toLowerCase();
      let node = cur;
      while (node && node.name !== name) node = node.parent;
      if (node && node.parent) cur = node.parent;
      i = lt + closeM[0].length;
      continue;
    }
    const openM = /^<\s*([a-zA-Z0-9:-]+)((?:[^>"']|"[^"]*"|'[^']*')*)>/.exec(src.slice(lt, lt + 8000));
    if (!openM) { i = lt + 1; continue; }
    const name = openM[1].toLowerCase();
    let attrStr = openM[2] || '';
    const selfClose = /\/\s*$/.test(attrStr);
    if (selfClose) attrStr = attrStr.replace(/\/\s*$/, '');
    const node = createNode(name, parseAttrString(attrStr));
    node.parent = cur;
    cur.children.push(node);
    i = lt + openM[0].length;
    if (RAW_TAGS.has(name)) {
      const endRe = new RegExp(`</\\s*${name}\\s*>`, 'i');
      const rest = src.slice(i);
      const m = endRe.exec(rest);
      const raw = m ? rest.slice(0, m.index) : rest;
      if (raw) node.children.push({ type: 'text', text: raw });
      i += m ? m.index + m[0].length : rest.length;
      continue;
    }
    if (!selfClose && !VOID_TAGS.has(name)) cur = node;
  }
  return root;
}

/* ---------------- 选择器 ---------------- */
const compCache = new Map();

function parseCompound(str) {
  if (compCache.has(str)) return compCache.get(str);
  const comp = { tag: null, classes: [], id: null, attrs: [] };
  let rest = str;
  const tagM = /^([a-zA-Z0-9*:-]+)/.exec(rest);
  if (tagM) {
    comp.tag = tagM[1] === '*' ? null : tagM[1].toLowerCase();
    rest = rest.slice(tagM[0].length);
  }
  const re = /([.#][-\w]+|\[[^\]]+\])/g;
  let m;
  while ((m = re.exec(rest))) {
    const tok = m[1];
    if (tok[0] === '.') comp.classes.push(tok.slice(1));
    else if (tok[0] === '#') comp.id = tok.slice(1);
    else {
      const inner = tok.slice(1, -1);
      const eq = inner.indexOf('=');
      if (eq < 0) comp.attrs.push({ name: inner.trim().toLowerCase(), op: 'exists' });
      else {
        const name = inner.slice(0, eq).trim().toLowerCase();
        let val = inner.slice(eq + 1).trim();
        let op = 'eq';
        if (val.endsWith(']')) val = val.slice(0, -1);
        if (val[0] === '"' || val[0] === "'") val = val.slice(1, -1);
        comp.attrs.push({ name, op, value: val });
      }
    }
  }
  compCache.set(str, comp);
  return comp;
}

function parseSelector(selector) {
  return String(selector || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((group) => group.split(/\s+/).map(parseCompound));
}

function matchCompound(node, comp) {
  if (!node || node.type !== 'tag') return false;
  if (comp.tag && node.name !== comp.tag) return false;
  if (comp.id && node.attrs.id !== comp.id) return false;
  if (comp.classes.length) {
    const cls = (node.attrs.class || '').split(/\s+/);
    for (const c of comp.classes) if (!cls.includes(c)) return false;
  }
  for (const a of comp.attrs) {
    const v = node.attrs[a.name];
    if (v === undefined) return false;
    if (a.op === 'eq' && v !== a.value) return false;
  }
  return true;
}

function matchesChain(node, chain, idx) {
  if (idx < 0) return true;
  if (!matchCompound(node, chain[idx])) return false;
  if (idx === 0) return true;
  let p = node.parent;
  while (p && p.type === 'tag') {
    if (matchesChain(p, chain, idx - 1)) return true;
    p = p.parent;
  }
  return false;
}

function walk(node, cb) {
  for (const child of node.children || []) {
    if (child.type !== 'tag') continue;
    cb(child);
    walk(child, cb);
  }
}

function selectAll(root, selector) {
  const groups = parseSelector(selector);
  if (!groups.length) return [];
  const out = [];
  walk(root, (node) => {
    for (const chain of groups) {
      if (matchesChain(node, chain, chain.length - 1)) { out.push(node); break; }
    }
  });
  return out;
}

function selectFirst(root, selector) {
  const all = selectAll(root, selector);
  return all.length ? all[0] : null;
}

function textOf(node) {
  if (!node) return '';
  if (node.type === 'text') return node.text;
  let s = '';
  const collect = (n) => {
    for (const c of n.children || []) {
      if (c.type === 'text') s += c.text;
      else if (c.type === 'tag' && !RAW_TAGS.has(c.name)) collect(c);
    }
  };
  collect(node);
  return s.replace(/\s+/g, ' ').trim();
}

function attr(node, name) {
  if (!node || !node.attrs) return '';
  return node.attrs[String(name).toLowerCase()] || '';
}

function resolveUrl(base, url) {
  if (!url) return '';
  const clean = String(url).trim();
  if (/^(https?:)?\/\//i.test(clean)) return clean.startsWith('//') ? 'https:' + clean : clean;
  if (/^data:/i.test(clean)) return clean;
  try {
    return new URL(clean, base).toString();
  } catch (e) {
    return clean;
  }
}

module.exports = { parse, selectAll, selectFirst, textOf, attr, resolveUrl };
