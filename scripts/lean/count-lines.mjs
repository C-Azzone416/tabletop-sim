// Fixed production line counter for the simplification work.
// Usage: node scripts/lean/count-lines.mjs [git-ref] [--files]   (default: HEAD)
//
// Reads files from git, so it gives the same answer in any checkout.
// "code" = lines holding at least one real token: blank lines and comments do
// not count, so removing comments can never improve the number.
// Counted: .ts .tsx .js .mjs .cjs .css .sh .sql that are tracked.
// Not counted: tests, test config, type stubs, lock files, docs, this folder,
// and db/migrations (applied history, which must never be edited). Migrations
// are reported on their own line so the exclusion is visible.
import { execFileSync } from 'node:child_process';
import ts from 'typescript';

const args = process.argv.slice(2);
const ref = args.find((a) => !a.startsWith('--')) ?? 'HEAD';
const git = (...a) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 1 << 28 });

const SOURCE = /\.(ts|tsx|js|mjs|cjs|css|sh|sql)$/;
const EXCLUDED = [
  /(^|\/)test\//, /\.(test|spec)\.[a-z]+$/, /\.d\.ts$/,
  /(^|\/)(vitest|playwright)\.config\.ts$/, /^scripts\/lean\//, /^\.claude\//,
];

function codeLines(path, text) {
  const lines = new Set();
  if (/\.(ts|tsx|js|mjs|cjs)$/.test(path)) {
    const kind = /x$/.test(path) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
    const visit = (node) => {
      if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return;
      if (ts.isJsxExpression(node) && !node.expression) return; // {/* comment */}
      const children = node.getChildren(sf);
      if (children.length) return children.forEach(visit);
      const start = node.getStart(sf);
      if (node.getEnd() <= start) return;
      const first = sf.getLineAndCharacterOfPosition(start).line;
      node.getText(sf).split('\n').forEach((l, i) => l.trim() && lines.add(first + i));
    };
    visit(sf);
    return lines.size;
  }
  let body = text;
  if (/\.(css|sql)$/.test(path)) body = body.replace(/\/\*[\s\S]*?\*\//g, '');
  const comment = path.endsWith('.sql') ? /^\s*--/ : path.endsWith('.sh') ? /^\s*#/ : null;
  return body.split('\n').filter((l) => l.trim() && !(comment && comment.test(l))).length;
}

const rows = git('ls-tree', '-r', '--name-only', ref).split('\n')
  .filter((p) => SOURCE.test(p) && !EXCLUDED.some((r) => r.test(p)))
  .map((path) => {
    const text = git('show', `${ref}:${path}`);
    return { path, code: codeLines(path, text), total: text.split('\n').length - 1 };
  });

const area = (p) => (p.startsWith('db/migrations/') ? 'db/migrations (not in total)'
  : p.startsWith('packages/games/') ? p.split('/').slice(0, 3).join('/')
  : p.startsWith('packages/') ? p.split('/').slice(0, 2).join('/') : p.split('/')[0]);
const sums = {};
for (const r of rows) {
  const s = (sums[area(r.path)] ??= { files: 0, code: 0, total: 0 });
  s.files++; s.code += r.code; s.total += r.total;
}
if (args.includes('--files')) {
  for (const r of [...rows].sort((a, b) => b.code - a.code)) console.log(`${String(r.code).padStart(6)} ${r.path}`);
}
console.table(sums);
const counted = rows.filter((r) => !r.path.startsWith('db/migrations/'));
console.log(`${ref} ${git('rev-parse', '--short', ref).trim()}: files=${counted.length} code=${counted.reduce((n, r) => n + r.code, 0)} physical=${counted.reduce((n, r) => n + r.total, 0)}`);
