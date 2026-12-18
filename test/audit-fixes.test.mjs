// Regression tests for Group A & B audit fixes:
// nested-paren macros, #if blocks & pointer/array fields, cross-file references,
// qualified/template calls, full call chain, FTS5 sanitization & SQL kind filter,
// Windows path normalization, Blueprint classification, closeDb/resetQueries, and exclude patterns.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { setConfig } from '../build/config.js';
import { getDb, closeDb } from '../build/db/database.js';
import { getQueries } from '../build/db/queries.js';
import { extractMacros } from '../build/indexer/macro-extractor.js';
import { isIndexablePath } from '../build/indexer/file-discovery.js';
import { indexCodebase } from '../build/indexer/pipeline.js';
import { shutdownParsePool } from '../build/indexer/worker-pool.js';
import { findCallers, findCallChain } from '../build/graph/call-graph.js';
import { findReferences, searchSymbols, searchCode } from '../build/graph/cross-reference.js';
import { getFileDependencies } from '../build/graph/dependency-graph.js';
import { getBlueprintInterface } from '../build/ue/blueprint-analyzer.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ue-codegraph-audit-'));
const root = path.join(tmp, 'Proj');
const write = (rel, text) => {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, 'utf8');
  return p;
};

let db;
let heroPath;

before(async () => {
  setConfig({ dbPath: path.join(tmp, 'index.db'), workers: 0 });
  db = getDb();

  write('Source/Base/BaseActor.h', [
    'UCLASS(BlueprintType, NotBlueprintable)',
    'class ABaseActor : public UObject',
    '{',
    '  GENERATED_BODY()',
    'public:',
    '  virtual void BeginPlay();',
    '  template <typename T>',
    '  T* FindComponentByClass();',
    '};',
    '',
  ].join('\n'));

  heroPath = write('Source/Hero/HeroActor.h', [
    '#include "../Base/BaseActor.h"',
    'UCLASS(ClassGroup=(Custom), meta=(BlueprintSpawnableComponent, ShortTooltip="Hero (main)"), Blueprintable)',
    'class AHeroActor : public ABaseActor',
    '{',
    '  GENERATED_BODY()',
    'public:',
    '  ~AHeroActor();',
    '  UPROPERTY(EditAnywhere, meta=(AllowPrivateAccess="true", ClampMin="0"), BlueprintReadWrite, Category="Stats")',
    '  UStaticMeshComponent* MeshComp;',
    '  UPROPERTY(BlueprintAssignable, Category="Events")',
    '  FOnHeroDied OnHeroDied;',
    '  int32 Scores[4];',
    '#if WITH_EDITOR',
    '  void EditorOnlyReset();',
    '#endif',
    '  void StepA();',
    '  void StepB();',
    '  void StepC();',
    '  void BeginPlay() override;',
    '};',
    '',
  ].join('\n'));

  write('Source/Hero/HeroActor.cpp', [
    '#include "HeroActor.h"',
    'void AHeroActor::BeginPlay()',
    '{',
    '  Super::BeginPlay();',
    '  ABaseActor::BeginPlay();',
    '  this->FindComponentByClass<UStaticMeshComponent>();',
    '  StepA();',
    '}',
    'void AHeroActor::StepA() { StepB(); }',
    'void AHeroActor::StepB() { StepC(); }',
    'void AHeroActor::StepC() {}',
    '',
  ].join('\n'));

  write('Source/Consumer/HeroConsumer.cpp', [
    '#include "Hero/HeroActor.h"',
    'void UseHero(AHeroActor* Target)',
    '{',
    '  Target->StepA();',
    '}',
    '',
  ].join('\n'));

  await indexCodebase(root, 'AuditProj', 'project');
});

after(async () => {
  await shutdownParsePool();
  closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('macro-extractor preserves nested meta=(...) and trailing specifiers', () => {
  const src = 'UPROPERTY(EditAnywhere, meta=(AllowPrivateAccess="true", ClampMin="0"), BlueprintReadWrite, Category="Stats")\nint32 Hp;\n';
  const macros = extractMacros(src);
  assert.equal(macros.length, 1);
  const specKeys = macros[0].specifiers.map(s => s.key);
  const metaKeys = macros[0].metaSpecifiers.map(s => s.key);
  assert.ok(specKeys.includes('EditAnywhere'));
  assert.ok(specKeys.includes('BlueprintReadWrite'), 'specifiers after meta=(...) must not be truncated');
  assert.ok(specKeys.includes('Category'));
  assert.ok(metaKeys.includes('AllowPrivateAccess'));
  assert.ok(metaKeys.includes('ClampMin'));
});

test('symbol-extractor captures #if blocks and pointer/array fields', () => {
  const rows = db.prepare(
    "SELECT name, kind FROM symbols WHERE parent_symbol_id = (SELECT id FROM symbols WHERE name = 'AHeroActor' AND kind = 'class')"
  ).all();
  const byName = new Map(rows.map(r => [r.name, r.kind]));
  assert.equal(byName.get('MeshComp'), 'field', 'pointer field without initializer must be extracted');
  assert.equal(byName.get('Scores'), 'field', 'array field must be extracted');
  assert.equal(byName.get('EditorOnlyReset'), 'method', '#if WITH_EDITOR method must be extracted');
});

test('cross-file type references are indexed and queryable via findReferences', () => {
  const refs = findReferences('AHeroActor', 50);
  assert.ok(refs.some(r => r.filePath.endsWith('HeroConsumer.cpp')), 'cross-file reference in HeroConsumer.cpp must be found');
});

test('qualified calls (Super::, Class::) and template member calls resolve to target functions', () => {
  const beginPlayCallers = findCallers('BeginPlay', 50);
  assert.ok(beginPlayCallers.some(c => c.filePath.endsWith('HeroActor.cpp')), 'Super::BeginPlay / ABaseActor::BeginPlay must resolve');

  const tmplCallers = findCallers('FindComponentByClass', 50);
  assert.ok(tmplCallers.some(c => c.filePath.endsWith('HeroActor.cpp')), 'template member call FindComponentByClass<T>() must resolve');
});

test('findCallChain returns every intermediate hop in order', () => {
  const chain = findCallChain('AHeroActor::BeginPlay', 'StepC', 10);
  assert.equal(chain.length, 3, `expected 3 hops (BeginPlay->StepA->StepB->StepC), got ${chain.length}`);
  assert.deepEqual(chain.map(s => s.calleeName), ['StepA', 'StepB', 'StepC']);
  assert.deepEqual(chain.map(s => s.depth), [1, 2, 3]);
});

test('searchSymbols handles C++ punctuation/FTS operators/destructors and filters kind in SQL', () => {
  const qualified = searchSymbols('AHeroActor::StepA', 20);
  assert.ok(qualified.some(s => s.name === 'StepA'));

  const dtor = searchSymbols('~AHeroActor', 20);
  assert.ok(dtor.some(s => s.name === '~AHeroActor'), 'destructor search must match ~AHeroActor');

  // FTS reserved operators and template punctuation must not throw
  assert.doesNotThrow(() => searchSymbols('NOT foo-bar <int>', 10));

  const classesOnly = searchSymbols('Hero', 1, 'class');
  assert.equal(classesOnly.length, 1);
  assert.equal(classesOnly[0].kind, 'class');
});

test('getFileDependencies resolves ../ includes and forward-slash/case-variant Windows paths', () => {
  const slashPath = heroPath.replace(/\\/g, '/');
  const deps = getFileDependencies(slashPath);
  assert.ok(deps.includes.some(i => i.includedPath === '../Base/BaseActor.h' && i.resolvedPath?.endsWith('BaseActor.h')));
  if (process.platform === 'win32') {
    const lowerDrive = heroPath[0].toLowerCase() + heroPath.slice(1);
    const deps2 = getFileDependencies(lowerDrive);
    assert.equal(deps2.includes.length, deps.includes.length);
  }
});

test('getBlueprintInterface distinguishes BlueprintType vs Blueprintable and classifies BlueprintAssignable as delegate', () => {
  const baseBp = getBlueprintInterface('ABaseActor');
  assert.equal(baseBp.isBlueprintType, true);
  assert.equal(baseBp.isBlueprintable, false, 'NotBlueprintable / BlueprintType-only must not set isBlueprintable');

  const heroBp = getBlueprintInterface('AHeroActor');
  assert.equal(heroBp.isBlueprintable, true);
  assert.ok(heroBp.delegates.some(d => d.symbolName === 'OnHeroDied'), 'BlueprintAssignable UPROPERTY must be classified as delegate');
  assert.ok(heroBp.properties.some(p => p.symbolName === 'MeshComp'), 'UPROPERTY after meta=(...) must be Blueprint-exposed');
});

test('isIndexablePath ignores empty exclude patterns like "**" and matches case-insensitively on Windows', () => {
  assert.equal(isIndexablePath(root, heroPath, false, { excludePatterns: ['**'] }), true);
  if (process.platform === 'win32') {
    assert.equal(isIndexablePath(root, heroPath, false, { includeDirs: ['source/hero'] }), true);
  }
});

test('closeDb resets cached prepared statements so reopening DB works without crash', () => {
  const beforeCount = getQueries().listCodebases.all().length;
  assert.ok(beforeCount >= 1);
  closeDb();
  db = getDb();
  const afterCount = getQueries().listCodebases.all().length;
  assert.equal(afterCount, beforeCount);
  assert.ok(searchCode('StepB', undefined, 10).length >= 1);
});
