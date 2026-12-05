# Math Palette

**Obsidian 的可视化 LaTeX 公式编辑器。** 从面板点选符号与模板，实时看到渲染结果，用 `Tab` 在空位间跳转——不必再手写 LaTeX 并反复数大括号。

[English](README.md) · [MIT 许可证](LICENSE)

![Math Palette 编辑器](docs/preview-light.png)

## 为什么做这个

Obsidian 内置 MathJax，渲染能力没问题，但**写公式的过程**仍然是纯文本：敲 `\frac{\partial^{2} u}{\partial x^{2}}` 要数括号，漏一个 `}` 整段公式就静默失效。

Math Palette 保留 LaTeX 输出（笔记仍然可移植），把“写”这一步换成面板驱动：

- 点一下 `∫` 得到 `\int_{}^{}`，光标已经在第一个空位里；
- 按 `Tab` 跳到下一个空位，像桌面公式编辑器一样；
- 输入时同步渲染，语法错误立刻提示。

## 功能

| | |
| --- | --- |
| **六类面板** | 常用、希腊、运算、结构、矩阵、箭头，另有收藏与最近使用 |
| **实时预览** | 调用 Obsidian 自身的 `renderMath`，与正文渲染完全一致 |
| **空位跳转** | `Tab` / `Shift+Tab` 在 `{}` 占位符之间移动 |
| **选区包裹** | 选中 `a+b` 再点根号，直接得到 `\sqrt{a+b}` |
| **原位修改** | 光标停在 `$…$` 内时出现浮动 `∑` 按钮，载入该公式重新编辑 |
| **矩阵生成器** | 1×1 – 5×5 尺寸选择、四种括号样式、常用矩阵预设 |
| **粘贴清洗** | 自动去掉 `$$`、`\begin{equation}`、`\label{}`、`\displaystyle`、`\tag{}`，并把 `align` 转成 `aligned` |
| **行内 / 独立切换** | 插入时在 `$…$` 与 `$$…$$` 之间切换 |
| **收藏与历史** | 最多 100 条收藏、30 条历史，一键复用 |

![矩阵面板](docs/preview-matrix.png)

## 安装

### 手动安装

1. 从 [最新发布](https://github.com/Haoyu-module/math-palette/releases/latest) 下载 `main.js`、`manifest.json`、`styles.css`；
2. 放进 `<你的库>/.obsidian/plugins/math-palette/`；
3. 重载 Obsidian → 设置 → 第三方插件 → 启用 **Math Palette**。

或克隆本仓库后执行：

```bash
bash install.sh /path/to/your/vault
```

### BRAT

用 [BRAT](https://github.com/TfTHacker/obsidian42-brat) 添加本仓库地址作为 beta 插件。

> 尚未提交到官方社区插件市场。

## 使用

| 操作 | 快捷键 |
| --- | --- |
| 打开公式编辑器 | `Ctrl/⌘ + Shift + M` |
| 插入公式 | `Ctrl/⌘ + Enter` |
| 下一个 / 上一个空位 | `Tab` / `Shift + Tab` |
| 取消 | `Esc` |

命令面板中另有：打开公式编辑器（含 Ribbon 图标）、打开公式编辑器（行内）、编辑光标处的公式、将所选内容包裹为行内/独立公式。

### 从网页粘贴 LaTeX

从 Wikipedia、arXiv 或任意 LaTeX 源复制公式，直接粘贴进编辑器即可：插件会去掉外层定界符、编号环境与 `\label` 噪声，并把 `align` 转成 Obsidian 可渲染的 `aligned`。若想保留原样，可在设置中关闭。

![深色主题](docs/preview-dark.png)

## 实现说明

- **不引入第三方渲染库**：预览调用 Obsidian 的 `renderMath` + `finishRenderMath`，回退到 `window.MathJax`，不增加体积，渲染结果与正文一致。
- **面板即模板**：每个按钮对应一段 LaTeX，`@` 表示光标/选区落点，`{}` 表示后续空位。
- **不侵入编辑器**：所有改动通过 Obsidian 公开的 `Editor` API 完成，卸载插件不影响笔记。
- **无构建步骤**：`main.js` 是手写 CommonJS，克隆即可用。

## 测试

仓库保留开发期使用的三层校验：

1. **模板校验**：面板内全部条目用 MathJax 官方 TeX 解析器逐条解析（296 条，0 失败）。
2. **行为测试**：插件在 jsdom + mock Obsidian API 下真实运行（39 项断言：插入、Tab 跳位、选区包裹、行内/独立写入、原位修改、收藏）。
3. **视觉验收**：真实 `main.js` + `styles.css` 在无头浏览器中渲染，检查明暗主题布局。

## 已知限制

- 公式定位基于 `$…$` 文本扫描，代码块内的 `$` 可能被误判；如受干扰可在设置中关闭浮动按钮。
- 面板缩略图是 MathJax 渲染，首次打开某个面板有极短的排版延迟。
- 不做画布级所见即所得（拖拽公式结构）：那需要自建 MathML 编辑层，兼容性与稳定性风险显著更高，当前“源码 + 实时预览”的折中是刻意选择。

## 免责声明

MathType 是 WIRIS 公司的注册商标。本项目是对桌面公式编辑器操作方式的独立实现，与 WIRIS 或 MathType 无任何隶属、背书或代码派生关系。

## 许可证

[MIT](LICENSE)
