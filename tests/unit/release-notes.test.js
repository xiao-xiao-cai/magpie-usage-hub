import { expect, test } from 'bun:test';
import { extractReleaseNotes } from '../../scripts/release-notes.mjs';

const changelog = `# Changelog

## Unreleased

- 待发布的改动。

## 1.2.0 - 2026-12-07

### 🌐 English

#### ✨ Improvements

- Current release changes.

### 🌐 简体中文

#### ✨ 改进

- 当前版本的改动。

## 1.1.0 - 2026-12-06

- 上一版本的改动。
`;

test('extracts only the exact version section and preserves Markdown', () => {
  const expected = '### 🌐 English\n\n#### ✨ Improvements\n\n- Current release changes.\n\n### 🌐 简体中文\n\n#### ✨ 改进\n\n- 当前版本的改动。\n';
  expect(extractReleaseNotes(changelog, '1.2.0')).toBe(expected);
  expect(extractReleaseNotes(changelog.replaceAll('\n', '\r\n'), '1.2.0')).toBe(expected);
  expect(extractReleaseNotes(changelog, '1.1.0')).toBe('- 上一版本的改动。\n');
});

test('rejects missing, duplicate, undated and empty version sections', () => {
  expect(() => extractReleaseNotes(changelog, '1.2.1')).toThrow('Expected exactly one');
  expect(() => extractReleaseNotes(`${changelog}\n## 1.2.0 - 2026-12-08\n- 重复。`, '1.2.0')).toThrow('Expected exactly one');
  expect(() => extractReleaseNotes(changelog.replace('1.2.0 - 2026-12-07', '1.2.0'), '1.2.0')).toThrow('Invalid changelog heading');
  expect(() => extractReleaseNotes('## 1.2.0 - 2026-12-07\n\n## 待发布\n- 改动。', '1.2.0')).toThrow('Empty changelog section');
});
