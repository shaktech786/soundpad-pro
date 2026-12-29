#!/usr/bin/env node
// A tag can be moved to different code after review; a commit SHA cannot. A workflow without
// top-level permissions gets whatever the repository's default token allows.
// Written by repo-security-baseline, which imports the same parsing.
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const USES_RE = /^(\s*(?:-\s+)?(?:\{[^#]*?)?\buses:\s*)(['"]?)([^\s'"#,}]+)\2(.*)$/;
const BLOCK_RE = /^(\s*(?:-\s+)?)[^\s#][^#]*?:\s*[|>][-+\d]*\s*(?:#.*)?$/;
const PINNED_RE = /^[^@]+@[0-9a-fA-F]{40}$/;

/** Every remote `uses:` line, skipping the text of `run: |` and other block scalars. */
export function findUses(lines) {
  const found = [];
  let block = null;
  lines.forEach((line, index) => {
    if (block !== null) {
      if (!line.trim() || line.search(/\S/) > block) return;
      block = null;
    }
    const opening = line.match(BLOCK_RE);
    if (opening) block = opening[1].length;
    const match = line.match(USES_RE);
    if (!match) return;
    const [, prefix, quote, ref, rest] = match;
    if (ref.startsWith('./') || ref.startsWith('docker://')) return;
    found.push({ index, prefix, quote, ref, rest, pinned: PINNED_RE.test(ref) });
  });
  return found;
}

export const splitLines = (text) => text.split(/\r?\n/);
export const hasTopPermissions = (lines) => lines.some((line) => /^["']?permissions["']?\s*:/.test(line));
export const jobsLine = (lines) => lines.findIndex((line) => /^["']?jobs["']?\s*:/.test(line));

function walk(root, dir, wanted, deep) {
  if (!existsSync(path.join(root, dir))) return [];
  return readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return deep ? walk(root, rel, wanted, deep) : [];
    return wanted.test(entry.name) ? [rel] : [];
  });
}

export const workflowFiles = (root) => walk(root, '.github/workflows', /\.ya?ml$/, false).sort();
export const actionFiles = (root) => walk(root, '.github/actions', /^action\.ya?ml$/, true).sort();

export function problems(root) {
  const workflows = workflowFiles(root);
  return [...workflows, ...actionFiles(root)].flatMap((file) => {
    const lines = splitLines(readFileSync(path.join(root, file), 'utf8'));
    const out = findUses(lines)
      .filter((use) => !use.pinned)
      .map((use) => `${file}:${use.index + 1}: ${use.ref} is not pinned to a commit SHA`);
    if (workflows.includes(file) && !hasTopPermissions(lines)) {
      out.push(`${file}:${jobsLine(lines) + 1 || 1}: no top-level permissions`);
    }
    return out;
  });
}

export const isMain = (url) => !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url));

if (isMain(import.meta.url)) {
  const found = problems(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..'));
  if (found.length) {
    console.error(found.join('\n'));
    process.exit(1);
  }
  console.log('Every action is pinned and every workflow sets its permissions.');
}
