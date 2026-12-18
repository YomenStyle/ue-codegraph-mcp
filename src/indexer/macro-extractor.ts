import { UEMacro, UEMacroType } from '../ue/macro-types.js';
import { parseSpecifiers } from '../ue/macro-parser.js';

const STANDARD_MACROS = new Set<UEMacroType>([
  'UCLASS', 'USTRUCT', 'UENUM', 'UPROPERTY', 'UFUNCTION', 'UINTERFACE',
  'GENERATED_BODY', 'GENERATED_UCLASS_BODY',
]);

function classifyDelegate(name: string): UEMacroType {
  if (name.includes('DYNAMIC_MULTICAST')) return 'DECLARE_DYNAMIC_MULTICAST_DELEGATE';
  if (name.includes('DYNAMIC_DELEGATE') || name.includes('DYNAMIC')) return 'DECLARE_DYNAMIC_DELEGATE';
  if (name.includes('MULTICAST')) return 'DECLARE_MULTICAST_DELEGATE';
  if (name.includes('DELEGATE')) return 'DECLARE_DELEGATE';
  if (name.includes('EVENT')) return 'DECLARE_EVENT';
  return 'OTHER';
}

const DELEGATE_NAME_RE = /^DECLARE_(?:DYNAMIC_(?:MULTICAST_)?)?(?:DELEGATE|EVENT|MULTICAST_DELEGATE)[A-Za-z_]*$/;

/**
 * Find the matching closing ')' index for the '(' at `openIdx`, skipping string/char literals and comments.
 * Returns -1 if unmatched.
 */
function findMatchingParen(source: string, openIdx: number): number {
  const len = source.length;
  let depth = 0;
  let i = openIdx;
  while (i < len) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      i = nl === -1 ? len : nl + 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < len) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === q) { i++; break; }
        i++;
      }
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

/**
 * Extract UE macros (single-line, multi-line, nested parens like meta=(...), and delegates)
 * using a comment/string-aware balanced-parenthesis scanner.
 */
export function extractMacros(source: string): UEMacro[] {
  const macros: UEMacro[] = [];
  const len = source.length;
  let lineNumber = 1;
  let atLineStart = true;
  let i = 0;

  while (i < len) {
    const ch = source[i];

    if (ch === '\n') {
      lineNumber++;
      atLineStart = true;
      i++;
      continue;
    }

    // Skip block comments while tracking line numbers
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? len : end + 2;
      for (let k = i + 2; k < stop; k++) if (source[k] === '\n') lineNumber++;
      i = stop;
      atLineStart = false;
      continue;
    }

    // Skip line comments
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      i = nl === -1 ? len : nl;
      atLineStart = false;
      continue;
    }

    // Skip leading horizontal whitespace on a line
    if (atLineStart && (ch === ' ' || ch === '\t' || ch === '\r')) {
      i++;
      continue;
    }

    if (atLineStart && ((ch >= 'A' && ch <= 'Z') || ch === '_')) {
      const start = i;
      while (i < len && ((source[i] >= 'A' && source[i] <= 'Z') || (source[i] >= 'a' && source[i] <= 'z') || (source[i] >= '0' && source[i] <= '9') || source[i] === '_')) {
        i++;
      }
      const ident = source.slice(start, i);
      const isStandard = STANDARD_MACROS.has(ident as UEMacroType);
      const isDelegate = !isStandard && DELEGATE_NAME_RE.test(ident);

      if (isStandard || isDelegate) {
        let openIdx = i;
        while (openIdx < len && (source[openIdx] === ' ' || source[openIdx] === '\t')) openIdx++;
        if (openIdx < len && source[openIdx] === '(') {
          const closeIdx = findMatchingParen(source, openIdx);
          if (closeIdx !== -1) {
            const rawText = source.slice(start, closeIdx + 1).replace(/\s+/g, ' ').trim().substring(0, 500);
            const specContent = source.slice(openIdx + 1, closeIdx);
            const macroType: UEMacroType = isStandard ? (ident as UEMacroType) : classifyDelegate(ident);
            const skipSpecs = isDelegate || macroType === 'GENERATED_BODY' || macroType === 'GENERATED_UCLASS_BODY';
            const { specifiers, metaSpecifiers } = skipSpecs
              ? { specifiers: [], metaSpecifiers: [] }
              : parseSpecifiers(specContent);

            macros.push({
              macroType,
              lineNumber,
              rawText,
              specifiers,
              metaSpecifiers,
            });

            for (let k = i; k <= closeIdx; k++) if (source[k] === '\n') lineNumber++;
            i = closeIdx + 1;
            atLineStart = false;
            continue;
          }
        }
      }
      atLineStart = false;
      continue;
    }

    atLineStart = false;
    i++;
  }

  return macros;
}
