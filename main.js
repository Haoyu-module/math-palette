'use strict';

/* ==========================================================================
 * Math Palette —— Obsidian 插件
 * A visual LaTeX equation editor for Obsidian.
 *
 * 设计要点：
 *  1. 编辑区是“结构可视化”的：分式、根式、积分上下限、矩阵都是真实方框，
 *     点击任意空位即可就地输入，不再直接面对 LaTeX 源码；
 *  2. 内部维护一棵公式语法树（AST），LaTeX 只作为输入/输出格式；
 *  3. 仍然输出标准 LaTeX，可直接被 Obsidian 内置 MathJax 渲染；
 *  4. 源码模式作为兜底，可随时切回手写 LaTeX。
 * ========================================================================== */

function loadObsidian() {
  try {
    if (typeof require === 'function') return require('obsidian');
  } catch (e) { /* ignore */ }
  try {
    if (typeof window !== 'undefined' && typeof window.require === 'function') {
      return window.require('obsidian');
    }
  } catch (e) { /* ignore */ }
  return null;
}

const OB = loadObsidian() || {};
const Plugin = OB.Plugin;
const Modal = OB.Modal;
const Notice = OB.Notice;
const MarkdownView = OB.MarkdownView;
const PluginSettingTab = OB.PluginSettingTab;
const Setting = OB.Setting;

/* -------------------------------------------------------------------------- */
/* DOM helpers                                                                */
/* -------------------------------------------------------------------------- */

function h(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

function clear(el) {
  if (!el) return;
  while (el.firstChild) el.removeChild(el.firstChild);
}

function putIcon(el, name) {
  if (typeof OB.setIcon === 'function') {
    try { OB.setIcon(el, name); return; } catch (e) { /* ignore */ }
  }
  el.textContent = '∑';
}

/* -------------------------------------------------------------------------- */
/* Math rendering (palette thumbnails)                                        */
/* -------------------------------------------------------------------------- */

let _flushTimer = 0;

/** MathJax 样式表需要显式 flush，否则首次渲染的公式可能缺少度量样式 */
function flushMathStyles() {
  if (typeof OB.finishRenderMath !== 'function') return;
  if (_flushTimer) return;
  _flushTimer = window.setTimeout(function () {
    _flushTimer = 0;
    try {
      const p = OB.finishRenderMath();
      if (p && typeof p.catch === 'function') p.catch(function () {});
    } catch (e) { /* ignore */ }
  }, 60);
}

/**
 * 把 LaTeX 渲染进指定容器。优先使用 Obsidian 官方 renderMath，
 * 回退到 window.MathJax（tex2svg / tex2chtml）。
 */
function renderMath(el, latex, display) {
  clear(el);
  const src = String(latex === undefined || latex === null ? '' : latex).trim();
  const res = { ok: true, error: '' };
  if (!src) return res;

  try {
    if (typeof OB.renderMath === 'function') {
      const node = OB.renderMath(src, !!display);
      if (node) el.appendChild(node);
    } else {
      const MJ = typeof window !== 'undefined' ? window.MathJax : null;
      if (MJ) {
        const fn = display
          ? (MJ.tex2svg || MJ.tex2chtml)
          : (MJ.tex2chtml || MJ.tex2svg);
        if (typeof fn === 'function') {
          const out = fn.call(MJ, src, { display: !!display });
          if (out && typeof out.then === 'function') {
            out.then((node) => { if (node) el.appendChild(node); }).catch(() => {});
          } else if (out) {
            el.appendChild(out);
          }
        }
      }
    }
  } catch (e) {
    res.ok = false;
    res.error = (e && e.message) ? e.message : String(e);
  }

  const merr = el.querySelector('mjx-merror,[data-mjx-error]');
  if (merr) {
    res.ok = false;
    res.error = merr.getAttribute('data-mjx-error') || merr.textContent || '公式语法有误';
  }
  if (el.firstChild) flushMathStyles();
  if (!el.firstChild && res.ok) el.appendChild(h('span', 'mp-render-empty', ' '));
  return res;
}

/**
 * 把过大的 MathJax SVG 等比缩放到容器内，避免面板按钮裁切公式。
 */
function fitPreview(box) {
  const run = function () {
    const svg = box.querySelector('svg');
    if (!svg) return;
    svg.style.transform = '';
    const maxW = (box.clientWidth || 0) - 2;
    const maxH = (box.clientHeight || 0) - 2;
    if (maxW <= 4 || maxH <= 4) return;
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const scale = Math.min(1, maxW / rect.width, maxH / rect.height);
    if (scale < 0.98) {
      svg.style.transformOrigin = '50% 50%';
      svg.style.transform = 'scale(' + scale.toFixed(3) + ')';
    }
  };
  if (typeof window !== 'undefined' && window.requestAnimationFrame) {
    window.requestAnimationFrame(run);
  } else {
    run();
  }
}

/* -------------------------------------------------------------------------- */
/* 公式语法树                                                                 */
/* -------------------------------------------------------------------------- */

const MARK = '\u0001';
let _nodeId = 1;

function newRow() {
  return { t: 'row', id: _nodeId++, items: [] };
}

function newTxt(text) {
  return { t: 'txt', id: _nodeId++, text: text || '' };
}

/**
 * 构造上下标节点。
 * base 统一包装为 row：若直接把 txt 挂在 base 上，渲染时该 txt 会被登记到
 * 外层行，导致「在下标里再按 _」改到错误的行、生成双重下标。
 */
function makeScript(base, sup, sub) {
  let b = base;
  if (b && b.t !== 'row') b = { t: 'row', id: _nodeId++, items: [b] };
  if (!b) b = newRow();
  return { t: 'script', id: _nodeId++, base: b, sup: sup || null, sub: sub || null };
}

function rowHasContent(row) {
  for (let i = 0; i < row.items.length; i++) {
    const it = row.items[i];
    if (it.t === 'txt') {
      if (it.text.replace(/\s/g, '')) return true;
    } else {
      return true;
    }
  }
  return false;
}

/** 保证每行至少有一个可编辑文本节点，便于点击定位 */
function normalizeRows(row) {
  if (!row || row.t !== 'row') return;
  if (!row.items.length) {
    row.items.push(newTxt(''));
    return;
  }
  for (let i = 0; i < row.items.length; i++) {
    const it = row.items[i];
    if (it.t === 'row') { normalizeRows(it); continue; }
    if (it.num) normalizeRows(it.num);
    if (it.den) normalizeRows(it.den);
    if (it.body) normalizeRows(it.body);
    if (it.index) normalizeRows(it.index);
    if (it.sup) normalizeRows(it.sup);
    if (it.sub) normalizeRows(it.sub);
    if (it.base) normalizeRows(it.base);
    if (it.n) normalizeRows(it.n);
    if (it.k) normalizeRows(it.k);
    if (it.rows) {
      for (let r = 0; r < it.rows.length; r++) {
        for (let c = 0; c < it.rows[r].length; c++) normalizeRows(it.rows[r][c]);
      }
    }
  }
}

/** 去掉模板标记符，返回标记所在的 row（用于插入后定位光标） */
function stripMark(node) {
  if (!node) return null;
  let found = null;

  if (node.t === 'row') {
    for (let i = 0; i < node.items.length; i++) {
      const it = node.items[i];
      if (it.t === 'txt' && typeof it.text === 'string' && it.text.indexOf(MARK) >= 0) {
        it.text = it.text.replace(MARK, '');
        if (!found) found = node;
        continue;
      }
      const deeper = stripMark(it);
      if (deeper && !found) found = deeper;
    }
    return found;
  }

  const kids = childRows(node);
  for (let k = 0; k < kids.length; k++) {
    const deeper = stripMark(kids[k]);
    if (deeper && !found) found = deeper;
  }
  return found;
}

/* -------------------------------------------------------------------------- */
/* Unicode 与 LaTeX 的互转表                                                  */
/* -------------------------------------------------------------------------- */

let GLYPH_TO_TEX = null;
let TEX_TO_GLYPH = null;

function buildMaps() {
  if (GLYPH_TO_TEX) return;
  GLYPH_TO_TEX = new Map();
  TEX_TO_GLYPH = new Map();

  PALETTES.forEach(function (p) {
    p.items.forEach(function (it) {
      if (!it.g || !it.t) return;
      const chars = Array.from(it.g);
      if (chars.length !== 1) return;
      if (!GLYPH_TO_TEX.has(it.g)) GLYPH_TO_TEX.set(it.g, it.t);
      if (it.t.charAt(0) === '\\' && it.t.indexOf('{') < 0 && !TEX_TO_GLYPH.has(it.t)) {
        TEX_TO_GLYPH.set(it.t, it.g);
      }
    });
  });

  const extra = [
    ['\u2009', '\\,'],
    ['\u2005', '\\;'],
    ['\u2003', '\\quad'],
    ['\u00a0', '\\ '],
    ['\u2212', '-'],
    ['\u2013', '-'],
    ['\u2014', '\\text{—}']
  ];
  extra.forEach(function (pair) {
    if (!GLYPH_TO_TEX.has(pair[0])) GLYPH_TO_TEX.set(pair[0], pair[1]);
  });

  const styled = styledMap();
  Object.keys(styled).forEach(function (k) {
    const cmd = k === 'bb' ? '\\mathbb' : (k === 'cal' ? '\\mathcal' : '\\mathfrak');
    Object.keys(styled[k]).forEach(function (letter) {
      const ch = styled[k][letter];
      if (!GLYPH_TO_TEX.has(ch)) GLYPH_TO_TEX.set(ch, cmd + '{' + letter + '}');
    });
  });
}

const NARY_OPS = {
  sum: 1, prod: 1, coprod: 1, int: 1, iint: 1, iiint: 1, oint: 1,
  bigcup: 1, bigcap: 1, lim: 1, liminf: 1, limsup: 1,
  max: 1, min: 1, sup: 1, inf: 1, det: 1, gcd: 1, Pr: 1
};

const NARY_BELOW = { sum: 1, prod: 1, coprod: 1, bigcup: 1, bigcap: 1, lim: 1, liminf: 1, limsup: 1, max: 1, min: 1, sup: 1, inf: 1, det: 1, gcd: 1 };

const ACCENTS = {
  vec: '→', hat: '^', bar: '‾', tilde: '~', dot: '˙', ddot: '¨',
  overline: '‾', underline: '_', widehat: '^', widetilde: '~',
  overrightarrow: '→', overleftarrow: '←'
};

const STYLE_CMDS = {
  mathrm: 'rm', mathbf: 'bf', mathit: 'it', mathcal: 'cal',
  mathbb: 'bb', mathfrak: 'frak', mathsf: 'sf', mathtt: 'tt',
  boldsymbol: 'bf', textbf: 'bf', textit: 'it'
};

const STYLED_ROWS = {
  bb: '𝔸𝔹ℂ𝔻𝔼𝔽𝔾ℍ𝕀𝕁𝕂𝕃𝕄ℕ𝕆ℙℚℝ𝕊𝕋𝕌𝕍𝕎𝕏𝕐ℤ𝕒𝕓𝕔𝕕𝕖𝕗𝕘𝕙𝕚𝕛𝕜𝕝𝕞𝕟𝕠𝕡𝕢𝕣𝕤𝕥𝕦𝕧𝕨𝕩𝕪𝕫',
  cal: '𝓐𝓑𝓒𝓓𝓔𝓕𝓖𝓗𝓘𝓙𝓚𝓛𝓜𝓝𝓞𝓟𝓠𝓡𝓢𝓣𝓤𝓥𝓦𝓧𝓨𝓩𝓪𝓫𝓬𝓭𝓮𝓯𝓰𝓱𝓲𝓳𝓴𝓵𝓶𝓷𝓸𝓹𝓺𝓻𝓼𝓽𝓾𝓿𝔀𝔁𝔂𝔃',
  frak: '𝕬𝕭𝕮𝕯𝕰𝕱𝕲𝕳𝕴𝕵𝕶𝕷𝕸𝕹𝕺𝕻𝕼𝕽𝕾𝕿𝖀𝖁𝖂𝖃𝖄𝖅𝖆𝖇𝖈𝖉𝖊𝖋𝖌𝖍𝖎𝖏𝖐𝖑𝖒𝖓𝖔𝖕𝖖𝖗𝖘𝖙𝖚𝖛𝖜𝖝𝖞𝖟'
};

let _styledMap = null;
function styledMap() {
  if (_styledMap) return _styledMap;
  const caps = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const smalls = 'abcdefghijklmnopqrstuvwxyz';
  const map = { bb: {}, cal: {}, frak: {} };
  Object.keys(STYLED_ROWS).forEach(function (k) {
    const chars = Array.from(STYLED_ROWS[k]);
    chars.forEach(function (ch, idx) {
      if (idx < 26) map[k][caps.charAt(idx)] = ch;
      else map[k][smalls.charAt(idx - 26)] = ch;
    });
  });
  _styledMap = map;
  return map;
}

/** 若一行只含字母，返回该字符串，便于把 \mathbb{R} 折叠成 ℝ */
function singleLetters(row) {
  if (!row || row.items.length !== 1) return null;
  const it = row.items[0];
  if (it.t !== 'txt') return null;
  return /^[A-Za-z]+$/.test(it.text) ? it.text : null;
}

const CMD_ALIASES = {
  ge: 'geq', le: 'leq', ne: 'neq',
  to: 'rightarrow', gets: 'leftarrow',
  implies: 'Longrightarrow', iff: 'Longleftrightarrow',
  ldots: 'cdots', dots: 'cdots',
  vert: 'mid'
};

const OPNAMES = {
  sin: 1, cos: 1, tan: 1, cot: 1, sec: 1, csc: 1,
  arcsin: 1, arccos: 1, arctan: 1,
  sinh: 1, cosh: 1, tanh: 1, coth: 1,
  log: 1, ln: 1, lg: 1, exp: 1, arg: 1, deg: 1, dim: 1, ker: 1, hom: 1
};

const SPACE_CMDS = {
  ',': '\u2009',
  ';': '\u2005',
  ':': '\u2005',
  '!': '',
  ' ': '\u00a0',
  quad: '\u2003',
  qquad: '\u2003\u2003'
};

/* -------------------------------------------------------------------------- */
/* LaTeX -> AST                                                               */
/* -------------------------------------------------------------------------- */

function parseLatex(src) {
  const s = String(src === undefined || src === null ? '' : src);
  let i = 0;
  let markerRow = null;

  function newLocalRow() { return { t: 'row', id: _nodeId++, items: [] }; }
  function newLocalTxt(text) { return { t: 'txt', id: _nodeId++, text: text || '' }; }

  function skipSpace() {
    while (i < s.length && /\s/.test(s.charAt(i))) i++;
  }

  function at(str) { return s.startsWith(str, i); }

  function readCmdName() {
    i++;
    if (i >= s.length) return '';
    if (/[a-zA-Z]/.test(s.charAt(i))) {
      let j = i;
      while (j < s.length && /[a-zA-Z]/.test(s.charAt(j))) j++;
      const name = s.slice(i, j);
      i = j;
      return name;
    }
    const c = s.charAt(i);
    i++;
    return c;
  }

  function readGroupRaw() {
    skipSpace();
    if (i >= s.length) return '';
    if (s.charAt(i) !== '{') {
      const c = s.charAt(i);
      i++;
      return c;
    }
    i++;
    let depth = 1;
    let out = '';
    while (i < s.length) {
      const c = s.charAt(i);
      if (c === '\\') {
        out += s.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (c === '{') { depth++; out += c; i++; continue; }
      if (c === '}') {
        depth--;
        i++;
        if (!depth) break;
        out += c;
        continue;
      }
      out += c;
      i++;
    }
    return out;
  }

  function readDelim() {
    skipSpace();
    if (i >= s.length) return '';
    if (s.charAt(i) === '\\') {
      const n = readCmdName();
      if (n === '{') return '{';
      if (n === '}') return '}';
      if (n === '|') return '‖';
      if (n === 'lvert' || n === 'rvert') return '|';
      if (n === 'lVert' || n === 'rVert') return '‖';
      if (n === 'langle') return '⟨';
      if (n === 'rangle') return '⟩';
      if (n === '[') return '[';
      if (n === ']') return ']';
      return '';
    }
    const c = s.charAt(i);
    i++;
    return c === '.' ? '' : c;
  }

  function addAtom(row, atom) {
    if (!atom) return;
    let sup = null;
    let sub = null;

    for (;;) {
      const save = i;
      skipSpace();
      if (s.charAt(i) === '^') { i++; sup = parseArg(); continue; }
      if (s.charAt(i) === '_') { i++; sub = parseArg(); continue; }
      i = save;
      break;
    }

    if (atom.t === 'nary') {
      if (sup) atom.sup = sup;
      if (sub) atom.sub = sub;
      row.items.push(atom);
      return;
    }

    if (sup || sub) {
      // 连续上下标（面板模板 _{}^{} 就是这条路径）必须并入同一节点，
      // 否则会嵌套出两个 .mp-scripts 容器，渲染成一左一右的斜线
      if (atom.t === 'script' && !rowHasContent(atom.base)
          && !(sup && atom.sup) && !(sub && atom.sub)) {
        if (sup) atom.sup = sup;
        if (sub) atom.sub = sub;
        row.items.push(atom);
        return;
      }

      let base = atom;
      if (base.t === 'txt' && Array.from(base.text).length > 1) {
        const chars = Array.from(base.text);
        const head = chars.slice(0, chars.length - 1).join('');
        const tail = chars[chars.length - 1];
        const prev = row.items[row.items.length - 1];
        if (prev && prev.t === 'txt') prev.text += head;
        else row.items.push(newLocalTxt(head));
        base = newLocalTxt(tail);
      }
      row.items.push(makeScript(base, sup, sub));
      return;
    }

    const last = row.items[row.items.length - 1];
    if (atom.t === 'txt' && last && last.t === 'txt') {
      last.text += atom.text;
      return;
    }
    row.items.push(atom);
  }

  function parseArg() {
    skipSpace();
    const row = newLocalRow();
    if (i >= s.length) return row;
    if (s.charAt(i) === '{') {
      i++;
      const body = parseRow(function () { return s.charAt(i) === '}'; });
      if (s.charAt(i) === '}') i++;
      return body;
    }
    if (s.charAt(i) === '\\') {
      const name = readCmdName();
      const atom = cmdNode(name, null);
      if (atom) addAtom(row, atom);
      return row;
    }
    const c = s.charAt(i);
    i++;
    row.items.push(newLocalTxt(c));
    return row;
  }

  function parseRow(stop) {
    const row = newLocalRow();
    let guard = 0;
    while (i < s.length) {
      if (++guard > 50000) break;
      skipSpace();
      if (i >= s.length) break;
      if (stop && stop()) break;
      const before = i;
      const atom = parseAtom(row);
      if (!atom) break;
      addAtom(row, atom);
      if (i === before) i++;
    }
    return row;
  }

  function parseAtom(row) {
    if (i >= s.length) return null;
    const c = s.charAt(i);

    if (c === '{') {
      i++;
      const body = parseRow(function () { return s.charAt(i) === '}'; });
      if (s.charAt(i) === '}') i++;
      return { t: 'group', id: _nodeId++, body: body };
    }

    if (c === '\\') {
      const name = readCmdName();
      return cmdNode(name, row);
    }

    if (c === MARK) {
      i++;
      if (row && !markerRow) markerRow = row;
      return newLocalTxt(MARK);
    }

    // 开头就是 _ / ^（没有基座）：生成空基座的上下标，
    // 否则会被当成普通字符，序列化成 \_ 或裸 ^，模板 _{@} 就是这条路径。
    if (c === '_' || c === '^') {
      i++;
      const arg = parseArg();
      return makeScript(null, c === '^' ? arg : null, c === '_' ? arg : null);
    }

    i++;
    return newLocalTxt(c);
  }

  function cmdNode(name, row) {
    switch (name) {
      case 'frac':
      case 'dfrac':
      case 'tfrac':
        return { t: 'frac', id: _nodeId++, num: parseArg(), den: parseArg(), style: name };

      case 'sqrt': {
        skipSpace();
        let index = null;
        if (s.charAt(i) === '[') {
          i++;
          index = parseRow(function () { return s.charAt(i) === ']'; });
          if (s.charAt(i) === ']') i++;
        }
        return { t: 'sqrt', id: _nodeId++, body: parseArg(), index: index };
      }

      case 'left': {
        const open = readDelim();
        const body = parseRow(function () { return at('\\right'); });
        let close = '';
        if (at('\\right')) {
          i += 6;
          close = readDelim();
        }
        return { t: 'delim', id: _nodeId++, open: open, close: close, body: body };
      }

      case 'right':
        readDelim();
        return null;

      case 'begin': {
        const env = readGroupRaw().trim();
        return parseEnv(env);
      }

      case 'end':
        readGroupRaw();
        return null;

      case 'text':
      case 'mbox':
      case 'textrm':
      case 'textnormal':
        return { t: 'text', id: _nodeId++, text: readGroupRaw() };

      case 'operatorname':
        return { t: 'opname', id: _nodeId++, text: readGroupRaw() };

      case 'binom':
        return { t: 'binom', id: _nodeId++, n: parseArg(), k: parseArg() };

      case 'boxed':
        return { t: 'boxed', id: _nodeId++, body: parseArg() };

      case 'overbrace':
      case 'underbrace':
        return { t: 'brace', id: _nodeId++, body: parseArg(), dir: name };

      case 'overset':
      case 'underset':
      case 'stackrel': {
        const top = parseArg();
        const base = parseArg();
        return { t: 'stack', id: _nodeId++, top: top, base: base, dir: name };
      }

      default:
        break;
    }

    if (STYLE_CMDS[name]) {
      const style = STYLE_CMDS[name];
      const body = parseArg();
      const styled = styledMap()[style];
      if (styled) {
        const letters = singleLetters(body);
        if (letters) {
          let out = '';
          let okAll = true;
          for (let k = 0; k < letters.length; k++) {
            const m = styled[letters.charAt(k)];
            if (!m) { okAll = false; break; }
            out += m;
          }
          if (okAll && out) return newLocalTxt(out);
        }
      }
      return { t: 'style', id: _nodeId++, style: style, body: body };
    }
    if (ACCENTS[name]) {
      return { t: 'accent', id: _nodeId++, accent: name, body: parseArg() };
    }
    if (NARY_OPS[name]) {
      return { t: 'nary', id: _nodeId++, op: name, sub: null, sup: null };
    }
    if (name === '\\') {
      return { t: 'raw', id: _nodeId++, tex: '\\\\' };
    }
    if (name === '&' || name === '#' || name === '%' || name === '$' || name === '_' || name === '{' || name === '}') {
      return newLocalTxt(name);
    }
    if (Object.prototype.hasOwnProperty.call(SPACE_CMDS, name)) {
      const sp = SPACE_CMDS[name];
      return sp ? newLocalTxt(sp) : null;
    }

    if (CMD_ALIASES[name] && CMD_ALIASES[name] !== name) return cmdNode(CMD_ALIASES[name], row);

    if (OPNAMES[name]) return { t: 'opname', id: _nodeId++, text: name, cmd: name };

    const key = '\\' + name;
    if (TEX_TO_GLYPH && TEX_TO_GLYPH.has(key)) return newLocalTxt(TEX_TO_GLYPH.get(key));
    return { t: 'raw', id: _nodeId++, tex: key };
  }

  function parseEnv(env) {
    let colspec = '';
    if (env === 'array' || env === 'alignat' || env === 'alignedat') {
      skipSpace();
      if (s.charAt(i) === '{') colspec = readGroupRaw();
    }

    const rows = [];
    let cells = [newLocalRow()];
    let guard = 0;

    while (i < s.length) {
      if (++guard > 20000) break;
      skipSpace();
      if (at('\\end')) break;
      if (s.charAt(i) === '&') {
        i++;
        cells.push(newLocalRow());
        continue;
      }
      if (s.startsWith('\\\\', i)) {
        i += 2;
        rows.push(cells);
        cells = [newLocalRow()];
        continue;
      }
      const atom = parseAtom(cells[cells.length - 1]);
      if (!atom) {
        if (i < s.length) i++;
        continue;
      }
      addAtom(cells[cells.length - 1], atom);
    }

    rows.push(cells);
    if (at('\\end')) {
      i += 4;
      readGroupRaw();
    }

    // 去掉尾部纯空行（常见于 \begin{cases} ... \\ \end{cases}）
    while (rows.length > 1) {
      const last = rows[rows.length - 1];
      let empty = true;
      for (let c = 0; c < last.length; c++) {
        if (rowHasContent(last[c])) { empty = false; break; }
      }
      if (!empty) break;
      rows.pop();
    }

    return { t: 'matrix', id: _nodeId++, env: env, rows: rows, colspec: colspec };
  }

  const root = parseRow(null);
  normalizeRows(root);
  return { root: root, markerRow: markerRow };
}

/* -------------------------------------------------------------------------- */
/* AST -> LaTeX                                                               */
/* -------------------------------------------------------------------------- */

function texEscape(text) {
  const str = String(text === undefined || text === null ? '' : text);
  let out = '';
  const chars = Array.from(str);
  for (let k = 0; k < chars.length; k++) {
    const ch = chars[k];
    const mapped = GLYPH_TO_TEX ? GLYPH_TO_TEX.get(ch) : null;
    if (mapped) {
      out += mapped;
      const next = chars[k + 1];
      // 只有控制序列后跟字母时才需要空格分隔，避免 \alphax
      if (mapped.charAt(0) === '\\' && next && /[a-zA-Z]/.test(next)) out += ' ';
      continue;
    }
    if (ch === '\n' || ch === '\r') { out += ' '; continue; }
    if (ch === '\\') { out += '\\backslash '; continue; }
    if (ch === '~') { out += '\\ '; continue; }
    if ('%$#&_{}'.indexOf(ch) >= 0) { out += '\\' + ch; continue; }
    out += ch;
  }
  return out;
}

function texDelim(d) {
  if (!d) return '.';
  if (d === '{') return '\\{';
  if (d === '}') return '\\}';
  if (d === '‖') return '\\|';
  if (d === '⟨') return '\\langle';
  if (d === '⟩') return '\\rangle';
  if (d === '\\') return '\\backslash ';
  return d;
}

function rowToLatex(row) {
  if (!row || !row.items) return '';
  let out = '';
  for (let i = 0; i < row.items.length; i++) {
    const piece = nodeToLatex(row.items[i]);
    // 控制词后面紧跟字母时必须留空格，否则 \sin + x 会拼成 \sinx
    if (out && /\\[a-zA-Z]+$/.test(out) && /^[a-zA-Z]/.test(piece)) out += ' ';
    out += piece;
  }
  return out;
}

function scriptPart(tex, cmd) {
  if (!tex) return '';
  return cmd + '{' + tex + '}';
}

function nodeToLatex(node) {
  if (!node) return '';
  switch (node.t) {
    case 'txt':
      return texEscape(node.text);

    case 'row':
      return rowToLatex(node);

    case 'group':
      return '{' + rowToLatex(node.body) + '}';

    case 'frac': {
      const cmd = node.style === 'dfrac' || node.style === 'tfrac' ? node.style : 'frac';
      return '\\' + cmd + '{' + rowToLatex(node.num) + '}{' + rowToLatex(node.den) + '}';
    }

    case 'sqrt':
      return '\\sqrt' + (node.index ? '[' + rowToLatex(node.index) + ']' : '') +
        '{' + rowToLatex(node.body) + '}';

    case 'script': {
      let base = nodeToLatex(node.base);
      if (node.base && node.base.t === 'script') base = '{' + base + '}';
      return base + scriptPart(rowToLatex(node.sub), '_') + scriptPart(rowToLatex(node.sup), '^');
    }

    case 'nary': {
      let out = '\\' + node.op;
      const sub = node.sub ? rowToLatex(node.sub) : '';
      const sup = node.sup ? rowToLatex(node.sup) : '';
      if (sub) out += '_{' + sub + '}';
      if (sup) out += '^{' + sup + '}';
      return out;
    }

    case 'delim':
      return '\\left' + texDelim(node.open) + rowToLatex(node.body) + '\\right' + texDelim(node.close);

    case 'matrix': {
      const rows = node.rows.map(function (cells) {
        return cells.map(rowToLatex).join(' & ');
      });
      const head = '\\begin{' + node.env + '}' + (node.colspec ? '{' + node.colspec + '}' : '');
      return head + ' ' + rows.join(' \\\\ ') + ' \\end{' + node.env + '}';
    }

    case 'text':
      return '\\text{' + node.text + '}';

    case 'opname':
      if (node.cmd) return '\\' + node.cmd;
      return '\\operatorname{' + node.text + '}';

    case 'style': {
      const back = { rm: 'mathrm', bf: 'mathbf', it: 'mathit', cal: 'mathcal', bb: 'mathbb', frak: 'mathfrak', sf: 'mathsf', tt: 'mathtt' };
      return '\\' + (back[node.style] || 'mathrm') + '{' + rowToLatex(node.body) + '}';
    }

    case 'accent':
      return '\\' + node.accent + '{' + rowToLatex(node.body) + '}';

    case 'binom':
      return '\\binom{' + rowToLatex(node.n) + '}{' + rowToLatex(node.k) + '}';

    case 'boxed':
      return '\\boxed{' + rowToLatex(node.body) + '}';

    case 'brace':
      return '\\' + node.dir + '{' + rowToLatex(node.body) + '}';

    case 'stack': {
      const cmd = node.dir || 'overset';
      return '\\' + cmd + '{' + rowToLatex(node.top) + '}{' + rowToLatex(node.base) + '}';
    }

    case 'raw':
      return node.tex;

    default:
      return '';
  }
}

/* -------------------------------------------------------------------------- */
/* LaTeX helpers                                                              */
/* -------------------------------------------------------------------------- */

/** 生成面板按钮的预览 LaTeX（把占位符换成看得见的方块） */
function previewOf(item) {
  if (item && item.p) return item.p;
  let s = String((item && item.t) || '');
  s = s.replace(/@/g, '\\square ');
  s = s.replace(/\{\s*\}/g, '{\\square}');
  return s;
}

/** 网页/论文复制来的 LaTeX 清洗 */
function cleanLatex(raw) {
  let s = String(raw === undefined || raw === null ? '' : raw);
  s = s.replace(/^\uFEFF/, '').trim();
  if (!s) return s;

  s = s.replace(/^```[a-zA-Z]*\s*\n?/, '').replace(/\n?```\s*$/, '').trim();

  s = s.replace(/^\$\$([\s\S]*)\$\$$/, '$1').trim();
  s = s.replace(/^\$([\s\S]*)\$$/, '$1').trim();
  s = s.replace(/^\\\[([\s\S]*)\\\]$/, '$1').trim();
  s = s.replace(/^\\\(([\s\S]*)\\\)$/, '$1').trim();

  s = s.replace(/\\begin\{(equation|displaymath|math)\*?\}/g, '');
  s = s.replace(/\\end\{(equation|displaymath|math)\*?\}/g, '');
  s = s.replace(/\\begin\{(align|alignat|gather|multline|flalign|eqnarray)\*?\}(\{[^{}]*\})?/g, '\\begin{aligned}');
  s = s.replace(/\\end\{(align|alignat|gather|multline|flalign|eqnarray)\*?\}/g, '\\end{aligned}');

  s = s.replace(/\\label\{[^{}]*\}/g, '');
  s = s.replace(/\\tag\*?\{[^{}]*\}/g, '');
  s = s.replace(/\\nonumber/g, '').replace(/\\notag/g, '');
  s = s.replace(/\\displaystyle/g, '');
  s = s.replace(/\\allowbreak|\\hspace\*?\{[^{}]*\}/g, '');
  s = s.replace(/^\s*\{\s*\\displaystyle\s*/g, '{');
  s = s.replace(/[ \t]+\n/g, '\n');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

/** 生成 n×m 矩阵模板，单元格用 {} 占位以便 Tab 跳转 */
function matrixLatex(rows, cols, style) {
  let env = 'matrix';
  if (style === 'paren') env = 'pmatrix';
  else if (style === 'brack') env = 'bmatrix';
  else if (style === 'vert') env = 'vmatrix';

  const body = [];
  for (let r = 1; r <= rows; r++) {
    const cells = [];
    for (let c = 1; c <= cols; c++) cells.push('{}');
    body.push(cells.join(' & '));
  }
  return '\\begin{' + env + '} ' + body.join(' \\\\ ') + ' \\end{' + env + '}';
}

/**
 * 在整段文本里定位光标所在的公式区间。
 * 支持 $$…$$、$…$、\[…\]、\(…\)，跳过转义 \$。
 */
function findMathSpan(text, offset) {
  const n = text.length;
  const spans = [];
  let i = 0;

  while (i < n) {
    const c = text.charAt(i);

    if (c === '\\') {
      const nx = text.charAt(i + 1);
      if (nx === '[') {
        const end = text.indexOf('\\]', i + 2);
        if (end >= 0) {
          spans.push({ start: i, end: end + 2, innerFrom: i + 2, innerTo: end, display: true });
          i = end + 2;
          continue;
        }
      } else if (nx === '(') {
        const end = text.indexOf('\\)', i + 2);
        if (end >= 0) {
          spans.push({ start: i, end: end + 2, innerFrom: i + 2, innerTo: end, display: false });
          i = end + 2;
          continue;
        }
      }
      i += 2;
      continue;
    }

    if (c === '$') {
      if (text.charAt(i + 1) === '$') {
        const end = text.indexOf('$$', i + 2);
        if (end >= 0) {
          spans.push({ start: i, end: end + 2, innerFrom: i + 2, innerTo: end, display: true });
          i = end + 2;
          continue;
        }
        i += 2;
        continue;
      }
      let j = i + 1;
      let close = -1;
      while (j < n) {
        const cj = text.charAt(j);
        if (cj === '\\') { j += 2; continue; }
        if (cj === '\n') break;
        if (cj === '$') { close = j; break; }
        j++;
      }
      if (close >= 0) {
        spans.push({ start: i, end: close + 1, innerFrom: i + 1, innerTo: close, display: false });
        i = close + 1;
        continue;
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  let best = null;
  for (let k = 0; k < spans.length; k++) {
    const sp = spans[k];
    if (offset >= sp.start && offset <= sp.end) {
      if (!best || (sp.end - sp.start) < (best.end - best.start)) best = sp;
    }
  }
  return best;
}

/* -------------------------------------------------------------------------- */
/* 符号 / 模板面板数据                                                        */
/* -------------------------------------------------------------------------- */

/** 纯符号：g 为显示字形，t 为插入的 LaTeX */
function G(g, t, tip) { return { g: g, t: t, tip: tip || t }; }
/** 模板：p 为预览 LaTeX，t 为插入模板（@ 表示光标/选区落点，{} 表示后续空位） */
function T(t, p, tip) { return { t: t, p: p, tip: tip || t }; }

const PALETTES = [
  {
    id: 'common',
    name: '常用',
    items: [
      T('\\frac{@}{}', '\\frac{a}{b}', '分式 fraction'),
      T('\\dfrac{@}{}', '\\dfrac{a}{b}', '大号分式 display fraction'),
      T('\\sqrt{@}', '\\sqrt{x}', '平方根 sqrt'),
      T('\\sqrt[@]{}', '\\sqrt[n]{x}', 'n 次根 nth root'),
      T('^{@}', 'x^{2}', '上标 superscript'),
      T('_{@}', 'x_{1}', '下标 subscript'),
      T('_{}^{}', 'x_{1}^{2}', '同时上下标'),
      T('\\left(@\\right)', '\\left(a\\right)', '自适应圆括号 parentheses'),
      T('\\left[@\\right]', '\\left[a\\right]', '自适应方括号 brackets'),
      T('\\left|@\\right|', '\\left|x\\right|', '绝对值 absolute'),
      T('\\sum_{}^{}', '\\textstyle\\sum_{i=1}^{n}', '求和 sum'),
      T('\\prod_{}^{}', '\\textstyle\\prod_{i=1}^{n}', '连乘 product'),
      T('\\int_{}^{}', '\\int_{a}^{b} f(x)\\,dx', '定积分 definite integral'),
      T('\\int{@}\\,dx', '\\int f(x)\\,dx', '不定积分 integral'),
      T('\\iint_{@}', '\\iint_{D}', '二重积分 double integral'),
      T('\\oint_{@}', '\\oint_{C}', '环路积分 contour integral'),
      T('\\lim_{@ \\to }', '\\lim_{x \\to 0}', '极限 limit'),
      T('\\frac{\\mathrm{d}@}{\\mathrm{d}x}', '\\frac{\\mathrm{d}}{\\mathrm{d}x}', '导数 derivative'),
      T('\\frac{\\partial @}{\\partial x}', '\\frac{\\partial}{\\partial x}', '偏导 partial derivative'),
      T('\\vec{@}', '\\vec{F}', '矢量 vector'),
      T('\\hat{@}', '\\hat{x}', '帽子 hat'),
      T('\\bar{@}', '\\bar{x}', '平均值 / 共轭 bar'),
      T('\\text{@}', '\\text{文字}', '文本 text'),
      T('\\begin{cases} {@} & \\text{} \\\\ {} & \\text{} \\end{cases}',
        '\\begin{cases} a & x>0 \\\\ b & x\\le 0 \\end{cases}', '分段函数 cases'),
      T('\\begin{pmatrix} {} & {} \\\\ {} & {} \\end{pmatrix}',
        '\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}', '2×2 矩阵 matrix'),
      T('\\begin{aligned} {@} &= \\\\ {} &= \\end{aligned}',
        '\\begin{aligned} y &= a\\\\ &= b \\end{aligned}', '多行对齐 aligned'),
      G('∞', '\\infty', '无穷 infinity'),
      G('×', '\\times', '乘号 times'),
      G('·', '\\cdot', '点乘 cdot'),
      G('±', '\\pm', '正负 plus-minus'),
      G('≠', '\\neq', '不等于 neq'),
      G('≤', '\\leq', '小于等于 leq'),
      G('≥', '\\geq', '大于等于 geq'),
      G('≈', '\\approx', '约等于 approx'),
      G('°', '^{\\circ}', '角度 degree'),
      G('→', '\\rightarrow', '箭头 arrow')
    ]
  },
  {
    id: 'greek',
    name: '希腊',
    items: [
      G('α', '\\alpha', 'alpha'), G('β', '\\beta', 'beta'), G('γ', '\\gamma', 'gamma'),
      G('δ', '\\delta', 'delta'), G('ε', '\\epsilon', 'epsilon'), G('ϵ', '\\varepsilon', 'varepsilon'),
      G('ζ', '\\zeta', 'zeta'), G('η', '\\eta', 'eta'), G('θ', '\\theta', 'theta'),
      G('ϑ', '\\vartheta', 'vartheta'), G('ι', '\\iota', 'iota'), G('κ', '\\kappa', 'kappa'),
      G('λ', '\\lambda', 'lambda'), G('μ', '\\mu', 'mu'), G('ν', '\\nu', 'nu'),
      G('ξ', '\\xi', 'xi'), G('π', '\\pi', 'pi'), G('ϖ', '\\varpi', 'varpi'),
      G('ρ', '\\rho', 'rho'), G('ϱ', '\\varrho', 'varrho'), G('σ', '\\sigma', 'sigma'),
      G('ς', '\\varsigma', 'varsigma'), G('τ', '\\tau', 'tau'), G('υ', '\\upsilon', 'upsilon'),
      G('φ', '\\phi', 'phi'), G('ϕ', '\\varphi', 'varphi'), G('χ', '\\chi', 'chi'),
      G('ψ', '\\psi', 'psi'), G('ω', '\\omega', 'omega'),
      G('Γ', '\\Gamma', 'Gamma'), G('Δ', '\\Delta', 'Delta'), G('Θ', '\\Theta', 'Theta'),
      G('Λ', '\\Lambda', 'Lambda'), G('Ξ', '\\Xi', 'Xi'), G('Π', '\\Pi', 'Pi'),
      G('Σ', '\\Sigma', 'Sigma'), G('Υ', '\\Upsilon', 'Upsilon'), G('Φ', '\\Phi', 'Phi'),
      G('Ψ', '\\Psi', 'Psi'), G('Ω', '\\Omega', 'Omega')
    ]
  },
  {
    id: 'ops',
    name: '运算',
    items: [
      G('+', '+', '加'), G('−', '-', '减'), G('×', '\\times', '乘'), G('÷', '\\div', '除'),
      G('±', '\\pm', '正负'), G('∓', '\\mp', '负正'), G('·', '\\cdot', '点乘'),
      G('∗', '\\ast', '星号'), G('⊗', '\\otimes', '张量积'), G('⊕', '\\oplus', '直和'),
      G('⊙', '\\odot', '哈达玛积'), G('∘', '\\circ', '复合'),
      G('=', '=', '等于'), G('≠', '\\neq', '不等于'), G('≈', '\\approx', '约等于'),
      G('≡', '\\equiv', '恒等于'), G('≅', '\\cong', '全等'), G('∼', '\\sim', '相似'),
      G('∝', '\\propto', '正比'), G('≪', '\\ll', '远小于'), G('≫', '\\gg', '远大于'),
      G('<', '<', '小于'), G('>', '>', '大于'), G('≤', '\\leq', '小于等于'), G('≥', '\\geq', '大于等于'),
      G('∑', '\\sum', '求和'), G('∏', '\\prod', '连乘'), G('∫', '\\int', '积分'),
      G('∬', '\\iint', '二重积分'), G('∮', '\\oint', '环路积分'),
      G('∂', '\\partial', '偏导'), G('∇', '\\nabla', '梯度'), G('∞', '\\infty', '无穷'),
      G('%', '\\%', '百分号'), G('‰', '\\text{‰}', '千分号'),
      G('√', '\\sqrt{}', '根号'), G('∠', '\\angle', '角'), G('⊥', '\\perp', '垂直'),
      G('∥', '\\parallel', '平行'), G('△', '\\triangle', '三角形'),
      G('°', '^{\\circ}', '度'), G('′', "'", '分'), G('″', "''", '秒')
    ]
  },
  {
    id: 'struct',
    name: '结构',
    items: [
      T('\\begin{pmatrix} {} & {} \\\\ {} & {} \\end{pmatrix}',
        '\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}', '圆括号矩阵 pmatrix'),
      T('\\begin{bmatrix} {} & {} \\\\ {} & {} \\end{bmatrix}',
        '\\begin{bmatrix} a & b \\\\ c & d \\end{bmatrix}', '方括号矩阵 bmatrix'),
      T('\\begin{vmatrix} {} & {} \\\\ {} & {} \\end{vmatrix}',
        '\\begin{vmatrix} a & b \\\\ c & d \\end{vmatrix}', '行列式 vmatrix'),
      T('\\begin{matrix} {} & {} \\\\ {} & {} \\end{matrix}',
        '\\begin{matrix} a & b \\\\ c & d \\end{matrix}', '无括号矩阵 matrix'),
      T('\\begin{array}{cc} {} & {} \\\\ {} & {} \\end{array}',
        '\\begin{array}{cc} a & b \\\\ c & d \\end{array}', 'array 环境'),
      T('\\begin{cases} {@} & \\text{} \\\\ {} & \\text{} \\end{cases}',
        '\\begin{cases} a & x>0 \\\\ b & x\\le 0 \\end{cases}', '分段函数 cases'),
      T('\\begin{aligned} {@} &= \\\\ {} &= \\end{aligned}',
        '\\begin{aligned} y &= a\\\\ &= b \\end{aligned}', '等号对齐 aligned'),
      T('\\begin{aligned} {@} \\\\ {} \\end{aligned}',
        '\\begin{aligned} a \\\\ b \\end{aligned}', '多行居中 aligned'),
      T('\\binom{@}{}', '\\binom{n}{k}', '组合数 binomial'),
      T('\\frac{@}{}', '\\frac{a}{b}', '分式 fraction'),
      T('\\sqrt[@]{}', '\\sqrt[n]{x}', 'n 次根'),
      T('\\overline{@}', '\\overline{AB}', '上划线 overline'),
      T('\\underline{@}', '\\underline{AB}', '下划线 underline'),
      T('\\overbrace{@}^{}', '\\overbrace{a+b}^{n}', '上大括号 overbrace'),
      T('\\underbrace{@}_{}', '\\underbrace{a+b}_{n}', '下大括号 underbrace'),
      T('\\overset{@}{}', '\\overset{\\text{def}}{=}', '上方标注 overset'),
      T('\\underset{@}{}', '\\underset{x\\to 0}{\\lim}', '下方标注 underset'),
      T('\\stackrel{@}{}', '\\stackrel{?}{=}', '叠加符号 stackrel'),
      T('\\substack{@ \\\\ }', '\\substack{a \\\\ b}', '多行上下标 substack'),
      T('\\boxed{@}', '\\boxed{E=mc^2}', '方框 boxed'),
      T('\\mathbb{@}', '\\mathbb{R}', '数集（双线）'),
      T('\\mathcal{@}', '\\mathcal{L}', '花体 calligraphic'),
      T('\\mathfrak{@}', '\\mathfrak{g}', '哥特体 fraktur'),
      T('\\mathbf{@}', '\\mathbf{v}', '粗体 bold'),
      T('\\mathrm{@}', '\\mathrm{d}x', '正体 roman'),
      T('\\operatorname{@}', '\\operatorname{argmax}', '自定义算子'),
      T('\\left. @ \\right|_{}', '\\left. f(x) \\right|_{x=0}', '求值竖线'),
      T('\\quad', '\\quad', '大空格 quad'),
      T('\\,', '\\,', '细空格'),
      T('\\cdots', '\\cdots', '省略号（横）'),
      T('\\vdots', '\\vdots', '省略号（竖）'),
      T('\\ddots', '\\ddots', '省略号（斜）')
    ]
  },
  {
    id: 'matrix',
    name: '矩阵',
    items: []
  },
  {
    id: 'arrow',
    name: '箭头',
    items: [
      G('←', '\\leftarrow', '左箭头'), G('→', '\\rightarrow', '右箭头'),
      G('↔', '\\leftrightarrow', '双向箭头'), G('⇐', '\\Leftarrow', '左双箭头'),
      G('⇒', '\\Rightarrow', '推出'), G('⇔', '\\Leftrightarrow', '等价'),
      G('↑', '\\uparrow', '上箭头'), G('↓', '\\downarrow', '下箭头'),
      G('⇑', '\\Uparrow', '上双箭头'), G('⇓', '\\Downarrow', '下双箭头'),
      G('↦', '\\mapsto', '映射'), G('⟶', '\\longrightarrow', '长右箭头'),
      G('⟹', '\\Longrightarrow', '长推出'), G('⟺', '\\Longleftrightarrow', '长等价'),
      G('↗', '\\nearrow', '右上'), G('↘', '\\searrow', '右下'),
      G('↙', '\\swarrow', '左下'), G('↖', '\\nwarrow', '左上'),
      G('↪', '\\hookrightarrow', '嵌入'), G('⇀', '\\rightharpoonup', '右半箭头'),
      G('∵', '\\because', '因为'), G('∴', '\\therefore', '所以'),
      G('∀', '\\forall', '任意'), G('∃', '\\exists', '存在'), G('∄', '\\nexists', '不存在'),
      G('∈', '\\in', '属于'), G('∉', '\\notin', '不属于'), G('∋', '\\ni', '包含元素'),
      G('⊂', '\\subset', '真子集'), G('⊃', '\\supset', '真超集'),
      G('⊆', '\\subseteq', '子集'), G('⊇', '\\supseteq', '超集'),
      G('⊄', '\\not\\subset', '非子集'), G('∪', '\\cup', '并集'), G('∩', '\\cap', '交集'),
      G('∅', '\\emptyset', '空集'), G('¬', '\\neg', '非'), G('∧', '\\wedge', '且'),
      G('∨', '\\vee', '或'), G('ℝ', '\\mathbb{R}', '实数集'), G('ℕ', '\\mathbb{N}', '自然数集'),
      G('ℤ', '\\mathbb{Z}', '整数集'), G('ℚ', '\\mathbb{Q}', '有理数集'), G('ℂ', '\\mathbb{C}', '复数集')
    ]
  }
];

const PALETTE_MAP = {};
PALETTES.forEach((p) => { PALETTE_MAP[p.id] = p; });



/* -------------------------------------------------------------------------- */
/* 语法树 -> DOM（可视化编辑器）                                              */
/* -------------------------------------------------------------------------- */

function childRows(node) {
  const out = [];
  if (!node) return out;
  if (node.body) out.push(node.body);
  if (node.num) out.push(node.num);
  if (node.den) out.push(node.den);
  if (node.index) out.push(node.index);
  if (node.sup) out.push(node.sup);
  if (node.sub) out.push(node.sub);
  if (node.base && node.base.t === 'row') out.push(node.base);
  if (node.n) out.push(node.n);
  if (node.k) out.push(node.k);
  if (node.top) out.push(node.top);
  if (node.rows) {
    for (let r = 0; r < node.rows.length; r++) {
      for (let c = 0; c < node.rows[r].length; c++) out.push(node.rows[r][c]);
    }
  }
  return out;
}

function collectRows(node, acc) {
  if (!node) return acc;
  if (node.t === 'row') {
    acc.push(node);
    node.items.forEach(function (it) { collectRows(it, acc); });
    return acc;
  }
  childRows(node).forEach(function (r) { collectRows(r, acc); });
  return acc;
}

function firstEmptyRow(node) {
  const rows = collectRows(node, []);
  for (let i = 0; i < rows.length; i++) {
    if (!rowHasContent(rows[i])) return rows[i];
  }
  return rows[0] || null;
}

function lastEmptyRow(node) {
  const rows = collectRows(node, []);
  for (let i = rows.length - 1; i >= 0; i--) {
    if (!rowHasContent(rows[i])) return rows[i];
  }
  return rows[rows.length - 1] || null;
}

/** 找到拥有 targetRow 的父节点：返回 { row, index } */
function findParentNode(root, targetRow) {
  if (!root) return null;
  const items = root.items || [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const kids = childRows(it);
    for (let k = 0; k < kids.length; k++) {
      if (kids[k] === targetRow) return { row: root, index: i, node: it };
    }
    for (let k = 0; k < kids.length; k++) {
      const deeper = findParentNode(kids[k], targetRow);
      if (deeper) return deeper;
    }
  }
  return null;
}

function renderRowEl(row, ctx) {
  const el = h('span', 'mp-row');
  el.setAttribute('data-row', String(row.id));
  ctx.rowEls.set(row.id, el);

  if (!row.items.length) row.items.push(newTxt(''));

  for (let i = 0; i < row.items.length; i++) {
    const node = row.items[i];
    el.appendChild(renderNodeEl(node, row, ctx));
  }
  return el;
}

function renderTxtEl(node, row, ctx) {
  const el = h('span', 'mp-txt');
  el.setAttribute('contenteditable', 'true');
  el.setAttribute('spellcheck', 'false');
  el.setAttribute('data-node', String(node.id));
  el.classList.toggle('is-empty', !node.text);
  if (row === ctx.root) {
    // 长提示只在整块画布为空时出现；已有公式时行末空位保持低调
    if (!rowHasContent(ctx.root)) {
      el.setAttribute('data-ph', '点下方符号，或直接输入');
      el.classList.add('is-root-hint');
    }
  } else {
    el.setAttribute('data-ph', '□');
  }
  el.textContent = node.text || '';
  ctx.txtIndex.set(node.id, { node: node, row: row, el: el });
  return el;
}

function renderNodeEl(node, row, ctx) {
  if (!node) return h('span');

  switch (node.t) {
    case 'txt':
      return renderTxtEl(node, row, ctx);

    case 'group': {
      const el = h('span', 'mp-group');
      el.appendChild(renderRowEl(node.body, ctx));
      return el;
    }

    case 'frac': {
      const el = h('span', 'mp-frac');
      const num = h('span', 'mp-cell mp-num');
      num.appendChild(renderRowEl(node.num, ctx));
      const bar = h('span', 'mp-bar');
      const den = h('span', 'mp-cell mp-den');
      den.appendChild(renderRowEl(node.den, ctx));
      el.appendChild(num);
      el.appendChild(bar);
      el.appendChild(den);
      return el;
    }

    case 'sqrt': {
      const el = h('span', 'mp-sqrt');
      const idx = h('span', 'mp-sqrt-idx');
      if (node.index) idx.appendChild(renderRowEl(node.index, ctx));
      idx.classList.toggle('is-empty', !node.index);
      el.appendChild(idx);
      el.appendChild(h('span', 'mp-radical', '√'));
      const body = h('span', 'mp-sqrt-body');
      body.appendChild(renderRowEl(node.body, ctx));
      el.appendChild(body);
      return el;
    }

    case 'script': {
      const el = h('span', 'mp-script');

      // 空基座（如面板的 _{@} 模板）不占位，避免出现一个空白方块
      if (node.base && node.base.t === 'row') {
        if (rowHasContent(node.base)) {
          const base = h('span', 'mp-script-base');
          base.appendChild(renderRowEl(node.base, ctx));
          el.appendChild(base);
        }
      } else if (node.base) {
        const base = h('span', 'mp-script-base');
        base.appendChild(renderNodeEl(node.base, row, ctx));
        el.appendChild(base);
      }

      if (!node.sup && !node.sub) return el;

      const scripts = h('span', 'mp-scripts');
      const sup = h('span', 'mp-sup');
      const sub = h('span', 'mp-sub');
      if (node.sup) sup.appendChild(renderRowEl(node.sup, ctx));
      else sup.classList.add('is-empty');
      if (node.sub) sub.appendChild(renderRowEl(node.sub, ctx));
      else sub.classList.add('is-empty');
      scripts.appendChild(sup);
      scripts.appendChild(sub);
      el.appendChild(scripts);
      return el;
    }

    case 'nary': {
      const below = !!NARY_BELOW[node.op];
      const el = h('span', 'mp-nary ' + (below ? 'is-below' : 'is-side'));
      const op = h('span', 'mp-nary-op', NARY_OPS[node.op] ? glyphOfOp(node.op) : node.op);
      if (below) {
        const sup = h('span', 'mp-lim mp-lim-sup');
        if (node.sup) sup.appendChild(renderRowEl(node.sup, ctx)); else sup.classList.add('is-empty');
        const sub = h('span', 'mp-lim mp-lim-sub');
        if (node.sub) sub.appendChild(renderRowEl(node.sub, ctx)); else sub.classList.add('is-empty');
        el.appendChild(sup);
        el.appendChild(op);
        el.appendChild(sub);
      } else {
        const scripts = h('span', 'mp-scripts mp-scripts-side');
        const sup = h('span', 'mp-sup');
        if (node.sup) sup.appendChild(renderRowEl(node.sup, ctx)); else sup.classList.add('is-empty');
        const sub = h('span', 'mp-sub');
        if (node.sub) sub.appendChild(renderRowEl(node.sub, ctx)); else sub.classList.add('is-empty');
        scripts.appendChild(sup);
        scripts.appendChild(sub);
        el.appendChild(op);
        el.appendChild(scripts);
      }
      return el;
    }

    case 'delim': {
      const el = h('span', 'mp-delim');
      el.appendChild(h('span', 'mp-d mp-d-open', node.open || ''));
      el.appendChild(renderRowEl(node.body, ctx));
      el.appendChild(h('span', 'mp-d mp-d-close', node.close || ''));
      return el;
    }

    case 'matrix':
      return renderMatrixEl(node, ctx);

    case 'text': {
      const el = h('span', 'mp-text mp-txt');
      el.setAttribute('contenteditable', 'true');
      el.setAttribute('spellcheck', 'false');
      el.setAttribute('data-node', String(node.id));
      el.classList.toggle('is-empty', !node.text);
      el.setAttribute('data-ph', '文本');
      el.textContent = node.text || '';
      ctx.txtIndex.set(node.id, { node: node, row: null, el: el, isText: true });
      return el;
    }

    case 'opname':
      return h('span', 'mp-opname', node.text || '');

    case 'style': {
      const el = h('span', 'mp-style mp-style-' + node.style);
      el.appendChild(renderRowEl(node.body, ctx));
      return el;
    }

    case 'accent': {
      const el = h('span', 'mp-accent mp-accent-' + node.accent);
      const mark = h('span', 'mp-accent-mark', ACCENTS[node.accent] || '');
      const body = h('span', 'mp-accent-body');
      body.appendChild(renderRowEl(node.body, ctx));
      el.appendChild(mark);
      el.appendChild(body);
      return el;
    }

    case 'binom': {
      const el = h('span', 'mp-binom');
      el.appendChild(h('span', 'mp-d mp-d-open', '('));
      const stack = h('span', 'mp-binom-stack');
      const top = h('span', 'mp-cell mp-num');
      top.appendChild(renderRowEl(node.n, ctx));
      const bot = h('span', 'mp-cell mp-den');
      bot.appendChild(renderRowEl(node.k, ctx));
      stack.appendChild(top);
      stack.appendChild(bot);
      el.appendChild(stack);
      el.appendChild(h('span', 'mp-d mp-d-close', ')'));
      return el;
    }

    case 'boxed': {
      const el = h('span', 'mp-boxed');
      el.appendChild(renderRowEl(node.body, ctx));
      return el;
    }

    case 'brace': {
      const el = h('span', 'mp-brace-node ' + (node.dir === 'overbrace' ? 'is-over' : 'is-under'));
      const mark = h('span', 'mp-brace-mark', node.dir === 'overbrace' ? '⏞' : '⏟');
      const body = h('span', 'mp-brace-body');
      body.appendChild(renderRowEl(node.body, ctx));
      if (node.dir === 'overbrace') { el.appendChild(mark); el.appendChild(body); }
      else { el.appendChild(body); el.appendChild(mark); }
      return el;
    }

    case 'stack': {
      const el = h('span', 'mp-stack-node mp-stack-' + (node.dir || 'overset'));
      const top = h('span', 'mp-stack-top');
      top.appendChild(renderRowEl(node.top, ctx));
      const base = h('span', 'mp-stack-base');
      base.appendChild(renderRowEl(node.base, ctx));
      if ((node.dir || '') === 'underset') { el.appendChild(base); el.appendChild(top); }
      else { el.appendChild(top); el.appendChild(base); }
      return el;
    }

    case 'raw':
      return h('span', 'mp-raw', node.tex || '');

    case 'row':
      return renderRowEl(node, ctx);

    default:
      return h('span');
  }
}

function glyphOfOp(op) {
  const key = '\\' + op;
  if (TEX_TO_GLYPH && TEX_TO_GLYPH.has(key)) return TEX_TO_GLYPH.get(key);
  const fallback = {
    sum: '∑', prod: '∏', coprod: '∐', int: '∫', iint: '∬', iiint: '∭',
    oint: '∮', bigcup: '⋃', bigcap: '⋂'
  };
  return fallback[op] || op;
}

function renderMatrixEl(node, ctx) {
  const el = h('span', 'mp-matrix mp-env-' + node.env);
  const table = h('span', 'mp-mtable');
  const isAligned = node.env === 'aligned' || node.env === 'align' || node.env === 'alignat';

  node.rows.forEach(function (cells, r) {
    const rowEl = h('span', 'mp-mrow');
    cells.forEach(function (cellRow, c) {
      const cell = h('span', 'mp-mcell');
      if (isAligned) cell.classList.add(c % 2 === 0 ? 'is-right' : 'is-left');
      cell.appendChild(renderRowEl(cellRow, ctx));
      rowEl.appendChild(cell);
    });
    table.appendChild(rowEl);
  });

  el.appendChild(table);
  return el;
}

/* -------------------------------------------------------------------------- */
/* 光标工具                                                                   */
/* -------------------------------------------------------------------------- */

function caretOffsetIn(el) {
  const sel = window.getSelection ? window.getSelection() : null;
  if (!sel || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  if (!range || !el.contains(range.endContainer)) return null;
  const pre = range.cloneRange();
  pre.selectNodeContents(el);
  try { pre.setEnd(range.endContainer, range.endOffset); } catch (e) { return null; }
  return pre.toString().length;
}

function setCaretIn(el, offset) {
  if (!el) return;
  try { el.focus(); } catch (e) { /* ignore */ }
  const sel = window.getSelection ? window.getSelection() : null;
  if (!sel) return;
  const range = document.createRange();
  const walker = document.createTreeWalker(el, 4 /* SHOW_TEXT */, null);
  let acc = 0;
  let target = null;
  let n;
  while ((n = walker.nextNode())) {
    const len = n.nodeValue ? n.nodeValue.length : 0;
    if (acc + len >= offset) { target = n; break; }
    acc += len;
  }
  try {
    if (target) {
      range.setStart(target, Math.max(0, Math.min(offset - acc, target.nodeValue.length)));
    } else {
      range.selectNodeContents(el);
    }
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
  } catch (e) { /* ignore */ }
}

/* -------------------------------------------------------------------------- */
/* 可视化画布                                                                 */
/* -------------------------------------------------------------------------- */

class MathCanvas {
  constructor(opts) {
    const options = opts || {};
    this.onChange = typeof options.onChange === 'function' ? options.onChange : function () {};
    this.root = newRow();
    normalizeRows(this.root);
    this.ctx = null;
    this.activeTxt = null;
    this.el = h('div', 'mp-canvas');
    this.el.setAttribute('data-role', 'math-canvas');
    this.bind();
    this.render();
  }

  bind() {
    const self = this;

    this.el.addEventListener('input', function (e) {
      self.onInput(e);
    });

    this.el.addEventListener('keydown', function (e) {
      self.onKeyDown(e);
    });

    this.el.addEventListener('focusin', function (e) {
      const t = e.target;
      if (t && t.classList && t.classList.contains('mp-txt')) self.activeTxt = t;
    });

    this.el.addEventListener('mousedown', function (e) {
      self.onMouseDown(e);
    });

    this.el.addEventListener('paste', function (e) {
      self.onPaste(e);
    });
  }

  render() {
    clear(this.el);
    this.ctx = { root: this.root, txtIndex: new Map(), rowEls: new Map() };
    this.el.appendChild(renderRowEl(this.root, this.ctx));
    this.el.classList.toggle('is-empty', !rowHasContent(this.root));
  }

  /* ------------------------------ 数据同步 ------------------------------ */

  setLatex(tex) {
    const parsed = parseLatex(tex);
    this.root = parsed.root;
    normalizeRows(this.root);
    this.render();
    this.emit();
  }

  getLatex() {
    return rowToLatex(this.root).replace(/\s+$/g, '');
  }

  isEmpty() {
    return !rowHasContent(this.root);
  }

  emit() {
    this.onChange(this.getLatex());
  }

  onInput(e) {
    const t = e.target;
    if (!t || !t.classList || !t.classList.contains('mp-txt')) return;
    const id = Number(t.getAttribute('data-node'));
    const info = this.ctx.txtIndex.get(id);
    if (!info) return;

    let text = (t.textContent || '').replace(/[\r\n]+/g, ' ');

    // 结构字符兜底：中文输入法、手写、语音、拖入文本等路径可能绕过 keydown，
    // 把 _ / ^ 直接塞进文本节点。若不处理，序列化会得到 Z\_ 这类非法写法，
    // 而且后续输入会全部落进同一个文本节点。这里剥离并就地转换为上下标。
    const mark = Math.max(text.lastIndexOf('_'), text.lastIndexOf('^'));
    if (mark >= 0 && !info.isText) {
      const ch = text.charAt(mark);
      let cleaned = '';
      let off = 0;
      for (let i = 0; i < text.length; i++) {
        const c = text.charAt(i);
        if (c === '_' || c === '^') {
          if (i === mark) off = cleaned.length;
          continue;
        }
        cleaned += c;
      }
      const tail = cleaned.slice(off);
      info.node.text = cleaned.slice(0, off);
      t.textContent = info.node.text;
      t.classList.toggle('is-empty', !info.node.text);
      this.el.classList.toggle('is-empty', !rowHasContent(this.root));
      this.emit();
      this.createScript(ch === '_' ? 'sub' : 'sup', {
        row: info.row, node: info.node, el: t, off: off, feed: tail
      });
      return;
    }

    info.node.text = text;
    t.classList.toggle('is-empty', !text);
    this.el.classList.toggle('is-empty', !rowHasContent(this.root));
    this.emit();
  }

  onPaste(e) {
    e.preventDefault();
    const data = e.clipboardData || window.clipboardData;
    const raw = data ? data.getData('text') : '';
    if (!raw) return;

    if (this.isEmpty()) {
      const cleaned = cleanLatex(raw);
      if (cleaned) { this.setLatex(cleaned); this.focusEnd(); return; }
    }
    this.insertPlainText(raw);
  }

  /* ------------------------------ 插入操作 ------------------------------ */

  activeTxtEl() {
    if (this.activeTxt && this.el.contains(this.activeTxt)) return this.activeTxt;
    const first = this.el.querySelector('.mp-txt');
    this.activeTxt = first;
    return first;
  }

  locateCaret() {
    const el = this.activeTxtEl();
    if (!el) return null;
    const id = Number(el.getAttribute('data-node'));
    const info = this.ctx.txtIndex.get(id);
    if (!info) return null;
    let off = null;
    if (document.activeElement === el) off = caretOffsetIn(el);
    if (off === null || off === undefined) off = (info.node.text || '').length;
    return { row: info.row, node: info.node, el: el, off: Math.min(off, (info.node.text || '').length) };
  }

  insertPlainText(text) {
    const loc = this.locateCaret();
    if (!loc) return;
    this.insertInto(loc, newTxt(String(text)), String(text).length);
  }

  insertInto(loc, node, caretBack) {
    const row = loc.row;
    const info = loc.row ? null : null;
    if (!row) return;

    if (loc.node && loc.node.t === 'text') {
      const text = loc.node.text || '';
      loc.node.text = text.slice(0, loc.off) + (node.text || '') + text.slice(loc.off);
      this.render();
      this.focusNode(loc.node, loc.off + (node.text || '').length);
      this.emit();
      return;
    }

    const text = loc.node ? (loc.node.text || '') : '';
    const idx = row.items.indexOf(loc.node);
    const before = text.slice(0, loc.off);
    const after = text.slice(loc.off);
    const repl = [];
    if (before) repl.push(newTxt(before));
    repl.push(node);
    if (after) repl.push(newTxt(after));
    if (idx >= 0) row.items.splice(idx, 1, ...repl);
    else row.items.push(...repl);

    normalizeRows(this.root);
    this.render();
    this.emit();
  }

  insertGlyph(glyph) {
    const loc = this.locateCaret();
    if (!loc) return false;
    const text = loc.node ? (loc.node.text || '') : '';
    const off = loc.off;
    const next = text.slice(0, off) + glyph + text.slice(off);

    if (loc.node && loc.node.t === 'txt') {
      loc.node.text = next;
      this.render();
      this.focusNode(loc.node, off + glyph.length);
    } else {
      this.insertInto(loc, newTxt(glyph));
      this.focusEnd();
    }
    this.emit();
    return true;
  }

  insertTemplate(tex) {
    const parsed = parseLatex(String(tex).replace(/@/g, MARK));
    let node = parsed.root.items.length === 1
      ? parsed.root.items[0]
      : { t: 'group', id: _nodeId++, body: parsed.root };

    const markerRow = stripMark(node) || parsed.markerRow;

    const loc = this.locateCaret();
    if (!loc) return false;

    const text = loc.node ? (loc.node.text || '') : '';
    const idx = loc.row.items.indexOf(loc.node);
    const before = text.slice(0, loc.off);
    const after = text.slice(loc.off);

    // 面板的空基座模板（^{@} / _{@} / _{}^{}）不能另起一个节点，
    // 否则会渲染成一左一右两个方框。优先级：所在槽的父节点 → 基座 → 前一个兄弟节点
    if (node && node.t === 'script' && !rowHasContent(node.base)) {
      const parent = this.scriptParentOf(loc.row);
      if (parent && parent.node && this.adoptScriptSlots(parent.node, node, markerRow)) return true;

      const bp = this.baseParentOf(loc.row);
      if (bp && bp.node) {
        const atEnd = !loc.node
          || (loc.off === (loc.node.text || '').length
              && loc.row.items.indexOf(loc.node) === loc.row.items.length - 1);
        if (atEnd && this.adoptScriptSlots(bp.node, node, markerRow)) return true;
      }

      if (!before && idx > 0) {
        const prev = loc.row.items[idx - 1];
        if (prev && prev.t === 'script' && this.adoptScriptSlots(prev, node, markerRow)) return true;
      }
    }

    const repl = [];
    if (before) repl.push(newTxt(before));
    repl.push(node);
    if (after) repl.push(newTxt(after));

    if (idx >= 0) loc.row.items.splice(idx, 1, ...repl);
    else loc.row.items.push(...repl);

    normalizeRows(this.root);
    this.render();
    this.emit();

    const target = markerRow || firstEmptyRow(node);
    this.focusRow(target);
    return true;
  }

  /**
   * 把模板里的上下标槽位并入既有 script 节点：
   * 缺的那一侧补上，已存在的则把光标放进去，绝不嵌套出第二层容器。
   */
  adoptScriptSlots(target, node, markerRow) {
    const keys = [];
    if (node.sup) keys.push('sup');
    if (node.sub) keys.push('sub');
    if (!keys.length) return false;

    let focusRow = null;
    let fromTemplate = false;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (!target[k]) {
        target[k] = node[k];
        if (!focusRow) { focusRow = node[k]; fromTemplate = true; }
      }
    }
    if (!focusRow) focusRow = target[keys[0]];
    if (!focusRow) return false;

    normalizeRows(this.root);
    this.render();
    this.focusRow(fromTemplate && markerRow ? markerRow : focusRow);
    this.emit();
    return true;
  }

  /* ------------------------------ 键盘行为 ------------------------------ */

  onKeyDown(e) {
    if (e.key === 'Tab') {
      e.preventDefault();
      this.moveFocus(e.shiftKey ? -1 : 1);
      return;
    }

    if (e.key === 'Backspace' || e.key === 'Delete') {
      const el = this.activeTxtEl();
      if (el && !(el.textContent || '').length) {
        if (this.deleteParentOfActive()) e.preventDefault();
      }
      return;
    }

    if (e.key === '^' || e.key === '_') {
      e.preventDefault();
      this.createScript(e.key === '^' ? 'sup' : 'sub');
      return;
    }

    // 在上标/下标里输入「= / 右括号」时自动跳出；空格保持普通空格，
    // 中文输入法下空格常用于上屏，不应被当成结构操作。
    if (e.key === '=' || e.key === ')' || e.key === ']' || e.key === '}') {
      if (this.autoExitScript(e.key)) {
        e.preventDefault();
        return;
      }
    }

    if (e.key === 'Escape') {
      const loc = this.locateCaret();
      if (loc && this.scriptParentOf(loc.row)) {
        e.preventDefault();
        e.stopPropagation();
        const target = this.exitParentRow(loc.row, '');
        if (target) {
          this.render();
          this.focusNode(target.node, target.off);
          this.emit();
        }
      }
      return;
    }

    if (e.key === 'Enter') {
      const el = this.activeTxtEl();
      const isText = el && el.classList.contains('mp-text');
      if (!isText) e.preventDefault();
      return;
    }

    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const el = this.activeTxtEl();
      if (!el) return;
      const right = e.key === 'ArrowRight';
      const off = caretOffsetIn(el);
      const len = (el.textContent || '').length;
      if (right ? off !== len : off !== 0) return;

      const next = right ? this.nextTxtEl(el) : this.prevTxtEl(el);
      if (next) {
        e.preventDefault();
        setCaretIn(next, right ? 0 : (next.textContent || '').length);
        return;
      }

      // 已到行尾/行首：如果处在上标或下标里，就跳回外层
      const loc = this.locateCaret();
      if (!loc) return;
      const target = right
        ? this.exitParentRow(loc.row, '')
        : this.exitParentRowBefore(loc.row);
      if (target) {
        e.preventDefault();
        this.render();
        this.focusNode(target.node, target.off);
        this.emit();
      }
      return;
    }

    // 上下键在上标 / 下标之间切换，到顶/到底则跳出
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      const loc = this.locateCaret();
      if (!loc) return;
      const p = this.scriptParentOf(loc.row);
      if (!p) return;
      const up = e.key === 'ArrowUp';
      const sibling = up
        ? (loc.row === p.node.sub ? p.node.sup : null)
        : (loc.row === p.node.sup ? p.node.sub : null);
      if (sibling) {
        e.preventDefault();
        this.focusRow(sibling);
        return;
      }
      const out = this.exitParentRow(loc.row, '');
      if (out) {
        e.preventDefault();
        this.render();
        this.focusNode(out.node, out.off);
        this.emit();
      }
    }
  }

  /** 若该行是某个 script 节点的上标/下标行，返回其父信息 */
  scriptParentOf(row) {
    if (!row) return null;
    const p = findParentNode(this.root, row);
    if (!p || !p.node || p.node.t !== 'script') return null;
    if (p.node.sub !== row && p.node.sup !== row) return null;
    return p;
  }

  /** 该行是否是某个上下标的基座 */
  baseParentOf(row) {
    if (!row) return null;
    const p = findParentNode(this.root, row);
    if (!p || !p.node || p.node.t !== 'script') return null;
    return p.node.base === row ? p : null;
  }

  /** 跳到 script 之后的位置，返回可聚焦的文本节点 */
  exitParentRow(row, ch) {
    const p = this.scriptParentOf(row);
    if (!p) return null;
    const items = p.row.items;
    let next = items[p.index + 1];
    if (!next || next.t !== 'txt') {
      next = newTxt('');
      items.splice(p.index + 1, 0, next);
    }
    if (ch) next.text = ch + (next.text || '');
    return { row: p.row, node: next, off: ch ? 1 : 0 };
  }

  createScript(kind, override) {
    const loc = override || this.locateCaret();
    if (!loc || !loc.row) return;
    const feed = override && typeof override.feed === 'string' ? override.feed : '';

    // 已经处在上标/下标里：不再嵌套（LaTeX 也不允许），转为另一侧；
    // 这正是「输入 a_b_c 后整段被吞进下标」的根因。
    let inside = this.scriptParentOf(loc.row);

    // 光标停在基座末尾（如 Z_{in} 的 Z 后面）时，同样不应再套一层
    if (!inside) {
      const bp = this.baseParentOf(loc.row);
      if (bp) {
        const atEnd = !loc.node
          || (loc.off === (loc.node.text || '').length
              && loc.row.items.indexOf(loc.node) === loc.row.items.length - 1);
        if (atEnd) inside = bp;
      }
    }

    if (inside) {
      // 已经停在某一侧槽位里：按同一个键（如下标里再按 _）转到另一侧，
      // 按另一个键（下标里按 ^）则就在当前这层的目标槽，绝不嵌套。
      const inSub = inside.node.sub === loc.row;
      const inSup = inside.node.sup === loc.row;
      let target = kind;
      if ((inSub && kind === 'sub') || (inSup && kind === 'sup')) {
        target = kind === 'sub' ? 'sup' : 'sub';
      }
      if (inside.node[target]) { this.focusRow(inside.node[target]); return; }
      const made = newRow();
      inside.node[target] = made;
      normalizeRows(this.root);
      this.render();
      this.focusRow(made);
      this.emit();
      return;
    }

    const text = loc.node ? (loc.node.text || '') : '';
    const off = typeof loc.off === 'number' ? Math.min(loc.off, text.length) : text.length;
    const before = text.slice(0, off);
    const after = text.slice(off);

    // 基座只取光标左侧最后一个字符，符合 TeX 的绑定规则
    const chars = Array.from(before);
    let head = '';
    let baseText = '';
    if (chars.length) {
      head = chars.slice(0, -1).join('');
      baseText = chars.slice(-1).join('');
    }

    const items = loc.row.items;
    const nodeIdx = loc.node ? items.indexOf(loc.node) : -1;

    // 基座为空时向前借一个兄弟节点，例如点完分式直接按 _ 应挂到分式上
    let adopt = null;
    if (!baseText) {
      for (let k = (nodeIdx >= 0 ? nodeIdx : items.length) - 1; k >= 0; k--) {
        const prev = items[k];
        if (prev.t === 'txt' && !(prev.text || '').length) continue;
        adopt = prev;
        break;
      }
    }

    const scriptRow = newRow();
    if (feed) scriptRow.items.push(newTxt(feed));

    // 借到的基座本身就是上下标：把槽位并入它，
    // 否则会生成“上标在右、下标在左”的斜向布局
    if (adopt && adopt.t === 'script') {
      const slot = kind === 'sub' ? 'sub' : 'sup';
      if (adopt[slot]) { this.focusRow(adopt[slot]); return; }
      adopt[slot] = scriptRow;
      normalizeRows(this.root);
      this.render();
      if (feed) this.focusRowAtEnd(scriptRow);
      else this.focusRow(scriptRow);
      this.emit();
      return;
    }

    const script = makeScript(
      adopt || newTxt(baseText),
      kind === 'sup' ? scriptRow : null,
      kind === 'sub' ? scriptRow : null
    );

    if (adopt) {
      const adoptIdx = items.indexOf(adopt);
      // 清掉基座与光标之间的空文本节点
      let cut = adoptIdx + 1;
      while (cut < items.length && items[cut] !== loc.node) cut++;
      if (cut < items.length && !(items[cut].text || '').length) items.splice(cut, 1);
      items.splice(items.indexOf(adopt), 1, script);
    } else {
      const repl = [];
      if (head) repl.push(newTxt(head));
      repl.push(script);
      if (after) repl.push(newTxt(after));
      if (nodeIdx >= 0) items.splice(nodeIdx, 1, ...repl);
      else items.push(...repl);
    }

    normalizeRows(this.root);
    this.render();
    if (feed) this.focusRowAtEnd(scriptRow);
    else this.focusRow(scriptRow);
    this.emit();
  }

  /** 跳出到 script 之前的位置 */
  exitParentRowBefore(row) {
    const p = this.scriptParentOf(row);
    if (!p) return null;
    const items = p.row.items;
    let prev = items[p.index - 1];
    if (!prev || prev.t !== 'txt') {
      prev = newTxt('');
      items.splice(p.index, 0, prev);
    }
    return { row: p.row, node: prev, off: (prev.text || '').length };
  }

  /** 光标在上下标末尾时，把字符写到父行，跳出嵌套 */
  autoExitScript(ch) {
    const loc = this.locateCaret();
    if (!loc || !loc.row || !loc.el) return false;
    if (!this.scriptParentOf(loc.row)) return false;

    const len = loc.node ? (loc.node.text || '').length : 0;
    if (typeof loc.off === 'number' && loc.off !== len) return false;
    const idx = loc.row.items.indexOf(loc.node);
    if (idx !== loc.row.items.length - 1) return false;

    if (ch === ')' && this.rowBalance(loc.row, '(', ')') > 0) return false;
    if (ch === ']' && this.rowBalance(loc.row, '[', ']') > 0) return false;
    if (ch === '}' && this.rowBalance(loc.row, '{', '}') > 0) return false;

    const target = this.exitParentRow(loc.row, ch);
    if (!target) return false;

    normalizeRows(this.root);
    this.render();
    this.focusNode(target.node, target.off);
    this.emit();
    return true;
  }

  rowBalance(row, open, close) {
    let n = 0;
    (row.items || []).forEach(function (it) {
      if (it.t === 'delim' && it.open === open) { n++; return; }
      if (it.t !== 'txt') return;
      const str = it.text || '';
      for (let i = 0; i < str.length; i++) {
        if (str.charAt(i) === open) n++;
        else if (str.charAt(i) === close) n--;
      }
    });
    return n;
  }

  deleteParentOfActive() {
    const el = this.activeTxtEl();
    if (!el) return false;
    const info = this.ctx.txtIndex.get(Number(el.getAttribute('data-node')));
    if (!info || !info.row || info.row === this.root) return false;

    const parent = findParentNode(this.root, info.row);
    if (!parent) return false;

    const idx = parent.row.items.indexOf(parent.node);
    if (idx < 0) return false;
    parent.row.items.splice(idx, 1);
    normalizeRows(this.root);
    this.render();

    // 光标回到删除位置的相邻文本
    const focusRow = parent.row.items[Math.max(0, idx - 1)];
    let target = null;
    if (focusRow && focusRow.t === 'row') target = focusRow;
    if (!target) target = parent.row;
    this.focusRow(target);
    this.emit();
    return true;
  }

  /* ------------------------------ 焦点移动 ------------------------------ */

  txtEls() {
    return Array.prototype.slice.call(this.el.querySelectorAll('.mp-txt'));
  }

  nextTxtEl(el) {
    const list = this.txtEls();
    const i = list.indexOf(el);
    return i >= 0 && i + 1 < list.length ? list[i + 1] : null;
  }

  prevTxtEl(el) {
    const list = this.txtEls();
    const i = list.indexOf(el);
    return i > 0 ? list[i - 1] : null;
  }

  moveFocus(dir) {
    const el = this.activeTxtEl();
    if (!el) { this.focusEnd(); return; }
    const next = dir > 0 ? this.nextTxtEl(el) : this.prevTxtEl(el);
    if (next) setCaretIn(next, dir > 0 ? 0 : (next.textContent || '').length);
    else if (dir > 0) setCaretIn(el, (el.textContent || '').length);
  }

  focusRow(row) {
    if (!row || !this.ctx) return;
    let el = this.ctx.rowEls.get(row.id);
    if (!el && row.t === 'row') {
      // 该行可能刚被替换，退回根行
      el = this.ctx.rowEls.get(this.root.id);
    }
    if (!el) return;
    const txt = el.querySelector('.mp-txt');
    if (txt) setCaretIn(txt, (txt.textContent || '').length);
  }

  focusRowAtEnd(row) {
    if (!row || !this.ctx) return;
    const el = this.ctx.rowEls.get(row.id);
    if (!el) return;
    const list = el.querySelectorAll('.mp-txt');
    const txt = list.length ? list[list.length - 1] : null;
    if (txt) setCaretIn(txt, (txt.textContent || '').length);
  }

  focusNode(node, offset) {
    if (!node || !this.ctx) return;
    const info = this.ctx.txtIndex.get(node.id);
    if (!info) return;
    setCaretIn(info.el, offset === undefined ? (node.text || '').length : offset);
  }

  focusEnd() {
    const list = this.txtEls();
    const el = list[list.length - 1];
    if (el) setCaretIn(el, (el.textContent || '').length);
  }

  onMouseDown(e) {
    const target = e.target;
    if (!target) return;
    if (target === this.el) {
      e.preventDefault();
      this.focusEnd();
      return;
    }
    // 点在方框的内边距/边框上时，应进入该槽位而不是外层行首
    const slot = target.closest ? target.closest('.mp-sup, .mp-sub') : null;
    if (slot) {
      const inside = slot.querySelector('.mp-txt');
      if (inside) {
        e.preventDefault();
        setCaretIn(inside, (inside.textContent || '').length);
      }
      return;
    }
    if (target.classList && target.classList.contains('mp-txt')) return;
    const rowEl = target.closest ? target.closest('.mp-row') : null;
    if (!rowEl) return;
    const txt = rowEl.querySelector('.mp-txt');
    if (txt) {
      e.preventDefault();
      setCaretIn(txt, (txt.textContent || '').length);
    }
  }

  destroy() {
    clear(this.el);
  }
}


/* -------------------------------------------------------------------------- */
/* 公式编辑器模态                                                             */
/* -------------------------------------------------------------------------- */

class MathEditorModal extends Modal {
  constructor(app, plugin, ctx) {
    super(app);
    this.plugin = plugin;
    this.ctx = ctx || {};
    this.display = typeof this.ctx.display === 'boolean'
      ? this.ctx.display
      : plugin.settings.insertMode === 'block';
    this.mode = 'visual';
    this.paletteId = 'common';
    this.query = '';
    this.matrixStyle = 'paren';
    this._previewTimer = 0;
  }

  onOpen() {
    this.modalEl.classList.add('math-palette-modal');
    const content = this.contentEl;
    content.classList.add('mpe-body');
    clear(content);

    this.buildHeader(content);

    const main = h('div', 'mpe-main');
    content.appendChild(main);
    this.buildEditor(main);
    this.buildPalette(main);
    this.buildFooter(content);

    this.setPalette('common');
    this.applyModeUI();
    this.refreshStrip();

    const initial = this.ctx.latex || '';
    if (initial) this.setFormula(initial);

    const self = this;
    window.setTimeout(function () {
      try {
        if (self.mode === 'visual') self.canvas.focusEnd();
        else self.ta.focus();
      } catch (e) { /* ignore */ }
    }, 40);
  }

  onClose() {
    if (this._previewTimer) window.clearTimeout(this._previewTimer);
    this.contentEl.classList.remove('mpe-body');
    clear(this.contentEl);
  }

  /* ------------------------------ header ------------------------------ */

  buildHeader(parent) {
    const head = h('div', 'mpe-header');

    const titleWrap = h('div', 'mpe-title-wrap');
    const ic = h('span', 'mpe-title-icon');
    putIcon(ic, 'sigma');
    titleWrap.appendChild(ic);
    const texts = h('div', 'mpe-title-texts');
    texts.appendChild(h('div', 'mpe-title', '公式编辑器'));
    texts.appendChild(h('div', 'mpe-subtitle', '可视化结构编辑'));
    titleWrap.appendChild(texts);
    head.appendChild(titleWrap);

    const right = h('div', 'mpe-header-right');

    const modeSeg = h('div', 'mpe-seg');
    this.modeVisualBtn = h('button', 'mpe-seg-btn', '可视化');
    this.modeSourceBtn = h('button', 'mpe-seg-btn', '源码');
    this.modeVisualBtn.type = 'button';
    this.modeSourceBtn.type = 'button';
    this.modeVisualBtn.addEventListener('click', () => this.switchMode('visual'));
    this.modeSourceBtn.addEventListener('click', () => this.switchMode('source'));
    modeSeg.appendChild(this.modeVisualBtn);
    modeSeg.appendChild(this.modeSourceBtn);
    right.appendChild(modeSeg);

    const seg = h('div', 'mpe-seg');
    this.segInline = h('button', 'mpe-seg-btn', '行内');
    this.segBlock = h('button', 'mpe-seg-btn', '独立');
    this.segInline.type = 'button';
    this.segBlock.type = 'button';
    this.segInline.addEventListener('click', () => this.setDisplay(false));
    this.segBlock.addEventListener('click', () => this.setDisplay(true));
    seg.appendChild(this.segInline);
    seg.appendChild(this.segBlock);
    right.appendChild(seg);

    head.appendChild(right);
    parent.appendChild(head);
  }

  refreshSeg() {
    if (!this.segInline || !this.segBlock) return;
    this.segInline.classList.toggle('is-active', !this.display);
    this.segBlock.classList.toggle('is-active', this.display);
    if (this.modeVisualBtn && this.modeSourceBtn) {
      this.modeVisualBtn.classList.toggle('is-active', this.mode === 'visual');
      this.modeSourceBtn.classList.toggle('is-active', this.mode === 'source');
    }
  }

  setDisplay(v) {
    this.display = !!v;
    this.refreshSeg();
    this.schedulePreview();
  }

  /* ------------------------------ 编辑区 ------------------------------ */

  buildEditor(parent) {
    const wrap = h('div', 'mpe-editor');

    const bar = h('div', 'mpe-editor-bar');
    bar.appendChild(h('span', 'mpe-label', '编辑区'));
    this.editorHint = h('span', 'mpe-hint', '点击方框输入 · 方向键 / Esc 退出上下标 · Tab 切换空位');
    bar.appendChild(this.editorHint);
    wrap.appendChild(bar);

    const card = h('div', 'mpe-card');
    this.cardEl = card;

    this.canvas = new MathCanvas({
      onChange: () => {
        if (this.mode === 'visual') this.refreshStrip();
      }
    });
    card.appendChild(this.canvas.el);

    const self = this;
    this.ta = document.createElement('textarea');
    this.ta.className = 'mpe-source-input';
    this.ta.spellcheck = false;
    this.ta.setAttribute('wrap', 'soft');
    this.ta.addEventListener('input', function () {
      self.refreshStrip();
      self.schedulePreview();
    });
    this.ta.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && (e.key === 'Enter' || e.keyCode === 13)) {
        e.preventDefault();
        self.commit();
      }
    });
    this.ta.addEventListener('paste', function (ev) {
      if (!self.plugin.settings.autoCleanPaste) return;
      const data = ev.clipboardData || window.clipboardData;
      if (!data) return;
      const raw = data.getData('text');
      if (!raw) return;
      if (!/\$|\\[a-zA-Z]|\\begin/.test(raw)) return;
      const cleaned = cleanLatex(raw);
      if (!cleaned || cleaned === raw) return;
      ev.preventDefault();
      const start = self.ta.selectionStart;
      const end = self.ta.selectionEnd;
      self.ta.setRangeText(cleaned, start, end, 'end');
      self.refreshStrip();
      self.schedulePreview();
    });
    card.appendChild(this.ta);

    wrap.appendChild(card);

    // LaTeX 输出条
    const strip = h('div', 'mpe-strip');
    this.stripPreview = h('div', 'mpe-strip-preview');
    this.stripCode = h('code', 'mpe-strip-code');
    const copy = h('button', 'mpe-strip-copy', '复制');
    copy.type = 'button';
    copy.title = '复制 LaTeX';
    copy.addEventListener('click', function () {
      const tex = self.getLatex();
      if (!tex) return;
      try {
        navigator.clipboard.writeText(tex);
        new Notice('已复制 LaTeX');
      } catch (e) {
        new Notice('复制失败');
      }
    });
    strip.appendChild(this.stripPreview);
    strip.appendChild(this.stripCode);
    strip.appendChild(copy);
    wrap.appendChild(strip);

    // 实时预览：按最终 MathJax 效果渲染，避免只看结构看不出错
    const live = h('div', 'mpe-live');
    this.liveEl = live;
    const liveHead = h('div', 'mpe-live-head');
    liveHead.appendChild(h('span', 'mpe-live-title', '渲染预览'));
    this.liveBadge = h('span', 'mpe-live-badge', '实时');
    liveHead.appendChild(this.liveBadge);
    this.liveBody = h('div', 'mpe-live-body');
    this.liveBody.setAttribute('data-role', 'live-preview');
    live.appendChild(liveHead);
    live.appendChild(this.liveBody);
    wrap.appendChild(live);

    parent.appendChild(wrap);
  }

  switchMode(mode) {
    if (mode === this.mode) { this.applyModeUI(); return; }
    if (mode === 'source') {
      this.ta.value = this.canvas.getLatex();
    } else {
      const tex = this.ta.value.trim();
      this.canvas.setLatex(tex);
      this.canvas.focusEnd();
    }
    this.mode = mode;
    this.applyModeUI();
    this.refreshStrip();
  }

  applyModeUI() {
    if (!this.cardEl) return;
    const visual = this.mode === 'visual';
    this.cardEl.classList.toggle('is-source', !visual);
    if (this.editorHint) {
      this.editorHint.textContent = visual
        ? '点击方框输入 · 方向键 / Esc 退出上下标 · Tab 切换空位'
        : '直接书写 LaTeX · Ctrl/⌘ + Enter 插入';
    }
    if (this.tidyBtn) this.tidyBtn.classList.toggle('is-hidden', visual);
    this.refreshSeg();
  }

  setFormula(tex) {
    this.canvas.setLatex(tex);
    this.ta.value = this.canvas.getLatex();
    this.refreshStrip();
  }

  getLatex() {
    if (this.mode === 'source') return (this.ta.value || '').trim();
    return (this.canvas.getLatex() || '').trim();
  }

  refreshStrip() {
    const latex = this.getLatex();
    if (this.stripCode) {
      this.stripCode.textContent = latex || '（空）';
      this.stripCode.title = latex;
    }
    if (this.stripPreview) {
      this.stripPreview.classList.toggle('is-visible', this.mode === 'source');
      if (this.mode === 'source') this.renderStripPreview(latex);
    }
    this.schedulePreview();
  }

  /** 实时渲染最终公式；出错时给出可见反馈 */
  renderLivePreview(latex) {
    const box = this.liveBody;
    if (!box || !this.liveEl) return;
    clear(box);

    const tex = String(latex || '').trim();
    this.liveEl.classList.toggle('is-empty', !tex);
    this.liveEl.classList.remove('is-error');

    if (!tex) {
      box.appendChild(h('span', 'mpe-live-empty', '公式会按最终效果显示在这里'));
      if (this.liveBadge) this.liveBadge.textContent = '实时';
      return;
    }

    try {
      renderMath(box, tex, !!this.display);
      if (typeof finishRenderMath === 'function') {
        try { finishRenderMath(); } catch (e) { /* ignore */ }
      }
    } catch (e) {
      this.liveEl.classList.add('is-error');
      if (this.liveBadge) this.liveBadge.textContent = '渲染失败';
      box.appendChild(h('span', 'mpe-live-empty', '公式语法有误'));
      return;
    }

    const self = this;
    window.setTimeout(function () {
      if (!self.liveBody) return;
      const err = self.liveBody.querySelector('mjx-container[data-mjx-error], mjx-merror, [data-mjx-error]');
      self.liveEl.classList.toggle('is-error', !!err);
      if (self.liveBadge) self.liveBadge.textContent = err ? '语法错误' : '实时';
    }, 40);
  }

  renderStripPreview(latex) {
    const box = this.stripPreview;
    if (!box) return;
    clear(box);
    if (!latex) return;
    renderMath(box, latex, false);
  }

  schedulePreview() {
    if (this._previewTimer) window.clearTimeout(this._previewTimer);
    const self = this;
    this._previewTimer = window.setTimeout(function () {
      self._previewTimer = 0;
      const tex = self.getLatex();
      self.renderLivePreview(tex);
      if (self.mode === 'source') self.renderStripPreview(tex);
    }, 100);
  }

  /* ------------------------------ 符号面板 ---------------------------- */

  buildPalette(parent) {
    const col = h('div', 'mpe-palette');
    this.paletteEl = col;

    const searchRow = h('div', 'mpe-search-row');
    const search = document.createElement('input');
    search.type = 'text';
    search.className = 'mpe-search';
    search.placeholder = '搜索：积分 / matrix / alpha';
    search.addEventListener('input', () => {
      this.query = search.value.trim().toLowerCase();
      this.renderGrid();
    });
    this.searchEl = search;
    searchRow.appendChild(search);
    col.appendChild(searchRow);

    this.tabBar = h('div', 'mpe-tabs');
    col.appendChild(this.tabBar);

    this.gridEl = h('div', 'mpe-grid-scroll');
    col.appendChild(this.gridEl);

    parent.appendChild(col);
    this.buildTabs();
  }

  buildTabs() {
    clear(this.tabBar);
    const tabs = PALETTES.concat([{ id: 'fav', name: '收藏' }, { id: 'recent', name: '最近' }]);
    tabs.forEach((p) => {
      const b = h('button', 'mpe-tab', p.name);
      b.type = 'button';
      b.dataset.id = p.id;
      b.addEventListener('click', () => this.setPalette(p.id));
      this.tabBar.appendChild(b);
    });
  }

  setPalette(id) {
    this.paletteId = id;
    this.query = '';
    if (this.searchEl) this.searchEl.value = '';
    this.renderGrid();
  }

  itemsOf(id) {
    const p = PALETTE_MAP[id];
    return p ? p.items : [];
  }

  searchItems(q) {
    const out = [];
    for (let i = 0; i < PALETTES.length; i++) {
      const p = PALETTES[i];
      for (let j = 0; j < p.items.length; j++) {
        const it = p.items[j];
        const hay = ((it.tip || '') + ' ' + (it.t || '') + ' ' + (it.p || '') + ' ' + (it.g || '')).toLowerCase();
        if (hay.indexOf(q) >= 0) out.push(it);
        if (out.length >= 150) return out;
      }
    }
    return out;
  }

  renderGrid() {
    if (!this.gridEl) return;

    const tabs = this.tabBar ? Array.prototype.slice.call(this.tabBar.children) : [];
    tabs.forEach((b) => b.classList.toggle('is-active', b.dataset.id === this.paletteId));

    clear(this.gridEl);

    if (this.query) {
      const items = this.searchItems(this.query);
      if (!items.length) {
        this.gridEl.appendChild(h('div', 'mpe-empty', '没有匹配 “' + this.query + '” 的符号或模板'));
        return;
      }
      this.gridEl.appendChild(h('div', 'mpe-section-label', '搜索结果 · ' + items.length));
      const grid = h('div', 'mpe-grid');
      items.forEach((it) => grid.appendChild(this.symButton(it)));
      this.gridEl.appendChild(grid);
      return;
    }

    if (this.paletteId === 'matrix') { this.renderMatrixPanel(); return; }
    if (this.paletteId === 'fav') { this.renderFavPanel(); return; }
    if (this.paletteId === 'recent') { this.renderRecentPanel(); return; }

    const items = this.itemsOf(this.paletteId);
    const grid = h('div', 'mpe-grid');
    items.forEach((it) => grid.appendChild(this.symButton(it)));
    this.gridEl.appendChild(grid);
  }

  symButton(item) {
    const btn = h('button', 'mpe-sym');
    btn.type = 'button';
    btn.title = (item.tip ? item.tip + '\n' : '') + (item.t || '');

    if (item.g) {
      btn.appendChild(h('span', 'mpe-glyph', item.g));
    } else {
      const box = h('span', 'mpe-tex');
      renderMath(box, previewOf(item), false);
      btn.appendChild(box);
      fitPreview(box);
    }

    btn.addEventListener('mousedown', (e) => e.preventDefault());
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      this.insertFromPalette(item);
    });
    return btn;
  }

  insertFromPalette(item) {
    if (!item) return;
    if (this.mode === 'source') {
      const chunk = item.g || String(item.t || '').replace(/@/g, '');
      const start = this.ta.selectionStart;
      const end = this.ta.selectionEnd;
      this.ta.setRangeText(chunk, start, end, 'end');
      this.ta.focus();
      this.refreshStrip();
      this.schedulePreview();
      return;
    }
    if (item.g) this.canvas.insertGlyph(item.g);
    else this.canvas.insertTemplate(item.t);
  }

  renderMatrixPanel() {
    const wrap = h('div', 'mpe-matrix-panel');

    wrap.appendChild(h('div', 'mpe-section-label', '括号样式'));
    const styleRow = h('div', 'mpe-styles');
    const styles = [['paren', '( )'], ['brack', '[ ]'], ['vert', '| |'], ['plain', '无括号']];
    const self = this;
    styles.forEach(function (pair) {
      const b = h('button', 'mpe-style-btn' + (self.matrixStyle === pair[0] ? ' is-active' : ''), pair[1]);
      b.type = 'button';
      b.addEventListener('click', function () {
        self.matrixStyle = pair[0];
        self.renderGrid();
      });
      styleRow.appendChild(b);
    });
    wrap.appendChild(styleRow);

    wrap.appendChild(h('div', 'mpe-section-label', '选择尺寸（行 × 列），插入后点击单元格填写'));
    const grid = h('div', 'mpe-mgrid');
    for (let r = 1; r <= 5; r++) {
      for (let c = 1; c <= 5; c++) {
        (function (rr, cc) {
          const b = h('button', 'mpe-mcell', rr + '×' + cc);
          b.type = 'button';
          b.title = rr + ' 行 × ' + cc + ' 列';
          b.addEventListener('mousedown', (e) => e.preventDefault());
          b.addEventListener('click', function () {
            self.insertTemplate(matrixLatex(rr, cc, self.matrixStyle));
          });
          grid.appendChild(b);
        })(r, c);
      }
    }
    wrap.appendChild(grid);

    wrap.appendChild(h('div', 'mpe-section-label', '常用矩阵'));
    const quick = h('div', 'mpe-quick');
    const presets = [
      ['单位矩阵', '\\begin{pmatrix} 1 & 0 \\\\ 0 & 1 \\end{pmatrix}'],
      ['对角矩阵', '\\begin{pmatrix} {} & {} & {} \\\\ {} & {} & {} \\\\ {} & {} & {} \\end{pmatrix}'],
      ['零矩阵', '\\begin{pmatrix} 0 & 0 \\\\ 0 & 0 \\end{pmatrix}'],
      ['增广矩阵', '\\left(\\begin{array}{cc|c} {} & {} & {} \\\\ {} & {} & {} \\end{array}\\right)']
    ];
    presets.forEach(function (pair) {
      const b = h('button', 'mpe-quick-btn', pair[0]);
      b.type = 'button';
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', function () { self.insertTemplate(pair[1]); });
      quick.appendChild(b);
    });
    wrap.appendChild(quick);

    this.gridEl.appendChild(wrap);
  }

  insertTemplate(tex) {
    if (this.mode === 'source') {
      const chunk = String(tex || '').replace(/@/g, '');
      const start = this.ta.selectionStart;
      const end = this.ta.selectionEnd;
      this.ta.setRangeText(chunk, start, end, 'end');
      this.ta.focus();
      this.refreshStrip();
      this.schedulePreview();
      return;
    }
    this.canvas.insertTemplate(tex);
  }

  renderFavPanel() {
    const favs = (this.plugin.settings.favorites || []);
    if (!favs.length) {
      this.gridEl.appendChild(h('div', 'mpe-empty', '还没有收藏。编辑公式后点击左下角“☆ 收藏”即可保存。'));
      return;
    }
    const self = this;
    const grid = h('div', 'mpe-grid mpe-grid-wide');
    favs.forEach(function (tex) {
      const cell = h('div', 'mpe-fav-cell');
      const btn = h('button', 'mpe-sym mpe-sym-wide');
      btn.type = 'button';
      btn.title = tex;
      const box = h('span', 'mpe-tex');
      renderMath(box, tex, false);
      btn.appendChild(box);
      fitPreview(box);
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('click', () => self.insertTemplate(tex));

      const del = h('span', 'mpe-fav-del', '×');
      del.title = '移除收藏';
      del.addEventListener('click', function (e) {
        e.stopPropagation();
        e.preventDefault();
        self.plugin.removeFavorite(tex).then(function () { self.renderGrid(); });
      });

      cell.appendChild(btn);
      cell.appendChild(del);
      grid.appendChild(cell);
    });
    this.gridEl.appendChild(grid);
  }

  renderRecentPanel() {
    const list = (this.plugin.settings.history || []);
    if (!list.length) {
      this.gridEl.appendChild(h('div', 'mpe-empty', '暂无记录。插入过的公式会自动出现在这里。'));
      return;
    }
    const self = this;
    const wrap = h('div', 'mpe-recent');
    list.forEach(function (tex) {
      const btn = h('button', 'mpe-sym mpe-sym-wide');
      btn.type = 'button';
      btn.title = tex;
      const box = h('span', 'mpe-tex');
      renderMath(box, tex, false);
      btn.appendChild(box);
      fitPreview(box);
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('click', () => self.insertTemplate(tex));
      wrap.appendChild(btn);
    });
    this.gridEl.appendChild(wrap);
  }

  /* ------------------------------ footer ------------------------------ */

  buildFooter(parent) {
    const foot = h('div', 'mpe-footer');
    const left = h('div', 'mpe-foot-left');

    this.favBtn = h('button', 'mpe-btn', this.isFavorite() ? '★ 已收藏' : '☆ 收藏');
    this.favBtn.type = 'button';
    this.favBtn.addEventListener('click', () => this.toggleFavorite());

    this.tidyBtn = h('button', 'mpe-btn', '整理');
    this.tidyBtn.type = 'button';
    this.tidyBtn.title = '清洗 LaTeX：去掉包裹符号、编号环境、\\label 等冗余标记';
    this.tidyBtn.addEventListener('click', () => {
      this.ta.value = cleanLatex(this.ta.value);
      this.refreshStrip();
      this.schedulePreview();
      this.ta.focus();
    });

    const clr = h('button', 'mpe-btn', '清空');
    clr.type = 'button';
    clr.addEventListener('click', () => {
      this.canvas.setLatex('');
      this.ta.value = '';
      this.refreshStrip();
      if (this.mode === 'visual') this.canvas.focusEnd();
    });

    left.appendChild(this.favBtn);
    left.appendChild(this.tidyBtn);
    left.appendChild(clr);
    foot.appendChild(left);

    const right = h('div', 'mpe-foot-right');
    const cancel = h('button', 'mpe-btn', '取消');
    cancel.type = 'button';
    cancel.addEventListener('click', () => this.close());

    const ok = h('button', 'mpe-btn mod-cta', this.ctx.range ? '更新公式' : '插入公式');
    ok.type = 'button';
    ok.addEventListener('click', () => this.commit());

    right.appendChild(cancel);
    right.appendChild(ok);
    foot.appendChild(right);

    parent.appendChild(foot);
  }

  isFavorite() {
    const tex = (this.mode === 'visual' ? this.canvas.getLatex() : (this.ta ? this.ta.value : '')).trim();
    return !!(tex && (this.plugin.settings.favorites || []).indexOf(tex) >= 0);
  }

  async toggleFavorite() {
    const tex = this.getLatex();
    if (!tex) { new Notice('公式为空，无法收藏'); return; }
    const added = await this.plugin.toggleFavorite(tex);
    this.favBtn.textContent = added ? '★ 已收藏' : '☆ 收藏';
    new Notice(added ? '已加入收藏' : '已取消收藏');
    if (this.paletteId === 'fav') this.renderGrid();
  }

  /* ------------------------------ commit ------------------------------ */

  commit() {
    const latex = this.getLatex();
    if (!latex) { new Notice('公式为空'); return; }

    const ctx = this.ctx || {};
    const editor = ctx.editor;

    if (!editor) {
      const snip = this.display ? '$$\n' + latex + '\n$$' : '$' + latex + '$';
      try {
        navigator.clipboard.writeText(snip);
        new Notice('未检测到编辑器，公式已复制到剪贴板');
      } catch (e) {
        new Notice('未检测到编辑器');
      }
      this.close();
      return;
    }

    try {
      if (ctx.range) {
        let snip = this.display ? ('$$' + latex + '$$') : ('$' + latex + '$');
        if (this.display && !ctx.range.singleLine) {
          snip = '$$\n' + latex + '\n$$';
        }
        editor.replaceRange(snip, ctx.range.from, ctx.range.to);
        if (ctx.span) {
          try {
            editor.setCursor(editor.offsetToPos(ctx.span.start + snip.length));
          } catch (e) { /* ignore */ }
        }
      } else if (this.display) {
        const cur = editor.getCursor();
        const lineText = editor.getLine(cur.line) || '';
        const snippet = '$$\n' + latex + '\n$$';
        if (lineText.trim() === '') {
          editor.replaceRange(snippet, { line: cur.line, ch: 0 }, { line: cur.line, ch: lineText.length });
          editor.setCursor({ line: cur.line + 2, ch: 2 });
        } else {
          editor.replaceRange('\n' + snippet + '\n', cur);
          editor.setCursor({ line: cur.line + 3, ch: 2 });
        }
      } else {
        const cur = editor.getCursor();
        editor.replaceRange('$' + latex + '$', cur);
        editor.setCursor({ line: cur.line, ch: cur.ch + latex.length + 2 });
      }
    } catch (e) {
      new Notice('插入失败：' + (e && e.message ? e.message : e));
      return;
    }

    this.plugin.pushHistory(latex);
    this.close();

    window.setTimeout(function () {
      try { editor.focus(); } catch (e) { /* ignore */ }
    }, 20);
  }
}

/* -------------------------------------------------------------------------- */
/* 设置页                                                                     */
/* -------------------------------------------------------------------------- */

class MathPaletteSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const containerEl = this.containerEl;
    clear(containerEl);

    containerEl.appendChild(h('h2', '', 'Math Palette 公式编辑器'));

    new Setting(containerEl)
      .setName('默认插入方式')
      .setDesc('新建公式时默认使用行内 $…$ 或独立 $$…$$；编辑器顶部仍可随时切换。')
      .addDropdown((dd) => dd
        .addOption('inline', '行内公式 $…$')
        .addOption('block', '独立公式 $$…$$')
        .setValue(this.plugin.settings.insertMode)
        .onChange(async (v) => {
          this.plugin.settings.insertMode = v;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('浮动编辑按钮')
      .setDesc('光标位于某个公式内部时，在右侧显示 ∑ 按钮，点击即可重新编辑该公式。')
      .addToggle((t) => t
        .setValue(this.plugin.settings.floatingButton)
        .onChange(async (v) => {
          this.plugin.settings.floatingButton = v;
          await this.plugin.saveSettings();
          this.plugin.hideFloat();
        }));

    new Setting(containerEl)
      .setName('粘贴时自动清洗 LaTeX')
      .setDesc('从网页、论文或 Markdown 复制公式时，自动去掉 $…$、\\begin{equation}、\\label{}、\\displaystyle 等冗余标记。')
      .addToggle((t) => t
        .setValue(this.plugin.settings.autoCleanPaste)
        .onChange(async (v) => {
          this.plugin.settings.autoCleanPaste = v;
          await this.plugin.saveSettings();
        }));

    new Setting(containerEl)
      .setName('收藏公式')
      .setDesc('当前收藏 ' + (this.plugin.settings.favorites || []).length + ' 条。')
      .addButton((b) => b.setButtonText('清空收藏').onClick(async () => {
        this.plugin.settings.favorites = [];
        await this.plugin.saveSettings();
        new Notice('收藏已清空');
        this.display();
      }));

    new Setting(containerEl)
      .setName('最近使用')
      .setDesc('当前记录 ' + (this.plugin.settings.history || []).length + ' 条（最多 30 条）。')
      .addButton((b) => b.setButtonText('清空记录').onClick(async () => {
        this.plugin.settings.history = [];
        await this.plugin.saveSettings();
        new Notice('记录已清空');
        this.display();
      }));

    containerEl.appendChild(h('h3', '', '快捷键'));
    const ul = h('ul', 'mpe-settings-hint');
    ul.appendChild(h('li', '', 'Ctrl/⌘ + Shift + M：打开公式编辑器'));
    ul.appendChild(h('li', '', '编辑器内 Ctrl/⌘ + Enter：插入公式'));
    ul.appendChild(h('li', '', 'Tab / Shift + Tab：跳到下一个 / 上一个输入位'));
    ul.appendChild(h('li', '', '输入 ^ 或 _：为左侧内容生成上标 / 下标'));
    ul.appendChild(h('li', '', '空格位内按 Backspace：删除该结构'));
    containerEl.appendChild(ul);
  }
}

/* -------------------------------------------------------------------------- */
/* 插件主体                                                                   */
/* -------------------------------------------------------------------------- */

const DEFAULT_SETTINGS = {
  insertMode: 'block',
  floatingButton: true,
  autoCleanPaste: true,
  favorites: [],
  history: []
};

class MathPalettePlugin extends Plugin {
  async onload() {
    buildMaps();
    await this.loadSettings();

    this.floatEl = null;
    this._floatTimer = 0;

    this.addSettingTab(new MathPaletteSettingTab(this.app, this));

    this.addRibbonIcon('sigma', '公式编辑器', () => this.openEditor());

    this.addCommand({
      id: 'open-editor',
      name: '打开公式编辑器',
      hotkeys: [{ modifiers: ['Mod', 'Shift'], key: 'm' }],
      callback: () => this.openEditor()
    });

    this.addCommand({
      id: 'open-editor-inline',
      name: '打开公式编辑器（行内）',
      callback: () => this.openEditor(false)
    });

    this.addCommand({
      id: 'edit-math-at-cursor',
      name: '编辑光标处的公式',
      callback: () => this.editAtCursor()
    });

    this.addCommand({
      id: 'wrap-inline',
      name: '将所选内容包裹为行内公式',
      editorCallback: (editor) => this.wrapSelection(editor, false)
    });

    this.addCommand({
      id: 'wrap-block',
      name: '将所选内容包裹为独立公式',
      editorCallback: (editor) => this.wrapSelection(editor, true)
    });

    this.registerEvent(this.app.workspace.on('editor-change', () => this.scheduleFloat()));
    this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.hideFloat()));
    this.registerEvent(this.app.workspace.on('layout-change', () => this.hideFloat()));
    this.registerDomEvent(document, 'click', () => this.hideFloat(), true);
    this.registerDomEvent(window, 'scroll', () => this.hideFloat(), true);
  }

  onunload() {
    this.hideFloat();
    if (this.floatEl && this.floatEl.parentNode) this.floatEl.parentNode.removeChild(this.floatEl);
    this.floatEl = null;
  }

  async loadSettings() {
    const data = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
    if (!Array.isArray(this.settings.favorites)) this.settings.favorites = [];
    if (!Array.isArray(this.settings.history)) this.settings.history = [];
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  async pushHistory(latex) {
    const tex = String(latex || '').trim();
    if (!tex) return;
    const list = (this.settings.history || []).filter((x) => x !== tex);
    list.unshift(tex);
    this.settings.history = list.slice(0, 30);
    await this.saveSettings();
  }

  async toggleFavorite(latex) {
    const tex = String(latex || '').trim();
    const list = this.settings.favorites || [];
    const idx = list.indexOf(tex);
    if (idx >= 0) {
      list.splice(idx, 1);
      this.settings.favorites = list;
      await this.saveSettings();
      return false;
    }
    list.unshift(tex);
    this.settings.favorites = list.slice(0, 100);
    await this.saveSettings();
    return true;
  }

  async removeFavorite(latex) {
    this.settings.favorites = (this.settings.favorites || []).filter((x) => x !== latex);
    await this.saveSettings();
  }

  activeEditor() {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    return view ? view.editor : null;
  }

  spanAtCursor(editor) {
    if (!editor) return null;
    let text;
    try { text = editor.getValue(); } catch (e) { return null; }
    if (!text || text.length > 400000) return null;

    let offset;
    try { offset = editor.posToOffset(editor.getCursor()); } catch (e) { return null; }

    const span = findMathSpan(text, offset);
    if (!span) return null;

    const inner = text.slice(span.innerFrom, span.innerTo);
    return {
      start: span.start,
      end: span.end,
      display: span.display,
      inner: inner,
      singleLine: text.slice(span.start, span.end).indexOf('\n') < 0,
      from: editor.offsetToPos(span.start),
      to: editor.offsetToPos(span.end)
    };
  }

  openEditor(forceDisplay) {
    const editor = this.activeEditor();
    const ctx = { editor: editor || null };
    let used = false;

    if (editor) {
      const span = this.spanAtCursor(editor);
      if (span && span.inner.trim()) {
        ctx.latex = span.inner.trim();
        ctx.display = span.display;
        ctx.range = { from: span.from, to: span.to, singleLine: span.singleLine };
        ctx.span = span;
        used = true;
      }

      if (!used && typeof editor.somethingSelected === 'function' && editor.somethingSelected()) {
        let raw = '';
        try { raw = editor.getSelection(); } catch (e) { raw = ''; }
        if (raw && raw.trim()) {
          const trimmed = raw.trim();
          ctx.latex = cleanLatex(trimmed);
          ctx.display = /^\$\$/.test(trimmed) || /^\\\[/.test(trimmed);
          ctx.range = {
            from: editor.getCursor('from'),
            to: editor.getCursor('to'),
            singleLine: trimmed.indexOf('\n') < 0
          };
          used = true;
        }
      }
    }

    if (typeof forceDisplay === 'boolean' && !ctx.range) ctx.display = forceDisplay;

    new MathEditorModal(this.app, this, ctx).open();
  }

  editAtCursor() {
    const editor = this.activeEditor();
    if (!editor) { new Notice('请先打开一个笔记'); return; }
    const span = this.spanAtCursor(editor);
    if (!span || !span.inner.trim()) {
      new Notice('光标不在公式区域内，可直接使用“打开公式编辑器”新建');
      return;
    }
    new MathEditorModal(this.app, this, {
      editor: editor,
      latex: span.inner.trim(),
      display: span.display,
      range: { from: span.from, to: span.to, singleLine: span.singleLine },
      span: span
    }).open();
  }

  wrapSelection(editor, display) {
    if (!editor) return;
    const from = editor.getCursor('from');
    const to = editor.getCursor('to');
    if (from.line === to.line && from.ch === to.ch) {
      new Notice('请先选中需要包裹的内容');
      return;
    }
    const text = editor.getRange(from, to).trim();
    if (!text) return;
    const snip = display ? ('$$\n' + text + '\n$$') : ('$' + text + '$');
    editor.replaceRange(snip, from, to);
  }

  ensureFloat() {
    if (this.floatEl) return this.floatEl;
    const el = h('button', 'mpe-float-btn', '∑');
    el.type = 'button';
    el.title = '编辑此公式（Math Palette）';
    el.addEventListener('mousedown', (e) => e.preventDefault());
    el.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.hideFloat();
      this.editAtCursor();
    });
    document.body.appendChild(el);
    this.floatEl = el;
    return el;
  }

  hideFloat() {
    if (this.floatEl) this.floatEl.classList.remove('is-visible');
  }

  scheduleFloat() {
    if (this._floatTimer) window.clearTimeout(this._floatTimer);
    const self = this;
    this._floatTimer = window.setTimeout(function () {
      self._floatTimer = 0;
      self.maybeShowFloat();
    }, 220);
  }

  maybeShowFloat() {
    if (!this.settings.floatingButton) { this.hideFloat(); return; }
    if (document.querySelector('.math-palette-modal')) { this.hideFloat(); return; }

    const editor = this.activeEditor();
    if (!editor) { this.hideFloat(); return; }
    if (typeof editor.somethingSelected === 'function' && editor.somethingSelected()) {
      this.hideFloat();
      return;
    }

    let span = null;
    try { span = this.spanAtCursor(editor); } catch (e) { span = null; }
    if (!span || !span.inner.trim()) { this.hideFloat(); return; }

    let rect = null;
    try { rect = caretRect(editor); } catch (e) { rect = null; }
    if (!rect) { this.hideFloat(); return; }

    const el = this.ensureFloat();
    el.style.left = Math.max(4, Math.min(rect.right + 8, window.innerWidth - 40)) + 'px';
    el.style.top = Math.max(4, rect.top - 6) + 'px';
    el.classList.add('is-visible');
  }
}

/** 取光标在视口中的位置，用于浮动按钮定位 */
function caretRect(editor) {
  try {
    const cm = editor.cm;
    if (cm && typeof cm.coordsAtPos === 'function') {
      const r = cm.coordsAtPos(editor.posToOffset(editor.getCursor()));
      if (r) return r;
    }
  } catch (e) { /* ignore */ }

  try {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0).cloneRange();
      range.collapse(false);
      const rects = range.getClientRects();
      if (rects && rects.length) return rects[rects.length - 1];
      const r = range.getBoundingClientRect();
      if (r && (r.width || r.height || r.top)) return r;
    }
  } catch (e) { /* ignore */ }

  return null;
}

module.exports = MathPalettePlugin;
module.exports.default = MathPalettePlugin;
