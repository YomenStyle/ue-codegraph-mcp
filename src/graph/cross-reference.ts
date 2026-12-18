import { getDb } from '../db/database.js';

export interface ReferenceInfo {
  symbolName: string;
  filePath: string;
  lineNumber: number;
  columnNumber: number;
  context: string;
  kind: string | null;
}

export interface SymbolSearchResult {
  name: string;
  qualifiedName: string | null;
  kind: string;
  filePath: string;
  lineNumber: number;
  signature: string | null;
  rank: number;
}

export function findReferences(symbolName: string, maxResults = 50): ReferenceInfo[] {
  const db = getDb();
  return db.prepare(`
    SELECT
      r.symbol_name as symbolName,
      f.absolute_path as filePath,
      r.line_number as lineNumber,
      r.column_number as columnNumber,
      r.context,
      s.kind
    FROM references_table r
    JOIN files f ON r.file_id = f.id
    LEFT JOIN symbols s ON r.symbol_id = s.id
    WHERE r.symbol_name = @name
       OR r.symbol_id IN (SELECT id FROM symbols WHERE name = @name)
    ORDER BY f.absolute_path, r.line_number
    LIMIT @limit
  `).all({ name: symbolName, limit: maxResults }) as ReferenceInfo[];
}

export function searchSymbols(query: string, maxResults = 50, kind?: string): SymbolSearchResult[] {
  const db = getDb();
  const kindFilter = kind ? 'AND s.kind = @kind' : '';
  let results: SymbolSearchResult[] = [];

  // Destructor queries (`~AActor`) cannot match FTS unicode61 tokens (which strip `~`), so go straight to LIKE.
  const ftsQuery = query.includes('~') ? null : sanitizeFtsQuery(query);
  if (ftsQuery) {
    try {
      results = db.prepare(`
        SELECT s.name, s.qualified_name as qualifiedName, s.kind,
               f.absolute_path as filePath, s.line_start as lineNumber,
               s.signature, rank
        FROM symbols_fts fts
        JOIN symbols s ON s.id = fts.rowid
        JOIN files f ON s.file_id = f.id
        WHERE symbols_fts MATCH @query ${kindFilter}
        ORDER BY rank
        LIMIT @limit
      `).all({ query: ftsQuery, kind: kind ?? null, limit: maxResults }) as SymbolSearchResult[];
    } catch {
      // FTS query error - fall through to LIKE
    }
  }

  // Fallback to LIKE for substring / destructor matching if FTS returned nothing
  if (results.length === 0) {
    results = db.prepare(`
      SELECT s.name, s.qualified_name as qualifiedName, s.kind,
             f.absolute_path as filePath, s.line_start as lineNumber,
             s.signature, 0 as rank
      FROM symbols s
      JOIN files f ON s.file_id = f.id
      WHERE (s.name LIKE @pattern OR s.qualified_name LIKE @pattern) ${kindFilter}
      ORDER BY s.name
      LIMIT @limit
    `).all({ pattern: `%${query}%`, kind: kind ?? null, limit: maxResults }) as SymbolSearchResult[];
  }

  return results;
}

export function searchCode(pattern: string, codebaseId?: number | null, maxResults = 50): Array<{
  filePath: string;
  lineNumber: number;
  lineContent: string;
}> {
  const db = getDb();
  const results: Array<{ filePath: string; lineNumber: number; lineContent: string }> = [];

  // Query each codebase in project-first order and stop as soon as maxResults is met.
  // This avoids an ORDER BY full-table sort across 800k+ engine symbols when project already has enough hits.
  const codebaseIds: number[] = codebaseId != null
    ? [codebaseId]
    : (db.prepare(`SELECT id FROM codebases ORDER BY CASE WHEN type = 'project' THEN 0 ELSE 1 END, id`).all() as Array<{ id: number }>).map(r => r.id);

  const symStmt = db.prepare(`
    SELECT f.absolute_path as filePath, s.line_start as lineNumber,
           SUBSTR(s.raw_text, 1, 200) as lineContent
    FROM symbols s
    JOIN files f ON s.file_id = f.id
    WHERE f.codebase_id = @codebaseId
      AND s.raw_text LIKE @pattern
    LIMIT @limit
  `);

  const refStmt = db.prepare(`
    SELECT f.absolute_path as filePath, r.line_number as lineNumber,
           r.context as lineContent
    FROM references_table r
    JOIN files f ON r.file_id = f.id
    WHERE f.codebase_id = @codebaseId
      AND r.context LIKE @pattern
    LIMIT @limit
  `);

  const likePattern = `%${pattern}%`;
  for (const cbId of codebaseIds) {
    if (results.length >= maxResults) break;
    const symHits = symStmt.all({
      codebaseId: cbId,
      pattern: likePattern,
      limit: maxResults - results.length,
    }) as Array<{ filePath: string; lineNumber: number; lineContent: string }>;
    results.push(...symHits);

    if (results.length >= maxResults) break;
    const refHits = refStmt.all({
      codebaseId: cbId,
      pattern: likePattern,
      limit: maxResults - results.length,
    }) as Array<{ filePath: string; lineNumber: number; lineContent: string }>;
    results.push(...refHits);
  }

  return results;
}

function sanitizeFtsQuery(query: string): string | null {
  // Split on non-identifier punctuation (`::`, `<`, `>`, `-`, etc.) and double-quote each token
  // so FTS5 operators (NOT, OR, AND, -, ^, *) never trigger syntax errors.
  const tokens = query.split(/[^A-Za-z0-9_]+/).filter(t => t.length > 0);
  if (tokens.length === 0) return null;
  return tokens.map(t => `"${t}"*`).join(' ');
}
