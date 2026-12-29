import { readFileSync, appendFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const file = 'src/client/src/app/release.json';
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const { version, notes, fixes, roadmap } = read(file);
const pkg = read('src/client/package.json');
const lock = read('src/client/package-lock.json');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

if (!/^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.test(version) ||
    [pkg.version, lock.version, lock.packages[''].version].some(v => v !== version)) {
  throw Error('Use matching major.minor.patch versions with each part between 0 and 999.');
}
if (!Array.isArray(notes) || !notes.length || notes.some(n => !n.trim()) ||
    ['Now', 'Next', 'Later'].some(k => !roadmap[k]?.trim())) {
  throw Error('Release notes and roadmap are required.');
}

const tag = 'v' + version;
const tags = git('tag', '--list', '--sort=-version:refname', 'v*').split('\n')
  .filter(t => /^v\d+\.\d+\.\d+$/.test(t));
const previous = process.env.BEFORE_SHA;
const changed = previous && !/^0+$/.test(previous) &&
  JSON.parse(git('show', previous + ':' + file)).version !== version;
const requested = process.env.PUBLISH_ANDROID === 'true' || changed;
if (requested && tags.length && tag.localeCompare(tags[0], 'en', { numeric: true }) < 0) {
  throw Error('Release version must increase.');
}
const publish = Boolean(requested && !tags.includes(tag));
console.log(tag, publish ? 'new release' : 'build only');
if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, 'tag=' + tag + '\npublish=' + publish + '\n');
  writeFileSync('release-notes.md', ['## What’s new', ...notes.map(n => '- ' + n), '## Fixes', ...fixes.map(n => '- ' + n)].join('\n') + '\n');
}
