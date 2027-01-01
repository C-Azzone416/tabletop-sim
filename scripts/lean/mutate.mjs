// Small mutation tester for the most important logic. No packages needed beyond
// the repo's own TypeScript and Vitest.
//
//   node scripts/lean/mutate.mjs list  [target]            count mutants only
//   node scripts/lean/mutate.mjs run   <target> [shard/of] [seed-sample]
//
// Each mutant is written into a throwaway copy of the package, never into the
// checkout, and tested with only the specs named for its target. Results are
// appended to <scratch>/mutation-<target>.jsonl, so a stopped run resumes.
// "survived" means no test noticed the change: that is where tests are missing.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import ts from 'typescript';

const root = resolve(import.meta.dirname, '../..');
const scratch = process.env.LEAN_SCRATCH ?? join(tmpdir(), 'tabletop-lean-mutation');

const TARGETS = {
  engine: { pkg: 'packages/server', file: 'src/engine/game-engine.ts', specs: ['test/game-engine.test.ts', 'test/room-actions.test.ts'] },
  dealer: { pkg: 'packages/server', file: 'src/engine/wire-dealer.ts', specs: ['test/wire-dealer.test.ts'] },
  handler: { pkg: 'packages/server', file: 'src/ws/message-handler.ts', specs: ['test/message-handler.test.ts', 'test/ws-reconnect.test.ts'] },
  broadcaster: { pkg: 'packages/server', file: 'src/ws/state-broadcaster.ts', specs: ['test/state-broadcaster.test.ts', 'test/flip-turn-deadline-stability.test.ts', 'test/flip-turn-timeout-integration.test.ts'] },
  flipActions: { pkg: 'packages/server', file: 'src/ws/flip-actions.ts', specs: ['test/flip-actions.test.ts', 'test/room-transaction.test.ts'] },
  flipGame: { pkg: 'packages/games/flip', file: 'src/game.ts', specs: ['test/game.test.ts', 'test/score-breakdown.test.ts'] },
  flipScoring: { pkg: 'packages/games/flip', file: 'src/scoring.ts', specs: ['test/scoring.test.ts', 'test/score-breakdown.test.ts', 'test/game.test.ts'] },
};

const K = ts.SyntaxKind;
const OPERATORS = {
  [K.EqualsEqualsEqualsToken]: '!==', [K.ExclamationEqualsEqualsToken]: '===',
  [K.LessThanToken]: '<=', [K.LessThanEqualsToken]: '<',
  [K.GreaterThanToken]: '>=', [K.GreaterThanEqualsToken]: '>',
  [K.AmpersandAmpersandToken]: '||', [K.BarBarToken]: '&&',
  [K.PlusToken]: '-', [K.MinusToken]: '+',
};

function findMutants(source) {
  const sf = ts.createSourceFile('target.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const mutants = [];
  const add = (node, replacement, kind) => mutants.push({
    kind, start: node.getStart(sf), end: node.getEnd(), replacement,
    line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
    original: node.getText(sf).slice(0, 80),
  });
  const visit = (node) => {
    if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isImportDeclaration(node)) return;
    if (ts.isBinaryExpression(node)) {
      const swapped = OPERATORS[node.operatorToken.kind];
      const isText = [node.left, node.right].some((side) => ts.isStringLiteralLike(side) || ts.isTemplateExpression(side));
      if (swapped && !(isText && node.operatorToken.kind === K.PlusToken)) add(node.operatorToken, swapped, 'operator');
    }
    if (ts.isIfStatement(node)) {
      add(node.expression, 'true', 'always');
      add(node.expression, 'false', 'never');
    }
    if (ts.isConditionalExpression(node)) add(node.condition, `!(${node.condition.getText(sf)})`, 'flip condition');
    if (node.kind === K.TrueKeyword) add(node, 'false', 'boolean');
    if (node.kind === K.FalseKeyword) add(node, 'true', 'boolean');
    if (ts.isNumericLiteral(node)) add(node, String(Number(node.text.replaceAll('_', '')) + 1), 'number');
    // Dropping a whole awaited call: a forgotten write or notice.
    if (ts.isExpressionStatement(node) && (ts.isAwaitExpression(node.expression) || ts.isCallExpression(node.expression))) {
      add(node, ';', 'remove call');
    }
    if (ts.isPropertyAccessExpression(node) && (node.name.text === 'every' || node.name.text === 'some')) {
      add(node.name, node.name.text === 'every' ? 'some' : 'every', 'every/some');
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return mutants;
}

const [command, name, shard = '1/1', sample = '1'] = process.argv.slice(2);
const names = name ? [name] : Object.keys(TARGETS);
for (const n of names) if (!TARGETS[n]) throw new Error(`unknown target ${n}; one of ${Object.keys(TARGETS).join(', ')}`);

if (command === 'list') {
  for (const n of names) {
    const mutants = findMutants(readFileSync(join(root, TARGETS[n].pkg, TARGETS[n].file), 'utf8'));
    const kinds = {};
    for (const m of mutants) kinds[m.kind] = (kinds[m.kind] ?? 0) + 1;
    console.log(n, mutants.length, JSON.stringify(kinds));
  }
} else if (command === 'run' && name) {
  const target = TARGETS[name];
  const [index, count] = shard.split('/').map(Number);
  const every = Number(sample);
  const copy = join(scratch, `${name}-${index}-of-${count}`);
  mkdirSync(scratch, { recursive: true });
  rmSync(copy, { recursive: true, force: true });
  // The whole packages folder, because specs resolve sibling packages by path.
  const tracked = execFileSync('git', ['ls-files', 'packages', 'db', 'package.json'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
  for (const path of tracked) if (existsSync(join(root, path))) cpSync(join(root, path), join(copy, path), { recursive: true });
  symlinkSync(join(root, 'node_modules'), join(copy, 'node_modules'));

  const file = join(copy, target.pkg, target.file);
  const source = readFileSync(file, 'utf8');
  const log = join(scratch, `mutation-${name}.jsonl`);
  const done = new Set(existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).id) : []);
  const test = () => spawnSync('npx', ['vitest', 'run', '--maxWorkers=1', '--bail=1', ...target.specs],
    { cwd: join(copy, target.pkg), encoding: 'utf8', timeout: 90_000, env: { ...process.env, CI: '1' } });

  try {
    const clean = test();
    if (clean.status !== 0) throw new Error(`specs fail before any mutation:\n${clean.stdout.slice(-2000)}`);
    const tally = {};
    findMutants(source).forEach((mutant, i) => {
      const id = `${mutant.start}:${mutant.kind}:${mutant.replacement.slice(0, 20)}`;
      if (i % every !== 0 || (i / every) % count !== index - 1 || done.has(id)) return;
      writeFileSync(file, source.slice(0, mutant.start) + mutant.replacement + source.slice(mutant.end));
      const result = test();
      const outcome = result.error ? 'timeout' : result.status === 0 ? 'survived' : 'killed';
      tally[outcome] = (tally[outcome] ?? 0) + 1;
      appendFileSync(log, `${JSON.stringify({ id, outcome, ...mutant })}\n`);
      if (outcome === 'survived') console.log(`SURVIVED line ${mutant.line} [${mutant.kind}] ${mutant.original} -> ${mutant.replacement.slice(0, 40)}`);
    });
    console.log(name, shard, JSON.stringify(tally));
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
} else {
  console.error('usage: mutate.mjs list [target] | run <target> [shard/of] [sample-every]');
  process.exit(1);
}
