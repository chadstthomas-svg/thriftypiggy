// Tries releases between scratch folders. Nothing here reaches GitHub.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkHistory, releaseCommit } from './release-commit.mjs';

const slug = 'someone/project';
function scratch(t) {
  const base = mkdtempSync(join(tmpdir(), 'thriftypiggy-release-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  // Git can be set up to use a bare repository only when it is named (safe.bareRepository), so it is.
  const git = (folder, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...(folder.endsWith('.git') ? [`--git-dir=${join(base, folder)}`] : []), ...args], { cwd: join(base, folder), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (folder, text, message) => { writeFileSync(join(base, folder, 'file.txt'), text); git(folder, 'add', '-A'); git(folder, 'commit', '-q', '-m', message); return git(folder, 'rev-parse', 'HEAD'); };
  const start = folder => { mkdirSync(join(base, folder), { recursive: true }); git(folder, 'init', '-q', '-b', 'main'); git(folder, 'config', 'user.name', 'Test'); git(folder, 'config', 'user.email', 'test@example.com'); };
  for (const bare of ['someone/project.git', 'someone/old.git']) { mkdirSync(join(base, bare), { recursive: true }); git(bare, 'init', '-q', '--bare', '-b', 'main'); }
  start('work');
  git('work', 'remote', 'add', 'origin', join(base, 'someone/old.git'));
  return { git, commit, start, public_: join(base, 'someone/project.git'), release: version => releaseCommit({ root: join(base, 'work'), slug, version }), check: (...pushed) => checkHistory({ root: join(base, 'work'), slug, url: join(base, 'someone/project.git'), pushed }), elsewhere: (...pushed) => checkHistory({ root: join(base, 'work'), slug, url: join(base, 'someone/old.git'), pushed }) };
}
/** Two private commits, of which the public project has only the files. */
function apart(t) {
  const all = scratch(t), { git, commit } = all;
  commit('work', 'secret plan', 'private one'); commit('work', 'one', 'private two');
  git('work', 'remote', 'add', 'shop', all.public_);
  git('work', 'push', '-q', 'shop', `${git('work', 'commit-tree', 'HEAD^{tree}', '-m', 'first')}:refs/heads/main`);
  return all;
}

test('a history of its own stays here: the public project gets one commit with the files', t => {
  const { git, commit, release } = apart(t);
  commit('work', 'two', 'private three');
  const { remote, commit: made } = release('1.1.0');
  assert.equal(remote, 'shop');
  git('work', 'push', '-q', '--atomic', remote, `${made}:refs/heads/main`, `${made}:refs/tags/v1.1.0`);
  assert.deepEqual(git('someone/project.git', 'log', '--format=%s', 'v1.1.0').split('\n'), ['ThriftyPiggy 1.1.0', 'first']);
  assert.equal(git('someone/project.git', 'show', 'main:file.txt'), 'two');
  assert.doesNotMatch(git('someone/project.git', 'log', '--all', '--format=%s'), /private/);
  assert.equal(git('someone/old.git', 'for-each-ref'), '', 'the other project got nothing');
  assert.throws(() => release('1.1.0'), /already published/);
});

test('a push by hand cannot take the private history along either', t => {
  const { git, commit, release, check, elsewhere } = apart(t);
  const head = commit('work', 'two', 'private three');
  git('work', 'update-ref', '-d', 'refs/remotes/shop/main');
  assert.throws(() => check(head), /git fetch shop main/);
  const { commit: made } = release('1.1.0');
  assert.throws(() => check(head), /own history to someone\/project/);
  assert.throws(() => check(made, head), /own history/);
  check(made); elsewhere(head);
});

test('files that are public already are released as they are there', t => {
  const { git, release } = apart(t);
  assert.equal(release('1.1.0').commit, git('someone/project.git', 'rev-parse', 'main'));
});

test('even a merged public history does not take the private one along', t => {
  const { git, commit, release } = apart(t);
  git('work', 'fetch', '-q', 'shop'); git('work', 'merge', '-q', '--allow-unrelated-histories', '-m', 'private merge', 'shop/main'); commit('work', 'two', 'private three');
  assert.doesNotMatch(git('work', 'log', '--format=%s', release('1.1.0').commit), /private/);
});

test('changes made in the public project are never undone', t => {
  const { git, commit, start, public_, release } = apart(t);
  start('helper'); git('helper', 'pull', '-q', public_, 'main'); commit('helper', 'a fix', 'fix'); git('helper', 'push', '-q', public_, 'main');
  commit('work', 'two', 'private three');
  assert.throws(() => release('1.1.0'), /changes that are not here yet/);
});

test('a plain clone releases its own commits, once it is up to date', t => {
  const { git, commit, start, public_, release } = scratch(t);
  git('work', 'remote', 'set-url', 'origin', public_);
  commit('work', 'one', 'first'); git('work', 'push', '-q', 'origin', 'main');
  const head = commit('work', 'two', 'second');
  assert.deepEqual(release('1.1.0'), { remote: 'origin', commit: head });
  start('helper'); git('helper', 'pull', '-q', public_, 'main'); commit('helper', 'a fix', 'fix'); git('helper', 'push', '-q', public_, 'main');
  assert.throws(() => release('1.1.0'), /Pull them first/);
});

test('without the public project, or with open changes, nothing happens', t => {
  const { git, commit, public_, release } = scratch(t);
  commit('work', 'one', 'first');
  assert.throws(() => release('1.1.0'), /No git remote points at someone\/project/);
  git('work', 'remote', 'add', 'like-it', `${public_.replace(/project\.git$/, 'project-copy.git')}`);
  assert.throws(() => release('1.1.0'), /No git remote points at/);
  writeFileSync(join(public_, '..', '..', 'work', 'file.txt'), 'open');
  assert.throws(() => release('1.1.0'), /Commit your changes first/);
});
