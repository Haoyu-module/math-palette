# Math Palette

**A visual LaTeX equation editor for Obsidian.** Pick symbols and templates from a palette, watch the formula render live, and `Tab` through empty slots — instead of hand-writing LaTeX and re-reading it five times.

[中文说明](README.zh-CN.md) · [License: MIT](LICENSE)

![Math Palette editor](docs/preview-light.png)

## Why this exists

Obsidian's built-in math support is MathJax, which is excellent — but the *authoring* experience is still plain text. Typing `\frac{\partial^{2} u}{\partial x^{2}}` and counting braces is slow, and one missing `}` silently breaks the whole block.

Math Palette keeps the LaTeX output (so your notes stay portable) and replaces the authoring step with a palette-driven editor:

- click `∫` and get `\int_{}^{}` with the cursor already inside the first slot;
- press `Tab` to jump to the next empty slot, like a desktop equation editor;
- watch the formula render as you type, with syntax errors surfaced immediately.

## Features

| | |
| --- | --- |
| **Six palettes** | Common, Greek, Operators, Structures, Matrices, Arrows — plus Favorites and Recent |
| **Live preview** | Renders through Obsidian's own `renderMath`, so it matches your notes exactly |
| **Slot navigation** | `Tab` / `Shift+Tab` move between `{}` placeholders |
| **Selection wrapping** | Select `a+b`, click the square-root button, get `\sqrt{a+b}` |
| **Edit in place** | Cursor inside `$…$`? A floating `∑` button opens the editor with that formula loaded |
| **Matrix builder** | 1×1 – 5×5 size picker, four bracket styles, common presets |
| **Paste cleanup** | Strips `$$`, `\begin{equation}`, `\label{}`, `\displaystyle`, `\tag{}` and converts `align` → `aligned` |
| **Inline / display toggle** | Switch between `$…$` and `$$…$$` at insert time |
| **Favorites & history** | Store up to 100 formulas and re-insert them in one click |

![Matrix panel](docs/preview-matrix.png)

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
| Next / previous empty slot | `Tab` / `Shift + Tab` |
| Cancel | `Esc` |

Also available from the command palette:

- Open equation editor *(ribbon icon too)*
- Open equation editor (inline)
- Edit equation at cursor
- Wrap selection in inline / display math

### Pasting LaTeX from the web

Copy a formula from Wikipedia, arXiv, or any LaTeX source and paste it into the editor. The plugin removes outer delimiters, numbering environments and label noise, then converts `align` to `aligned` so Obsidian can render it. Turn this off in settings if you prefer raw input.

![Dark theme](docs/preview-dark.png)

## How it works

- **No third-party renderer.** Preview uses Obsidian's `renderMath` + `finishRenderMath`, falling back to `window.MathJax`. Nothing extra is bundled, and the output matches what your notes render.
- **Palettes are just templates.** Each button carries a LaTeX snippet where `@` marks the caret/selection target and `{}` marks follow-up slots.
- **Non-invasive.** All edits go through Obsidian's public `Editor` API; uninstalling leaves your notes untouched.
- **No build step.** `main.js` is hand-written CommonJS — `git clone`, copy, done.

## Testing

The repository ships three layers of checks used during development:

1. **Template validation** — every palette entry is parsed by the official MathJax TeX parser (296 templates, 0 failures).
2. **Behaviour tests** — the plugin runs under jsdom against a mocked Obsidian API (39 assertions: insertion, Tab jumps, wrapping, block/inline writes, in-place editing, favorites).
3. **Visual checks** — the real `main.js` + `styles.css` rendered in a headless browser for light/dark layouts.

## Known limitations

- Cursor detection works on `$…$` text scanning; a `$` inside a fenced code block may be picked up. Disable the floating button in settings if it gets in the way.
- Palette thumbnails are MathJax renders; the first open of a palette has a very short layout delay.
- No canvas-level WYSIWYG (dragging structures around). That requires a custom MathML editing layer — a much larger surface with worse compatibility. The source + live-preview trade-off was deliberate.

## Disclaimer

MathType is a registered trademark of WIRIS. This project is an independent implementation inspired by the workflow of classic desktop equation editors; it is not affiliated with, endorsed by, or derived from WIRIS or MathType.

## License

[MIT](LICENSE)
