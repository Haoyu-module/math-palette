#!/usr/bin/env node
'use strict';

/**
 * 从 CHANGELOG.md 抽取指定版本的段落，写入 release-notes.md。
 * 缺少条目或条目为空时以非零码退出，让发布工作流直接失败。
 */

const fs = require('fs');
const path = require('path');

const tag = process.argv[2];
if (!tag) {
  console.error('用法: node release-notes.js <tag>');
  process.exit(1);
}

const file = path.join(process.cwd(), 'CHANGELOG.md');
if (!fs.existsSync(file)) {
  console.error('::error::仓库根目录缺少 CHANGELOG.md');
  process.exit(1);
}

const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const head = new RegExp('^##\\s*\\[' + escaped + '\\]');

const start = lines.findIndex((line) => head.test(line));
if (start < 0) {
  console.error('::error::CHANGELOG.md 中没有 ' + tag + ' 的条目，请先补写变更记录');
  process.exit(1);
}

let end = lines.length;
for (let i = start + 1; i < lines.length; i++) {
  if (/^##\s*\[/.test(lines[i])) {
    end = i;
    break;
  }
}

const body = lines.slice(start + 1, end).join('\n').trim();
if (!body) {
  console.error('::error::CHANGELOG.md 中 ' + tag + ' 的条目为空');
  process.exit(1);
}

fs.writeFileSync(path.join(process.cwd(), 'release-notes.md'), body + '\n', 'utf8');
console.log('release notes for ' + tag + ': ' + body.split('\n').length + ' lines');
