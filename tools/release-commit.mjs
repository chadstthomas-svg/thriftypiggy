// Finds what a release puts on GitHub, so that release.cmd reaches only the public project and only with what belongs there.
import { execFileSync } from 'node:child_process';

const lines = text => text.split('\n').filter(Boolean);
const gitIn = root => (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const isProject = (url, slug) => new RegExp(`(^|[/:])${slug.toLowerCase()}$`).test(url.replace(/\\/g, '/').replace(/\.git$/, '').toLowerCase());
const remoteOf = (git, slug) => lines(git('remote')).find(name => isProject(git('remote', 'get-url', '--push', name), slug));
const rootsOf = (git, commit) => lines(git('rev-list', '--max-parents=0', commit));

/** Refuses a push to the public project that would take along a history it does not have. `pushed` are commit ids. */
export function checkHistory({ root, slug, url, pushed }) {
  if (!isProject(url, slug)) return;
  const git = gitIn(root), remote = remoteOf(git, slug);
  let known;
  try { known = new Set(rootsOf(git, `refs/remotes/${remote}/main`)); } catch { throw new Error(`Run "git fetch ${remote ?? url} main" first, to see what ${slug} has.`); }
  if (pushed.some(commit => rootsOf(git, commit).some(first => !known.has(first)))) throw new Error(`This would upload this folder's own history to ${slug}. Nothing was sent. release.cmd uploads only the files.`);
}

/** `slug` is the project where the app looks for updates, like "name/project". Changes nothing but this folder's own git data. */
export function releaseCommit({ root, slug, version }) {
  const git = gitIn(root);
  if (git('status', '--porcelain')) throw new Error('Commit your changes first, so the release matches the code.');

  const remote = remoteOf(git, slug);
  if (!remote) throw new Error(`No git remote points at ${slug}, where the app looks for updates. Add it with: git remote add public https://github.com/${slug}.git`);
  if (git('ls-remote', '--tags', remote, `v${version}`)) throw new Error(`Version ${version} is already published. Raise "version" in package.json first.`);

  git('fetch', '--no-tags', remote, 'main');
  const there = git('rev-parse', 'FETCH_HEAD'), here = git('rev-parse', 'HEAD');
  const known = new Set(rootsOf(git, there));
  if (rootsOf(git, here).every(commit => known.has(commit))) {
    // The usual case, a clone of the public project.
    if (git('merge-base', here, there) !== there) throw new Error(`${slug} has changes that are not here yet. Pull them first.`);
    return { remote, commit: here };
  }
  // This folder has a history of its own, which stays here: the public project gets the files as one commit.
  const files = git('rev-parse', `${here}^{tree}`), public_ = git('rev-parse', `${there}^{tree}`);
  if (files === public_) return { remote, commit: there };
  if (!lines(git('log', '--format=%T', here)).includes(public_)) throw new Error(`${slug} has changes that are not here yet. Bring them in first, or the release would undo them.`);
  return { remote, commit: git('commit-tree', files, '-p', there, '-m', `ThriftyPiggy ${version}`) };
}
