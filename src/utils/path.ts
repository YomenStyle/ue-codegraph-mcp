import path from 'path';

export const IS_WIN = process.platform === 'win32';

/** Resolve a path and normalize Windows drive letters to uppercase (`c:\` -> `C:\`). */
export function normalizePath(p: string): string {
  const resolved = path.resolve(p);
  if (IS_WIN && /^[a-z]:/.test(resolved)) {
    return resolved[0].toUpperCase() + resolved.slice(1);
  }
  return resolved;
}

/** Canonical map/comparison key (case-insensitive on Windows). */
export function pathKey(p: string): string {
  const norm = normalizePath(p);
  return IS_WIN ? norm.toLowerCase() : norm;
}
