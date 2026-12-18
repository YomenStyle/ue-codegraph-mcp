import Parser from 'tree-sitter';
import Cpp from 'tree-sitter-cpp';
import fs from 'fs';
import { logger } from '../utils/logger.js';

let _parser: Parser | null = null;

function getParser(): Parser {
  if (!_parser) {
    _parser = new Parser();
    _parser.setLanguage(Cpp as unknown as Parameters<Parser['setLanguage']>[0]);
  }
  return _parser;
}

export interface ParseResult {
  tree: Parser.Tree;
  source: string;       // preprocessed source (for AST)
  originalSource: string; // original source (for macro extraction)
}

const MIN_PARSE_BUFFER_SIZE = 32 * 1024;

const LINE_MACROS = [
  'UCLASS', 'USTRUCT', 'UENUM', 'UINTERFACE',
  'UPROPERTY', 'UFUNCTION',
  'GENERATED_BODY', 'GENERATED_UCLASS_BODY',
  'GENERATED_USTRUCT_BODY', 'GENERATED_IINTERFACE_BODY', 'GENERATED_UINTERFACE_BODY',
];

const INLINE_CALL_MACROS = new Set([
  'UMETA',
  'UE_DEPRECATED', 'UE_DEPRECATED_OVERRIDE', 'UE_DEPRECATED_FORGAME', 'UE_DEPRECATED_FORENGINE',
  'DEPRECATED',
  'UE_EXPERIMENTAL', 'UE_INTERNAL',
  'PURE_VIRTUAL',
]);

/**
 * Preprocess UE C++ source to help tree-sitter parse correctly.
 * Strips API export macros, GENERATED_BODY(), UE 5.x deprecation/experimental
 * attributes, and other UE-specific constructs that confuse the parser.
 */
function preprocessUESource(source: string): string {
  let result = source;

  // Remove *_API export macros (e.g., MYPROJECT_API, ENGINE_API, CORE_API, UE_API)
  result = result.replace(/\b[A-Z][A-Z0-9_]*_API\b/g, '');

  // Remove PRAGMA_DISABLE_* / PRAGMA_ENABLE_* warning wrappers
  result = result.replace(/\bPRAGMA_(?:DISABLE|ENABLE)_[A-Z0-9_]+\b/g, '');

  // Remove UE macro lines using string/comment-aware paren balancing
  for (const name of LINE_MACROS) {
    result = stripMatchingMacroLines(result, new RegExp(`^\\s*${name}\\s*\\(`));
  }

  // Remove DECLARE_*_DELEGATE_* and DECLARE_*_EVENT* macros (multi-line aware)
  result = stripMatchingMacroLines(result, /^\s*DECLARE_(?:DYNAMIC_)?(?:MULTICAST_)?(?:DELEGATE|EVENT)/);

  // Remove inline call macros (UMETA, UE_DEPRECATED*, UE_EXPERIMENTAL, PURE_VIRTUAL, etc.)
  result = stripInlineCallMacros(result, INLINE_CALL_MACROS);

  return result;
}

/**
 * Count net '(' minus ')' in a single line, ignoring string/char literals and comments
 * so unbalanced parentheses inside deprecation/tooltip strings cannot break line stripping.
 */
function countParenDelta(line: string): number {
  let delta = 0;
  let inStr = false;
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inStr) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) inStr = false;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') break;
    if (ch === '/' && line[i + 1] === '*') {
      const end = line.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = true;
      quote = ch;
      continue;
    }
    if (ch === '(') delta++;
    else if (ch === ')') delta--;
  }
  return delta;
}

function stripMatchingMacroLines(source: string, pattern: RegExp): string {
  const lines = source.split('\n');
  const result: string[] = [];
  let inMacro = false;
  let depth = 0;

  for (const line of lines) {
    if (inMacro) {
      depth += countParenDelta(line);
      result.push('');
      if (depth <= 0) inMacro = false;
    } else if (pattern.test(line)) {
      depth = countParenDelta(line);
      result.push('');
      if (depth > 0) inMacro = true;
    } else {
      result.push(line);
    }
  }

  return result.join('\n');
}

function isIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95;
}

/**
 * Strip inline call macros (e.g. UMETA(...), UE_DEPRECATED(...), PURE_VIRTUAL(...))
 * outside comments and string literals, preserving newlines and separating adjacent tokens.
 */
function stripInlineCallMacros(source: string, macroNames: Set<string>): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;
  let copyFrom = 0;

  while (i < len) {
    const ch = source[i];

    // Skip line comment
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      i = nl === -1 ? len : nl + 1;
      continue;
    }
    // Skip block comment
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    // Skip string or char literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < len) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === quote) { i++; break; }
        i++;
      }
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(source[i])) i++;
      const ident = source.slice(start, i);

      if (macroNames.has(ident)) {
        let j = i;
        while (j < len && (source[j] === ' ' || source[j] === '\t')) j++;
        if (j < len && source[j] === '(') {
          let depth = 0;
          let k = j;
          let newlines = 0;
          let matched = false;
          while (k < len) {
            const c = source[k];
            if (c === '\n') newlines++;
            if (c === '/' && source[k + 1] === '/') {
              const nl = source.indexOf('\n', k + 2);
              k = nl === -1 ? len : nl;
              continue;
            }
            if (c === '/' && source[k + 1] === '*') {
              const end = source.indexOf('*/', k + 2);
              if (end === -1) { k = len; break; }
              for (let m = k + 2; m < end; m++) if (source[m] === '\n') newlines++;
              k = end + 2;
              continue;
            }
            if (c === '"' || c === "'") {
              const q = c;
              k++;
              while (k < len) {
                if (source[k] === '\n') newlines++;
                if (source[k] === '\\') { if (source[k + 1] === '\n') newlines++; k += 2; continue; }
                if (source[k] === q) { k++; break; }
                k++;
              }
              continue;
            }
            if (c === '(') depth++;
            else if (c === ')') {
              depth--;
              if (depth === 0) {
                k++;
                matched = true;
                break;
              }
            }
            k++;
          }
          if (matched) {
            out.push(source.slice(copyFrom, start));
            out.push(newlines > 0 ? '\n'.repeat(newlines) : ' ');
            copyFrom = k;
            i = k;
            continue;
          }
        }
      }
      continue;
    }

    i++;
  }

  if (copyFrom === 0) return source;
  out.push(source.slice(copyFrom));
  return out.join('');
}

function parsePreprocessed(preprocessed: string): Parser.Tree {
  const parser = getParser();
  // node-tree-sitter 0.21.1 throws "Error: Invalid argument" when input exceeds
  // its default 32,768 UTF-16 unit buffer (partial_string Reference<String> bug).
  const bufferSize = Math.max(MIN_PARSE_BUFFER_SIZE, preprocessed.length + 1);
  return parser.parse(preprocessed, undefined, { bufferSize });
}

export function parseFile(
  filePath: string,
  onError?: (message: string) => void,
): ParseResult | null {
  try {
    const originalSource = fs.readFileSync(filePath, 'utf-8');
    const source = preprocessUESource(originalSource);
    const tree = parsePreprocessed(source);
    return { tree, source, originalSource };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn(`Failed to parse ${filePath}: ${err}`);
    onError?.(message);
    return null;
  }
}

export function parseSource(source: string): Parser.Tree {
  const preprocessed = preprocessUESource(source);
  return parsePreprocessed(preprocessed);
}

export { Parser };
