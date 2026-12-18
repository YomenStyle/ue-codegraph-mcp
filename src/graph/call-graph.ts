import { getDb } from '../db/database.js';

export interface CallerInfo {
  callerName: string;
  callerSymbolId: number | null;
  filePath: string;
  lineNumber: number;
}

export interface CalleeInfo {
  calleeName: string;
  calleeSymbolId: number | null;
  filePath: string;
  lineNumber: number;
}

export interface CallChainStep {
  depth: number;
  callerName: string;
  calleeName: string;
  filePath: string;
  lineNumber: number;
}

export function findCallers(functionName: string, maxResults = 50): CallerInfo[] {
  const db = getDb();
  return db.prepare(`
    SELECT
      COALESCE(cs.name, c.caller_name) as callerName,
      c.caller_symbol_id as callerSymbolId,
      f.absolute_path as filePath,
      c.line_number as lineNumber
    FROM calls c
    JOIN files f ON c.file_id = f.id
    LEFT JOIN symbols cs ON c.caller_symbol_id = cs.id
    WHERE c.callee_name = @name
       OR c.callee_symbol_id IN (SELECT id FROM symbols WHERE name = @name OR qualified_name = @name)
    ORDER BY f.absolute_path, c.line_number
    LIMIT @limit
  `).all({ name: functionName, limit: maxResults }) as CallerInfo[];
}

export function findCallees(functionName: string, maxResults = 50): CalleeInfo[] {
  const db = getDb();
  return db.prepare(`
    SELECT
      c.callee_name as calleeName,
      c.callee_symbol_id as calleeSymbolId,
      f.absolute_path as filePath,
      c.line_number as lineNumber
    FROM calls c
    JOIN files f ON c.file_id = f.id
    WHERE c.caller_name = @name
       OR c.caller_symbol_id IN (SELECT id FROM symbols WHERE name = @name OR qualified_name = @name)
    ORDER BY c.line_number
    LIMIT @limit
  `).all({ name: functionName, limit: maxResults }) as CalleeInfo[];
}

export function findCallChain(
  fromFunction: string,
  toFunction: string,
  maxDepth = 10,
): CallChainStep[] {
  const db = getDb();

  // Single recursive CTE carrying the full hop trail as a JSON array so every intermediate step is returned.
  const row = db.prepare(`
    WITH RECURSIVE call_chain(depth, callee_name, callee_id, hops, visited) AS (
      SELECT
        1,
        c.callee_name,
        c.callee_symbol_id,
        json_array(json_object(
          'depth', 1,
          'callerName', COALESCE(cs.qualified_name, cs.name, c.caller_name),
          'calleeName', c.callee_name,
          'filePath', f.absolute_path,
          'lineNumber', c.line_number
        )),
        '|' || COALESCE(cs.name, c.caller_name) || '|' || c.callee_name || '|'
      FROM calls c
      JOIN files f ON c.file_id = f.id
      LEFT JOIN symbols cs ON c.caller_symbol_id = cs.id
      WHERE c.caller_name = @fromFunc
         OR cs.name = @fromFunc
         OR cs.qualified_name = @fromFunc

      UNION ALL

      SELECT
        cc.depth + 1,
        c.callee_name,
        c.callee_symbol_id,
        json_insert(cc.hops, '$[#]', json_object(
          'depth', cc.depth + 1,
          'callerName', cc.callee_name,
          'calleeName', c.callee_name,
          'filePath', f.absolute_path,
          'lineNumber', c.line_number
        )),
        cc.visited || c.callee_name || '|'
      FROM call_chain cc
      JOIN calls c ON (
        (cc.callee_id IS NOT NULL AND c.caller_symbol_id = cc.callee_id)
        OR c.caller_name = cc.callee_name
        OR c.caller_symbol_id IN (SELECT id FROM symbols WHERE name = cc.callee_name OR qualified_name = cc.callee_name)
      )
      JOIN files f ON c.file_id = f.id
      WHERE cc.depth < @maxDepth
        AND cc.callee_name != @toFunc
        AND instr(cc.visited, '|' || c.callee_name || '|') = 0
    )
    SELECT hops
    FROM call_chain
    WHERE callee_name = @toFunc
       OR callee_id IN (SELECT id FROM symbols WHERE name = @toFunc OR qualified_name = @toFunc)
    ORDER BY depth
    LIMIT 1
  `).get({
    fromFunc: fromFunction,
    toFunc: toFunction,
    maxDepth,
  }) as { hops: string } | undefined;

  if (!row) return [];
  try {
    return JSON.parse(row.hops) as CallChainStep[];
  } catch {
    return [];
  }
}
