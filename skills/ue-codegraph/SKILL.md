---
name: ue-codegraph
description: Use for Unreal Engine C++ codebase exploration - call graphs (who calls / callees / call chains), class structure, inheritance hierarchies, #include dependencies, UE macros (UCLASS/UPROPERTY/UFUNCTION), Blueprint-exposed symbols, and symbol/code searches. Query the ue-codegraph MCP server before brute-force grepping or reading whole files. Triggers - "call graph", "who calls", "class hierarchy", "UE macros", "BlueprintCallable", "include dependencies", "호출하는 곳", "호출 경로", "클래스 분석", "상속 계층", "코드그래프".
---

# UE C++ navigation: query the ue-codegraph MCP server first

Reading raw headers and grepping every caller across a large Unreal Engine project burns context and misses transitive `#include` and call links. Query the indexed SQLite code graph through **`ue-codegraph`** first, then read only the exact files and lines it points to.

## 1. Connect and check index

- MCP server name: **`ue-codegraph`**.
  - Claude Code: tools are prefixed `mcp__ue-codegraph__*` (load via `ToolSearch` if deferred).
  - Codex: tools are listed under the `ue-codegraph` MCP server.
  - Antigravity: registered in `~/.gemini/config/mcp_config.json` (`agy mcp list`) or installed as the `ue-codegraph` plugin. Call tools with `call_mcp_tool` (`ServerName="ue-codegraph"`).
- Always start by checking what is indexed with `get_index_status`.
  - If no codebase is registered yet (or the target module is missing), call `init_codebase` with the UE project's `Source/` (or project root with `include_dirs`) before running graph queries.
- Edits to `.h`/`.cpp` files are picked up automatically by the built-in file watcher when running; call `reindex_file` only if you know a file changed while the server was stopped.
- If the MCP server is missing or not working, run `tools/verify.ps1` from the `ue-codegraph-mcp` folder.

## 2. Tool reference (17 tools)

| Need | Tool | Notes |
|---|---|---|
| Register / index a UE directory | `init_codebase` | Supports `include_dirs`, `exclude_patterns`, `headers_only` |
| List indexed codebases and stats | `get_index_status` | Run first to verify codebase name/path and counts |
| Refresh specific files | `reindex_file` | Normally automatic via file watcher |
| Launch browser explorer | `open_viewer` | Returns local URL (`http://localhost:4177`) |
| Who calls a function | `find_callers` | Direct callers with file and line |
| What a function calls | `find_callees` | Ranked by same-file / paired-header / include closure |
| Shortest call path A to B | `find_call_chain` | Recursive CTE graph traversal |
| `#include` dependency graph | `get_file_dependencies` | Both `includes` and `includedBy` |
| Class methods, fields, bases, macros | `analyze_class` | Detailed single-class summary |
| Ancestors and descendants | `get_class_hierarchy` | Inheritance tree up and down |
| Search `UCLASS`/`UPROPERTY`/`UFUNCTION` | `find_ue_macros` | Filter by macro type and specifiers |
| Specifiers & `meta` for a symbol's macro | `get_macro_specifiers` | Detailed specifier inspection |
| All Blueprint-exposed symbols | `find_blueprint_exposed` | `BlueprintCallable`, `BlueprintReadWrite`, etc. |
| Full Blueprint interface of a class | `get_blueprint_interface` | BP functions, properties, events, delegates |
| Full-text symbol search | `search_symbols` | FTS5 across symbol names and signatures |
| Text pattern search across indexed code | `search_code` | Fast indexed code search |
| Cross-reference lookup | `find_references` | Where a class, function, or variable is used |

## 3. Workflow & pairing

- **C++ + Asset cross-checking**: Use `ue-codegraph` for C++ class structure, call chains, and `UPROPERTY`/`UFUNCTION` definitions; pair it with an editor MCP (such as `unreal-engine-live` / BlueprintInspector) when you need live Blueprint, DataAsset, StateTree, or Widget values that do not live in C++ source.
- Confirm exact signatures and implementation details by opening only the narrow line ranges returned by `ue-codegraph`.

## 4. Known limitations (fall back to grep/read when hit)

- **Very large headers (3000+ lines)**: `analyze_class` may pick up a forward declaration instead of the full class definition. Verify with targeted file read/grep.
- **`GENERATED_BODY()` inheritance**: When `GENERATED_BODY()` is the only hint or macros obscure the base list, verify with `grep 'class MyClass.*public'`.
- **Same-named methods (`Tick`, `BeginPlay`)**: Calls are ranked by include closure, but without full C++ type resolution `find_callees` can occasionally mix overloads; check the returned file path.
