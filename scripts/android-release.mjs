import { readFileSync, appendFileSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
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
function versionChanged(previous) {
  if (!previous || /^0+$/.test(previous)) return false;
  if (!/^[a-f0-9]{40}$/i.test(previous)) throw Error('Invalid BEFORE_SHA.');
  // Force pushes can leave the previous commit unreachable even with fetch-depth 0.
  const commit = spawnSync('git', ['cat-file', '-e', previous + '^{commit}'], { stdio: 'ignore' });
  if (commit.error) throw commit.error;
  if (commit.status !== 0 || !git('ls-tree', '--name-only', previous, '--', file)) {
    console.warn('Previous release metadata unavailable. Building only. Use publish_android to publish explicitly.');
    return false;
  }
  const prior = JSON.parse(git('show', previous + ':' + file));
  if (typeof prior.version !== 'string' || !prior.version.trim()) throw Error('Invalid previous release version.');
  return prior.version !== version;
}
const requested = process.env.PUBLISH_ANDROID === 'true' || versionChanged(process.env.BEFORE_SHA);
if (requested && tags.length && tag.localeCompare(tags[0], 'en', { numeric: true }) < 0) {
  throw Error('Release version must increase.');
}
const publish = Boolean(requested && !tags.includes(tag));
console.log(tag, publish ? 'new release' : 'build only');
if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, 'tag=' + tag + '\npublish=' + publish + '\n');
  writeFileSync('release-notes.md', ['## What’s new', ...notes.map(n => '- ' + n), '## Fixes', ...fixes.map(n => '- ' + n)].join('\n') + '\n');
}
