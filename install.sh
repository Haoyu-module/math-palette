#!/usr/bin/env bash
# 安装 Math Palette 到 Obsidian 库
# 用法: bash install.sh [vault_path]
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
VAULT="${1:-}"

if [ -z "$VAULT" ]; then
  echo "用法: bash install.sh /path/to/your/obsidian-vault" >&2
  exit 1
fi

DST="${VAULT%/}/.obsidian/plugins/math-palette"

if [ ! -d "${VAULT%/}/.obsidian" ]; then
  echo "错误：${VAULT} 不是有效的 Obsidian 库（缺少 .obsidian 目录）" >&2
  exit 1
fi

mkdir -p "$DST"
cp "$SRC/main.js" "$SRC/manifest.json" "$SRC/styles.css" "$DST/"

echo "已安装到: $DST"
echo "如 Obsidian 正在运行：设置 → 第三方插件 → 重新加载，然后启用「Math Palette」。"
