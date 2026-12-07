import assert from 'node:assert/strict';

export function extractReleaseNotes(changelog, version) {
  const sections = changelog.replace(/\r\n/g, '\n').split(/^## /m).slice(1);
  const matches = sections.filter((section) => section.split('\n', 1)[0].split(' - ')[0] === version);
  assert.equal(matches.length, 1, `Expected exactly one changelog section for ${version}`);
  const [heading, ...body] = matches[0].split('\n');
  assert.match(heading, /^\d+\.\d+\.\d+ - \d{4}-\d{2}-\d{2}$/, `Invalid changelog heading for ${version}`);
  const notes = body.join('\n').trim();
  assert(notes, `Empty changelog section for ${version}`);
  return `${notes}\n`;
}
