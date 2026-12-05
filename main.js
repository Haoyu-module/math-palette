'use strict';

/* ==========================================================================
 * Math Palette —— Obsidian 插件
 * A visual LaTeX equation editor for Obsidian, inspired by the workflow of
 * classic desktop equation editors.
 *
 * 设计要点：
 *  1. 全部输出为标准 LaTeX，可直接被 Obsidian 内置 MathJax 渲染；
 *  2. 左侧符号/模板面板 + 右侧实时预览，点选即所得；
 *  3. 模板带空位（{}），Tab / Shift+Tab 在空位间跳转，类似桌面公式编辑器的占位框；
 *  4. 支持粘贴网页 LaTeX 自动清洗（$…$、\begin{equation}、\label 等）；
 *  5. 光标位于公式内时显示浮动 ∑ 按钮，一键回改。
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
/* Math rendering                                                             */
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

/** 取光标在视口中的位置，用于浮动按钮定位 */
function caretRect(editor, offset) {
  try {
    const cm = editor.cm;
    if (cm && typeof cm.coordsAtPos === 'function') {
      const r = cm.coordsAtPos(offset);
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

/**
 * 把 LaTeX 渲染进指定容器。优先使用 Obsidian 官方 renderMath，
 * 回退到 window.MathJax（tex2svg / tex2chtml）。
 * @returns {{ok: boolean, error: string}}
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
  if (!el.firstChild && res.ok) el.appendChild(h('span', 'mt-render-empty', ' '));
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

/** 找到模板里第一个空位 `{}` 的插入点（大括号之后） */
function findSlotIndex(tpl) {
  const i = tpl.indexOf('{}');
  return i < 0 ? -1 : i + 1;
}

/** 网页/论文复制来的 LaTeX 清洗 */
function cleanLatex(raw) {
  let s = String(raw === undefined || raw === null ? '' : raw);
  s = s.replace(/^\uFEFF/, '').trim();
  if (!s) return s;

  // 去掉 markdown 代码围栏
  s = s.replace(/^```[a-zA-Z]*\s*\n?/, '').replace(/\n?```\s*$/, '').trim();

  // 去掉外层 $ / $$ / \[ \] / \( \)
  s = s.replace(/^\$\$([\s\S]*)\$\$$/, '$1').trim();
  s = s.replace(/^\$([\s\S]*)\$$/, '$1').trim();
  s = s.replace(/^\\\[([\s\S]*)\\\]$/, '$1').trim();
  s = s.replace(/^\\\(([\s\S]*)\\\)$/, '$1').trim();

  // 编号/公式环境：外层 environment 拆掉，align 系列转 aligned（Obsidian 可用）
  s = s.replace(/\\begin\{(equation|displaymath|math)\*?\}/g, '');
  s = s.replace(/\\end\{(equation|displaymath|math)\*?\}/g, '');
  s = s.replace(/\\begin\{(align|alignat|gather|multline|flalign|eqnarray)\*?\}(\{[^{}]*\})?/g, '\\begin{aligned}');
  s = s.replace(/\\end\{(align|alignat|gather|multline|flalign|eqnarray)\*?\}/g, '\\end{aligned}');

  // 网页常见冗余标记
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
    const s = spans[k];
    if (offset >= s.start && offset <= s.end) {
      if (!best || (s.end - s.start) < (best.end - best.start)) best = s;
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
    this.paletteId = 'common';
    this.query = '';
    this.matrixStyle = 'paren';
    this._previewTimer = 0;
  }

  onOpen() {
    this.modalEl.classList.add('math-palette-modal');
    const content = this.contentEl;
    content.classList.add('mt-body');
    clear(content);

    this.buildHeader(content);

    const main = h('div', 'mt-main');
    content.appendChild(main);
    this.buildPalette(main);
    this.buildEditor(main);
    this.buildFooter(content);

    this.ta.value = this.ctx.latex || '';
    this.setPalette('common');
    this.refreshSeg();
    this.renderPreviewNow();

    const self = this;
    window.setTimeout(function () {
      try {
        self.ta.focus();
        const n = self.ta.value.length;
        self.ta.setSelectionRange(n, n);
      } catch (e) { /* ignore */ }
    }, 40);
  }

  onClose() {
    if (this._previewTimer) window.clearTimeout(this._previewTimer);
    this.contentEl.classList.remove('mt-body');
    clear(this.contentEl);
  }

  /* ------------------------------ header ------------------------------ */

  buildHeader(parent) {
    const head = h('div', 'mt-header');
    const titleWrap = h('div', 'mt-title-wrap');
    const ic = h('span', 'mt-title-icon');
    putIcon(ic, 'sigma');
    titleWrap.appendChild(ic);
    titleWrap.appendChild(h('span', 'mt-title', '公式编辑器'));
    head.appendChild(titleWrap);

    const seg = h('div', 'mt-seg');
    this.segInline = h('button', 'mt-seg-btn', '行内 $x$');
    this.segBlock = h('button', 'mt-seg-btn', '独立 $$x$$');
    this.segInline.type = 'button';
    this.segBlock.type = 'button';
    this.segInline.addEventListener('click', () => this.setDisplay(false));
    this.segBlock.addEventListener('click', () => this.setDisplay(true));
    seg.appendChild(this.segInline);
    seg.appendChild(this.segBlock);
    head.appendChild(seg);

    parent.appendChild(head);
  }

  refreshSeg() {
    if (!this.segInline || !this.segBlock) return;
    this.segInline.classList.toggle('is-active', !this.display);
    this.segBlock.classList.toggle('is-active', this.display);
  }

  setDisplay(v) {
    this.display = !!v;
    this.refreshSeg();
  }

  /* ------------------------------ palette ----------------------------- */

  buildPalette(parent) {
    const col = h('div', 'mt-palette');
    this.paletteEl = col;

    const search = document.createElement('input');
    search.type = 'text';
    search.className = 'mt-search';
    search.placeholder = '搜索：积分 / matrix / alpha';
    search.addEventListener('input', () => {
      this.query = search.value.trim().toLowerCase();
      this.renderGrid();
    });
    this.searchEl = search;
    col.appendChild(search);

    this.tabBar = h('div', 'mt-tabs');
    col.appendChild(this.tabBar);

    this.gridEl = h('div', 'mt-grid-scroll');
    col.appendChild(this.gridEl);

    parent.appendChild(col);
    this.buildTabs();
  }

  buildTabs() {
    clear(this.tabBar);
    const tabs = PALETTES.concat([{ id: 'fav', name: '收藏' }, { id: 'recent', name: '最近' }]);
    tabs.forEach((p) => {
      const b = h('button', 'mt-tab', p.name);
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
        this.gridEl.appendChild(h('div', 'mt-empty', '没有匹配 “' + this.query + '” 的符号或模板'));
        return;
      }
      this.gridEl.appendChild(h('div', 'mt-section-label', '搜索结果 · ' + items.length));
      const grid = h('div', 'mt-grid');
      items.forEach((it) => grid.appendChild(this.symButton(it)));
      this.gridEl.appendChild(grid);
      return;
    }

    if (this.paletteId === 'matrix') { this.renderMatrixPanel(); return; }
    if (this.paletteId === 'fav') { this.renderFavPanel(); return; }
    if (this.paletteId === 'recent') { this.renderRecentPanel(); return; }

    const items = this.itemsOf(this.paletteId);
    const grid = h('div', 'mt-grid');
    items.forEach((it) => grid.appendChild(this.symButton(it)));
    this.gridEl.appendChild(grid);
  }

  symButton(item) {
    const btn = h('button', 'mt-sym');
    btn.type = 'button';
    btn.title = (item.tip ? item.tip + '\n' : '') + (item.t || '');

    if (item.g) {
      btn.appendChild(h('span', 'mt-glyph', item.g));
    } else {
      const box = h('span', 'mt-tex');
      renderMath(box, previewOf(item), false);
      btn.appendChild(box);
      fitPreview(box);
    }

    btn.addEventListener('mousedown', (e) => e.preventDefault());
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      this.insertTemplate(item.t);
    });
    return btn;
  }

  renderMatrixPanel() {
    const wrap = h('div', 'mt-matrix-panel');

    wrap.appendChild(h('div', 'mt-section-label', '括号样式'));
    const styleRow = h('div', 'mt-styles');
    const styles = [['paren', '( )'], ['brack', '[ ]'], ['vert', '| |'], ['plain', '无括号']];
    const self = this;
    styles.forEach(function (pair) {
      const b = h('button', 'mt-style-btn' + (self.matrixStyle === pair[0] ? ' is-active' : ''), pair[1]);
      b.type = 'button';
      b.addEventListener('click', function () {
        self.matrixStyle = pair[0];
        self.renderGrid();
      });
      styleRow.appendChild(b);
    });
    wrap.appendChild(styleRow);

    wrap.appendChild(h('div', 'mt-section-label', '选择尺寸（行 × 列），插入后按 Tab 依次填格'));
    const grid = h('div', 'mt-mgrid');
    for (let r = 1; r <= 5; r++) {
      for (let c = 1; c <= 5; c++) {
        (function (rr, cc) {
          const b = h('button', 'mt-mcell', rr + '×' + cc);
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

    wrap.appendChild(h('div', 'mt-section-label', '常用矩阵'));
    const quick = h('div', 'mt-quick');
    const presets = [
      ['单位矩阵', '\\begin{pmatrix} 1 & 0 \\\\ 0 & 1 \\end{pmatrix}'],
      ['对角矩阵', '\\begin{pmatrix} {} & {} & {} \\\\ {} & {} & {} \\\\ {} & {} & {} \\end{pmatrix}'],
      ['零矩阵', '\\begin{pmatrix} 0 & 0 \\\\ 0 & 0 \\end{pmatrix}'],
      ['增广矩阵', '\\left(\\begin{array}{cc|c} {} & {} & {} \\\\ {} & {} & {} \\end{array}\\right)']
    ];
    presets.forEach(function (pair) {
      const b = h('button', 'mt-quick-btn', pair[0]);
      b.type = 'button';
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', function () { self.insertTemplate(pair[1]); });
      quick.appendChild(b);
    });
    wrap.appendChild(quick);

    this.gridEl.appendChild(wrap);
  }

  renderFavPanel() {
    const favs = (this.plugin.settings.favorites || []);
    if (!favs.length) {
      this.gridEl.appendChild(h('div', 'mt-empty', '还没有收藏。编辑公式后点击左下角“☆ 收藏”即可保存。'));
      return;
    }
    const self = this;
    const grid = h('div', 'mt-grid mt-grid-wide');
    favs.forEach(function (tex) {
      const cell = h('div', 'mt-fav-cell');
      const btn = h('button', 'mt-sym mt-sym-wide');
      btn.type = 'button';
      btn.title = tex;
      const box = h('span', 'mt-tex');
      renderMath(box, tex, false);
      btn.appendChild(box);
      fitPreview(box);
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('click', () => self.insertTemplate(tex));

      const del = h('span', 'mt-fav-del', '×');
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
      this.gridEl.appendChild(h('div', 'mt-empty', '暂无记录。插入过的公式会自动出现在这里。'));
      return;
    }
    const self = this;
    const wrap = h('div', 'mt-recent');
    list.forEach(function (tex) {
      const btn = h('button', 'mt-sym mt-sym-wide');
      btn.type = 'button';
      btn.title = tex;
      const box = h('span', 'mt-tex');
      renderMath(box, tex, false);
      btn.appendChild(box);
      fitPreview(box);
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('click', () => self.insertTemplate(tex));
      wrap.appendChild(btn);
    });
    this.gridEl.appendChild(wrap);
  }

  /* ------------------------------ editor ------------------------------ */

  buildEditor(parent) {
    const col = h('div', 'mt-editor');
    const self = this;

    const pvWrap = h('div', 'mt-preview-wrap');
    const pvHead = h('div', 'mt-preview-head');
    pvHead.appendChild(h('span', 'mt-label', '实时预览'));
    this.errEl = h('span', 'mt-error', '');
    pvHead.appendChild(this.errEl);
    pvWrap.appendChild(pvHead);

    this.previewEl = h('div', 'mt-preview');
    pvWrap.appendChild(this.previewEl);
    col.appendChild(pvWrap);

    const srcWrap = h('div', 'mt-source');
    const srcHead = h('div', 'mt-preview-head');
    srcHead.appendChild(h('span', 'mt-label', 'LaTeX 源码'));
    this.countEl = h('span', 'mt-count', '0');
    srcHead.appendChild(this.countEl);
    srcWrap.appendChild(srcHead);

    this.ta = document.createElement('textarea');
    this.ta.className = 'mt-input';
    this.ta.spellcheck = false;
    this.ta.setAttribute('wrap', 'soft');
    this.ta.setAttribute('autocomplete', 'off');
    this.ta.setAttribute('autocapitalize', 'off');
    srcWrap.appendChild(this.ta);
    col.appendChild(srcWrap);

    const hint = h('div', 'mt-hint', 'Tab 下一个空位 · Shift+Tab 上一个 · Ctrl/⌘+Enter 插入 · Esc 取消');
    col.appendChild(hint);

    parent.appendChild(col);

    this.ta.addEventListener('input', () => this.updatePreview());
    this.ta.addEventListener('keyup', () => this.updatePreview());

    this.ta.addEventListener('keydown', function (e) {
      if (e.key === 'Tab') {
        e.preventDefault();
        self.jumpSlot(e.shiftKey ? -1 : 1);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'Enter' || e.keyCode === 13)) {
        e.preventDefault();
        self.commit();
        return;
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
      self.replaceRange(cleaned, self.ta.selectionStart, self.ta.selectionEnd);
      self.updatePreview();
    });
  }

  updatePreview() {
    if (this._previewTimer) {
      window.clearTimeout(this._previewTimer);
      this._previewTimer = 0;
    }
    const self = this;
    this._previewTimer = window.setTimeout(function () {
      self._previewTimer = 0;
      self.renderPreviewNow();
    }, 90);
  }

  renderPreviewNow() {
    if (!this.previewEl || !this.ta) return;
    const val = this.ta.value;
    if (this.countEl) this.countEl.textContent = String(val.length);
    clear(this.previewEl);

    const trimmed = val.trim();
    if (!trimmed) {
      this.previewEl.appendChild(h('div', 'mt-placeholder', '在下方输入 LaTeX，或从左侧面板点选模板'));
      if (this.errEl) {
        this.errEl.textContent = '';
        this.errEl.classList.remove('is-error');
      }
      return;
    }

    const res = renderMath(this.previewEl, trimmed, true);
    if (this.errEl) {
      this.errEl.textContent = res.ok ? '' : '⚠ ' + res.error;
      this.errEl.classList.toggle('is-error', !res.ok);
    }
  }

  replaceRange(text, start, end) {
    const ta = this.ta;
    ta.focus();
    try { ta.setSelectionRange(start, end); } catch (e) { /* ignore */ }
    let ok = false;
    try {
      ok = document.execCommand('insertText', false, text);
    } catch (e) {
      ok = false;
    }
    if (!ok) {
      ta.setRangeText(text, start, end, 'end');
    }
  }

  insertTemplate(tpl) {
    if (!tpl) return;
    const ta = this.ta;
    const start = ta.selectionStart;
    const end = ta.selectionEnd;
    const sel = ta.value.slice(start, end);

    let out;
    let caret;
    let selLen = 0;

    const at = tpl.indexOf('@');
    if (at >= 0) {
      out = tpl.slice(0, at) + sel + tpl.slice(at + 1);
      caret = start + at;
      selLen = sel.length;
    } else {
      const slot = findSlotIndex(tpl);
      if (slot >= 0) {
        out = tpl.slice(0, slot) + sel + tpl.slice(slot);
        caret = start + slot;
        selLen = sel.length;
      } else {
        out = tpl;
        caret = start + tpl.length;
      }
    }

    this.replaceRange(out, start, end);
    try { ta.setSelectionRange(caret, caret + selLen); } catch (e) { /* ignore */ }
    ta.focus();
    this.renderPreviewNow();
  }

  jumpSlot(dir) {
    const ta = this.ta;
    const v = ta.value;
    const pos = dir > 0 ? ta.selectionEnd : ta.selectionStart;
    const re = /\{\s*\}/g;

    if (dir > 0) {
      re.lastIndex = pos;
      const m = re.exec(v);
      if (m) {
        const p = m.index + 1;
        ta.setSelectionRange(p, p);
      }
      return;
    }

    let last = null;
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(v))) {
      if (m.index + 1 >= pos) break;
      last = m;
    }
    if (last) {
      const p = last.index + 1;
      ta.setSelectionRange(p, p);
    }
  }

  /* ------------------------------ footer ------------------------------ */

  buildFooter(parent) {
    const foot = h('div', 'mt-footer');
    const left = h('div', 'mt-foot-left');

    this.favBtn = h('button', 'mt-btn', this.isFavorite() ? '★ 已收藏' : '☆ 收藏');
    this.favBtn.type = 'button';
    this.favBtn.addEventListener('click', () => this.toggleFavorite());

    const tidy = h('button', 'mt-btn', '整理');
    tidy.type = 'button';
    tidy.title = '清洗 LaTeX：去掉 $ 包裹、\\begin{equation}、\\label 等冗余标记';
    tidy.addEventListener('click', () => {
      this.ta.value = cleanLatex(this.ta.value);
      this.renderPreviewNow();
      this.ta.focus();
    });

    const clr = h('button', 'mt-btn', '清空');
    clr.type = 'button';
    clr.addEventListener('click', () => {
      this.ta.value = '';
      this.renderPreviewNow();
      this.ta.focus();
    });

    left.appendChild(this.favBtn);
    left.appendChild(tidy);
    left.appendChild(clr);
    foot.appendChild(left);

    const right = h('div', 'mt-foot-right');
    const cancel = h('button', 'mt-btn', '取消');
    cancel.type = 'button';
    cancel.addEventListener('click', () => this.close());

    const ok = h('button', 'mt-btn mod-cta', this.ctx.range ? '更新公式' : '插入公式');
    ok.type = 'button';
    ok.addEventListener('click', () => this.commit());

    right.appendChild(cancel);
    right.appendChild(ok);
    foot.appendChild(right);

    parent.appendChild(foot);
  }

  isFavorite() {
    const tex = (this.ta ? this.ta.value : (this.ctx.latex || '')).trim();
    return !!(tex && (this.plugin.settings.favorites || []).indexOf(tex) >= 0);
  }

  async toggleFavorite() {
    const tex = this.ta.value.trim();
    if (!tex) { new Notice('公式为空，无法收藏'); return; }
    const added = await this.plugin.toggleFavorite(tex);
    this.favBtn.textContent = added ? '★ 已收藏' : '☆ 收藏';
    new Notice(added ? '已加入收藏' : '已取消收藏');
    if (this.paletteId === 'fav') this.renderGrid();
  }

  /* ------------------------------ commit ------------------------------ */

  commit() {
    const latex = this.ta.value.trim();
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
      .setDesc('从网页、论文或 Markdown 复制公式时，自动去掉 $…$、\\begin{equation}、\\label{}、\\displaystyle 等冗余标记，并转换为 Obsidian 可渲染的形式。')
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
    const ul = h('ul', 'mt-settings-hint');
    ul.appendChild(h('li', '', 'Ctrl/⌘ + Shift + M：打开公式编辑器'));
    ul.appendChild(h('li', '', '编辑器内 Ctrl/⌘ + Enter：插入公式'));
    ul.appendChild(h('li', '', '编辑器内 Tab / Shift + Tab：跳到下一个 / 上一个空位'));
    ul.appendChild(h('li', '', '命令面板还提供“编辑光标处的公式”“将所选内容包裹为行内/独立公式”'));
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
    await this.loadSettings();

    this.floatEl = null;
    this._floatTimer = 0;
    this._lastSpanKey = '';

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

  /* ------------------------------ settings ---------------------------- */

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

  /* ------------------------------ helpers ----------------------------- */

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

  /* ------------------------------ commands ---------------------------- */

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

      // 有选中内容时，直接以选中内容作为公式初值（可把普通文本转成公式）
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

  /* ------------------------------ floating ---------------------------- */

  ensureFloat() {
    if (this.floatEl) return this.floatEl;
    const el = h('button', 'mt-float-btn', '∑');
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
    if (!this.pluginVisible()) return;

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
    try { rect = caretRect(editor, editor.posToOffset(editor.getCursor())); } catch (e) { rect = null; }

    if (!rect) { this.hideFloat(); return; }

    const el = this.ensureFloat();
    el.style.left = Math.max(4, Math.min(rect.right + 8, window.innerWidth - 40)) + 'px';
    el.style.top = Math.max(4, rect.top - 6) + 'px';
    el.classList.add('is-visible');
  }

  pluginVisible() {
    return !!this.app.workspace.getActiveViewOfType(MarkdownView);
  }
}

module.exports = MathPalettePlugin;
module.exports.default = MathPalettePlugin;
