// Regression tests for large (>32KB) UE headers, UE 5.x macro preprocessing,
// forward declaration filtering, and parse error tracking.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { setConfig } from '../build/config.js';
import { getDb, closeDb } from '../build/db/database.js';
import { parseFile, parseSource } from '../build/indexer/parser.js';
import { extractSymbols } from '../build/indexer/symbol-extractor.js';
import { indexCodebase } from '../build/indexer/pipeline.js';
import { shutdownParsePool } from '../build/indexer/worker-pool.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ue-codegraph-parser-'));
const root = path.join(tmp, 'Source');
const write = (rel, text) => {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, 'utf8');
  return p;
};

let db;

before(() => {
  setConfig({ dbPath: path.join(tmp, 'index.db'), workers: 0 });
  db = getDb();
});

after(async () => {
  await shutdownParsePool();
  closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('parses and indexes headers larger than 32KB (tree-sitter 0.21.1 buffer limit)', async () => {
  // Exceeds node-tree-sitter's 32,768 UTF-16 unit default buffer, plus UTF-8 Korean comments.
  const methods = Array.from(
    { length: 1200 },
    (_, i) => `  // 한글 주석 ${i}\n  UFUNCTION(BlueprintCallable)\n  void Method_${i}(int32 ArgA, float ArgB);\n`,
  ).join('');
  const largeHeader = `UCLASS()\nclass ALargeActor : public AActor\n{\n  GENERATED_BODY()\npublic:\n${methods}};\n`;
  assert.ok(largeHeader.length > 65536, `expected >64KB, got ${largeHeader.length}`);

  const tree = parseSource(largeHeader);
  assert.equal(tree.rootNode.type, 'translation_unit');
  tree.delete?.();

  const filePath = write('LargeActor.h', largeHeader);
  const parsed = parseFile(filePath);
  assert.ok(parsed, 'parseFile must succeed on >32KB file');
  const syms = extractSymbols(parsed.tree, parsed.source);
  const cls = syms.find(s => s.name === 'ALargeActor' && s.kind === 'class');
  assert.ok(cls, 'ALargeActor class must be extracted');
  assert.equal(cls.children.length, 1200, 'all 1200 methods must be extracted');
  parsed.tree.delete?.();

  const r = await indexCodebase(root, 'large-test', 'project');
  assert.equal(r.failedFiles ?? 0, 0);
  const count = db.prepare(
    "SELECT COUNT(*) AS n FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.relative_path = 'LargeActor.h' AND s.kind = 'method'"
  ).get().n;
  assert.equal(count, 1200);
});

test('strips UE 5.x deprecation/experimental/interface macros without breaking enclosing class or line numbers', () => {
  const header = [
    '// UE 5.9 style header',
    'class AForwardOnly;',
    'struct FForwardStruct;',
    'enum class EForwardEnum : uint8;',
    '',
    'UINTERFACE(MinimalAPI)',
    'class UMyNavInterface : public UInterface',
    '{',
    '  GENERATED_UINTERFACE_BODY()',
    '};',
    '',
    'class IMyNavInterface',
    '{',
    '  GENERATED_IINTERFACE_BODY()',
    'public:',
    '  virtual FVector GetNavLocation() const PURE_VIRTUAL(IMyNavInterface::GetNavLocation, return FVector::ZeroVector;);',
    '};',
    '',
    'UCLASS(MinimalAPI)',
    'class UE_DEPRECATED(5.8, "Use UNewWorld instead") ULegacyWorld : public UObject',
    '{',
    '  GENERATED_UCLASS_BODY()',
    'public:',
    '  UE_DEPRECATED(5.6, "Please use GetLineBatcher(UWorld::ELineBatcherType::World")',
    '  void OldUnbalancedStringParen();',
    '',
    '  UE_DEPRECATED_OVERRIDE(5.8, "Replaced")',
    '  virtual void LegacyOverride() override;',
    '',
    '  UE_EXPERIMENTAL(5.8, "Experimental API")',
    '  void ExperimentalCall();',
    '',
    '  using FDeprecatedAlias UE_DEPRECATED(5.5, "Deprecated alias") = int32;',
    '',
    '  void KeepAfterMacros() { PRAGMA_DISABLE_DEPRECATION_WARNINGS OldUnbalancedStringParen(); PRAGMA_ENABLE_DEPRECATION_WARNINGS }',
    '};',
    '',
    'class AEmptyDef {};',
    '',
  ].join('\n');

  const filePath = write('UE59Style.h', header);
  const parsed = parseFile(filePath);
  assert.ok(parsed);
  const syms = extractSymbols(parsed.tree, parsed.source);
  parsed.tree.delete?.();

  // Forward declarations must not be registered as class/struct/enum definitions.
  assert.equal(syms.find(s => s.name === 'AForwardOnly'), undefined, 'forward class must be skipped');
  assert.equal(syms.find(s => s.name === 'FForwardStruct'), undefined, 'forward struct must be skipped');
  assert.equal(syms.find(s => s.name === 'EForwardEnum'), undefined, 'forward enum must be skipped');

  // Empty class definition must still be registered.
  assert.ok(syms.find(s => s.name === 'AEmptyDef' && s.kind === 'class'), 'empty class definition must be kept');

  const navIface = syms.find(s => s.name === 'IMyNavInterface' && s.kind === 'class');
  assert.ok(navIface, 'IMyNavInterface must be extracted');
  assert.ok(navIface.children.some(m => m.name === 'GetNavLocation'), 'PURE_VIRTUAL method must be extracted');

  const world = syms.find(s => s.name === 'ULegacyWorld' && s.kind === 'class');
  assert.ok(world, 'ULegacyWorld must be extracted despite inline/unbalanced-string UE_DEPRECATED');
  const methodNames = new Set(world.children.map(m => m.name));
  assert.ok(methodNames.has('OldUnbalancedStringParen'), 'method after unbalanced paren in string must survive');
  assert.ok(methodNames.has('LegacyOverride'), 'method after UE_DEPRECATED_OVERRIDE must survive');
  assert.ok(methodNames.has('ExperimentalCall'), 'method after UE_EXPERIMENTAL must survive');

  const keep = world.children.find(m => m.name === 'KeepAfterMacros');
  assert.ok(keep, 'KeepAfterMacros must be extracted');
  assert.equal(keep.lineStart, 35, 'line numbers must stay aligned after preprocessing');
});

test('records parse_error column on files table and keeps it NULL on successful index', () => {
  const cols = db.pragma('table_info(files)').map(c => c.name);
  assert.ok(cols.includes('parse_error'), 'files table must have parse_error column');
  const row = db.prepare("SELECT parse_error FROM files WHERE relative_path = 'LargeActor.h'").get();
  assert.equal(row?.parse_error, null);
});
