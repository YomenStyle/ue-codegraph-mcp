import { getDb } from '../db/database.js';

export interface ClassHierarchyNode {
  name: string;
  symbolId: number | null;
  filePath: string | null;
  lineNumber: number | null;
  access: string | null;
  depth: number;
}

export type HierarchyDirection = 'ancestors' | 'descendants' | 'both';

const MAX_HIERARCHY_ROWS = 500;

export function getClassHierarchy(
  className: string,
  direction: HierarchyDirection = 'both',
  maxDepth = 20,
  codebaseId?: number | null,
): { ancestors: ClassHierarchyNode[]; descendants: ClassHierarchyNode[] } {
  const ancestors: ClassHierarchyNode[] = [];
  const descendants: ClassHierarchyNode[] = [];
  const cb = codebaseId ?? null;

  if (direction === 'ancestors' || direction === 'both') {
    ancestors.push(...findAncestors(className, maxDepth, cb));
  }

  if (direction === 'descendants' || direction === 'both') {
    descendants.push(...findDescendants(className, maxDepth, cb));
  }

  return { ancestors, descendants };
}

function dedupeNodes(rows: ClassHierarchyNode[]): ClassHierarchyNode[] {
  const seen = new Set<string>();
  const out: ClassHierarchyNode[] = [];
  for (const r of rows) {
    const key = r.symbolId !== null ? `id:${r.symbolId}` : `name:${r.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

function findAncestors(className: string, maxDepth: number, cb: number | null): ClassHierarchyNode[] {
  const db = getDb();
  const rows = db.prepare(`
    WITH RECURSIVE ancestor_chain(depth, name, symbol_id, file_path, line_number, access, visited) AS (
      SELECT
        1,
        i.parent_name,
        i.parent_symbol_id,
        pf.absolute_path,
        ps.line_start,
        i.access,
        '|' || @className || '|' || i.parent_name || '|'
      FROM inheritance i
      JOIN symbols cs ON i.child_symbol_id = cs.id
      JOIN files cf ON cs.file_id = cf.id
      LEFT JOIN symbols ps ON i.parent_symbol_id = ps.id
      LEFT JOIN files pf ON ps.file_id = pf.id
      WHERE (@cb IS NULL OR cf.codebase_id = @cb)
        AND (i.child_name = @className OR cs.name = @className)

      UNION ALL

      SELECT
        ac.depth + 1,
        i.parent_name,
        i.parent_symbol_id,
        pf.absolute_path,
        ps.line_start,
        i.access,
        ac.visited || i.parent_name || '|'
      FROM ancestor_chain ac
      JOIN inheritance i ON (
        (ac.symbol_id IS NOT NULL AND i.child_symbol_id = ac.symbol_id)
        OR (ac.symbol_id IS NULL AND i.child_name = ac.name)
      )
      JOIN symbols cs ON i.child_symbol_id = cs.id
      JOIN files cf ON cs.file_id = cf.id
      LEFT JOIN symbols ps ON i.parent_symbol_id = ps.id
      LEFT JOIN files pf ON ps.file_id = pf.id
      WHERE ac.depth < @maxDepth
        AND (@cb IS NULL OR cf.codebase_id = @cb)
        AND instr(ac.visited, '|' || i.parent_name || '|') = 0
    )
    SELECT depth, name, symbol_id as symbolId, file_path as filePath,
           line_number as lineNumber, access
    FROM ancestor_chain
    ORDER BY depth
    LIMIT ${MAX_HIERARCHY_ROWS}
  `).all({ className, maxDepth, cb }) as ClassHierarchyNode[];
  return dedupeNodes(rows);
}

function findDescendants(className: string, maxDepth: number, cb: number | null): ClassHierarchyNode[] {
  const db = getDb();
  const rows = db.prepare(`
    WITH RECURSIVE descendant_chain(depth, name, symbol_id, file_path, line_number, access, visited) AS (
      SELECT
        1,
        COALESCE(cs.name, i.child_name),
        i.child_symbol_id,
        cf.absolute_path,
        cs.line_start,
        i.access,
        '|' || @className || '|' || COALESCE(cs.name, i.child_name) || '|'
      FROM inheritance i
      JOIN symbols cs ON i.child_symbol_id = cs.id
      JOIN files cf ON cs.file_id = cf.id
      WHERE (@cb IS NULL OR cf.codebase_id = @cb)
        AND (i.parent_name = @className OR i.parent_symbol_id IN (SELECT id FROM symbols WHERE name = @className))

      UNION ALL

      SELECT
        dc.depth + 1,
        COALESCE(cs.name, i.child_name),
        i.child_symbol_id,
        cf.absolute_path,
        cs.line_start,
        i.access,
        dc.visited || COALESCE(cs.name, i.child_name) || '|'
      FROM descendant_chain dc
      JOIN inheritance i ON (
        (dc.symbol_id IS NOT NULL AND i.parent_symbol_id = dc.symbol_id)
        OR i.parent_name = dc.name
      )
      JOIN symbols cs ON i.child_symbol_id = cs.id
      JOIN files cf ON cs.file_id = cf.id
      WHERE dc.depth < @maxDepth
        AND (@cb IS NULL OR cf.codebase_id = @cb)
        AND instr(dc.visited, '|' || COALESCE(cs.name, i.child_name) || '|') = 0
    )
    SELECT depth, name, symbol_id as symbolId, file_path as filePath,
           line_number as lineNumber, access
    FROM descendant_chain
    ORDER BY depth
    LIMIT ${MAX_HIERARCHY_ROWS}
  `).all({ className, maxDepth, cb }) as ClassHierarchyNode[];
  return dedupeNodes(rows);
}
