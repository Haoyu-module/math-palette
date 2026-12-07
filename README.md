# Math Palette

**A visual equation editor for Obsidian.** Fractions, roots, integrals and matrices are drawn as real, clickable boxes — click a box, type inside it. The LaTeX is generated for you and stays perfectly standard.

[中文说明](README.zh-CN.md) · [License: MIT](LICENSE)

![Math Palette editor](docs/preview-light.png)

## Why this exists

Obsidian renders math with MathJax, which is excellent. The *authoring* is the weak point: typing `\frac{\partial^{2}u}{\partial x^{2}}` and counting braces, then hunting for the missing `}` when the whole block turns red.

Math Palette keeps standard LaTeX as the output format (your notes stay portable) and replaces the authoring step with direct manipulation:

- the editor shows the formula **as structure** — numerator above a bar, denominator below, limits on the integral sign;
- click any box and the caret lands exactly there; the box highlights while focused;
- `Tab` walks through the remaining empty boxes;
- type `^` or `_` to grow a superscript / subscript on the spot;
- `Backspace` in an empty box deletes that structure and returns you to the previous one.

No LaTeX source needed. A source mode is still one click away when you want it.

## Features

| | |
| --- | --- |
| **Visual structure editing** | Fractions, roots, scripts, delimiters, n-ary operators, matrices, cases, accents, text — all rendered as editable boxes |
| **Top editor / bottom palette** | A large editing canvas on top, symbol and template shelves underneath |
| **Six palettes** | Common, Greek, Operators, Structures, Matrices, Arrows — plus Favorites and Recent |
| **Slot navigation** | `Tab` / `Shift+Tab` move between empty boxes in reading order |
| **Live preview** | A permanent preview under the canvas renders the exact MathJax output and flags syntax errors |
| **Script slots** | Sub/superscripts render as small boxes; `→` leaves, `←` returns to the base, `↑`/`↓` switch sides, `Esc` also works |
| **Keyboard shapes** | `^` and `_` create scripts; `Backspace` in an empty box removes the structure |
| **Edit in place** | Cursor inside `$…$`? A floating `∑` button loads that formula into the visual editor |
| **Matrix builder** | 1×1 – 5×5 size picker, four delimiter styles, common presets |
| **Paste cleanup** | Strips `$$`, `\begin{equation}`, `\label{}`, `\displaystyle` and converts `align` → `aligned` |
| **Inline / display toggle** | Switch between `$…$` and `$$…$$` at insert time |
| **Source escape hatch** | One click to the raw LaTeX view for constructs the visual editor does not model |
| **Favorites & history** | Up to 100 saved formulas, 30 recent entries |

![Matrix panel](docs/preview-matrix.png)

Sub- and superscripts sit in small boxes: `→` leaves, `←` returns to the base, `↑`/`↓` switch sides:

![Script slots](docs/preview-scripts.png)

## Installation

### Manual

1. Download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/Haoyu-module/math-palette/releases/latest).
2. Put them in `<your-vault>/.obsidian/plugins/math-palette/`.
3. Reload Obsidian → Settings → Community plugins → enable **Math Palette**.

Or from a clone of this repo:

```bash
bash install.sh /path/to/your/vault
```

### BRAT

Add this repository's URL as a beta plugin via [BRAT](https://github.com/TfTHacker/obsidian42-brat).

> Not yet submitted to the official community plugin directory.

## Usage

| Action | Shortcut |
| --- | --- |
| Open the equation editor | `Ctrl/⌘ + Shift + M` |
| Insert the formula | `Ctrl/⌘ + Enter` |
| Next / previous empty box | `Tab` / `Shift + Tab` |
| Leave a script | `→`, `↑`/`↓`, `Esc` |
| Superscript / subscript | type `^` / `_` |
| Remove the focused structure | `Backspace` in an empty box |
| Cancel | `Esc` |

Also available from the command palette:

- Open equation editor *(ribbon icon too)*
- Open equation editor (inline)
- Edit equation at cursor
- Wrap selection in inline / display math

### Pasting LaTeX from the web

Copy a formula from Wikipedia, arXiv, or any LaTeX source and paste it into the editor. The plugin removes outer delimiters, numbering environments and label noise, then converts `align` to `aligned` so Obsidian can render it. Turn this off in settings if you prefer raw input.

![Dark theme](docs/preview-dark.png)

## Changelog

See [CHANGELOG.md](CHANGELOG.md). Release notes are extracted from it on every tag.

| Version | Highlights |
| --- | --- |
| **1.3.3** | Merge scripts into one node so slots stack vertically |
| 1.3.2 | Space is a plain space again; hint text corrected |
| 1.3.1 | Fix palette script templates producing fake structures |
| 1.3.0 | Boxed script slots, arrow-key navigation |
| 1.2.0 | Script input fixes, live render preview |
| 1.1.0 | Visual structure editor, top/bottom layout |

## How it works

- **A small formula AST.** `main.js` parses LaTeX into a tree of rows and nodes, renders that tree as nested editable boxes, and serialises it back to LaTeX on insert. LaTeX is only the wire format.
- **Native editing inside boxes.** Each box is its own `contenteditable` element, so the caret, selection and IME behave exactly as the platform expects — no custom caret engine to fight.
- **Unicode round-trip.** Palette symbols are inserted as their Unicode glyph (α, ∑, ≥) and mapped back to `\alpha`, `\sum`, `\geq` on output; `\mathbb{R}` collapses to ℝ and back.
- **Obsidian's own renderer.** Palette thumbnails use `renderMath` + `finishRenderMath`, so the preview matches your notes and nothing extra is bundled.
- **Non-invasive.** All edits go through Obsidian's public `Editor` API; uninstalling leaves your notes untouched.

## Testing

The repository ships three layers of checks used during development:

1. **Template validation** — every palette entry is parsed and re-serialised, then verified with the official MathJax TeX parser (295 cases, 0 failures).
2. **Behaviour tests** — the real `main.js` runs under jsdom against a mocked Obsidian API (79 assertions: parse/serialise round-trips, canvas insertion, script creation, mode switching, editor commits).
3. **Visual checks** — the real `main.js` + `styles.css` rendered in a headless browser, light and dark.

## Known limitations

- The visual editor models the common LaTeX subset. Unknown commands are kept verbatim and shown as a dotted placeholder — switch to source mode to edit those.
- Cursor detection for the floating button scans `$…$` text, so a `$` inside a fenced code block may be picked up. Disable the floating button in settings if it gets in the way.
- Palette thumbnails are MathJax renders; the first open of a palette has a very short layout delay.

## Disclaimer

MathType is a registered trademark of WIRIS. This project is an independent implementation inspired by the workflow of classic desktop equation editors; it is not affiliated with, endorsed by, or derived from WIRIS or MathType.

## License

[MIT](LICENSE)
