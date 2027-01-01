import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('Android release checks tolerate missing history without accidentally publishing', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'rideos-version-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const script = fileURLToPath(new URL('../scripts/android-release.mjs', import.meta.url));
  const run = (before, manual = false) => execFileSync(process.execPath, [script], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, BEFORE_SHA: before, PUBLISH_ANDROID: String(manual), GITHUB_OUTPUT: '' }
  }).trim();
  const save = (path, data) => writeFileSync(join(cwd, 'src/client', path), JSON.stringify(data));
  const commit = () => {
    git('add', 'src');
    git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  mkdirSync(join(cwd, 'src/client/src/app'), {recursive:true});
  const version = '1.6.0';
  save('package.json', {version});
  save('package-lock.json', {version, packages:{'':{version}}});
  const missing = commit();
  const release = {version, notes:['Test'], fixes:[], roadmap:{Now:'a', Next:'b', Later:'c'}};
  save('src/app/release.json', {...release, version:'1.5.0'});
  const older = commit();
  save('src/app/release.json', release);
  const same = commit();
  for (const before of ['', '0'.repeat(40), 'f'.repeat(40), missing, same])
    assert.equal(run(before), 'v1.6.0 build only');
  assert.equal(run(older), 'v1.6.0 new release');
  assert.equal(run(missing, true), 'v1.6.0 new release');
  git('tag', 'v1.6.0');
  assert.equal(run(older, true), 'v1.6.0 build only');
});
