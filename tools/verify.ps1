<#
.SYNOPSIS
  Check that ue-codegraph-mcp, its stdio MCP handshake, agent registrations, and skills are ready (read-only).

.DESCRIPTION
  Prints a PASS / WARN / FAIL / SKIP table and exits 1 if any check FAILs.
  Starts `node build/index.js` briefly over stdio to verify `initialize` + `tools/list` (expects 17 tools).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\verify.ps1
  powershell -ExecutionPolicy Bypass -File tools\verify.ps1 -ProjectDir "C:\UEProjects\MyGame"
#>
[CmdletBinding()]
param(
  [string]$ProjectDir = '',
  [string]$ServerName = 'ue-codegraph',
  [string]$ClaudeHome = '',
  [string]$CodexHome = '',
  [string]$AntigravityHome = '',
  [int]$Timeout = 10000
)

$ErrorActionPreference = 'Continue'
$Repo        = Split-Path -Parent $PSScriptRoot
$ServerEntry = Join-Path $Repo 'build\index.js'
$SkillName   = 'ue-codegraph'
$SkillSrc    = Join-Path $Repo "skills\$SkillName\SKILL.md"
$PluginJson  = Join-Path $Repo 'plugin.json'
$McpJson     = Join-Path $Repo 'mcp_config.json'
if (-not $ClaudeHome)      { $ClaudeHome      = Join-Path $env:USERPROFILE '.claude' }
if (-not $CodexHome)       { $CodexHome       = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' } }
if (-not $AntigravityHome) { $AntigravityHome = Join-Path $env:USERPROFILE '.gemini\config' }

$rows = New-Object System.Collections.ArrayList
function Add-Row($status, $name, $detail) { [void]$rows.Add([pscustomobject]@{ Status = $status; Check = $name; Detail = $detail }) }

# 1. Node.js (even >= 20)
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Add-Row 'FAIL' 'Node.js (even >= 20)' 'node not on PATH'
} else {
  $v = (cmd /c "node --version 2>&1").Trim()
  if ($v -match '^v(\d+)\.') {
    $maj = [int]$Matches[1]
    if ($maj -lt 20) { Add-Row 'FAIL' 'Node.js (even >= 20)' "found '$v' (need >= 20)" }
    elseif (($maj % 2) -ne 0) { Add-Row 'WARN' 'Node.js (even >= 20)' "found odd release '$v' (tree-sitter prefers even LTS 20/22/24)" }
    else { Add-Row 'PASS' 'Node.js (even >= 20)' $v }
  } else {
    Add-Row 'FAIL' 'Node.js (even >= 20)' "unrecognized version '$v'"
  }
}

# 2. Repo files
$required = @($ServerEntry, $SkillSrc, $PluginJson, $McpJson)
$missing = $required | Where-Object { -not (Test-Path -LiteralPath $_) }
if ($missing) {
  Add-Row 'FAIL' 'Repo files (build/index.js, SKILL.md, plugin.json, mcp_config.json)' ("missing: " + ($missing -join ', '))
} else {
  Add-Row 'PASS' 'Repo files (build/index.js, SKILL.md, plugin.json, mcp_config.json)' $Repo
}

# 3. MCP server stdio handshake
if ($nodeCmd -and (Test-Path -LiteralPath $ServerEntry)) {
  $probeJs = @'
const { spawn } = require('child_process');
const entry = process.argv[2];
const timeoutMs = Number(process.argv[3] || 10000);
const child = spawn(process.execPath, [entry], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, UE_CODEGRAPH_WATCH: '0' }
});
child.stderr.resume();
let buf = '';
let done = false;
const finish = (code, msg) => {
  if (done) return;
  done = true;
  clearTimeout(timer);
  try { child.kill(); } catch {}
  console.log(msg);
  process.exit(code);
};
const timer = setTimeout(() => finish(1, 'timeout waiting for tools/list'), timeoutMs);
child.on('error', (err) => finish(1, 'spawn error: ' + err.message));
child.on('exit', (code) => { if (!done) finish(1, 'server exited early with code ' + code); });
child.stdout.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  const lines = buf.split(/\r?\n/);
  buf = lines.pop() || '';
  for (const line of lines) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { finish(1, 'non-JSON on stdout: ' + line.slice(0, 120)); return; }
    if (msg.id === 1 && msg.result) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    } else if (msg.id === 2 && msg.result && Array.isArray(msg.result.tools)) {
      finish(0, String(msg.result.tools.length));
    } else if (msg.error) {
      finish(1, 'JSON-RPC error: ' + (msg.error.message || JSON.stringify(msg.error)));
    }
  }
});
child.stdin.write(JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'verify-probe', version: '1.0.0' } }
}) + '\n');
'@
  $probeFile = Join-Path $env:TEMP ("uecg-probe-{0}.cjs" -f [guid]::NewGuid().ToString('N'))
  try {
    [IO.File]::WriteAllText($probeFile, $probeJs, (New-Object System.Text.UTF8Encoding($false)))
    $out = (& node $probeFile $ServerEntry $Timeout 2>&1 | Select-Object -Last 1)
    if ($LASTEXITCODE -eq 0) {
      Add-Row 'PASS' 'MCP server stdio handshake' "$out tools"
    } else {
      Add-Row 'FAIL' 'MCP server stdio handshake' "$out"
    }
  } finally {
    if (Test-Path -LiteralPath $probeFile) { Remove-Item -LiteralPath $probeFile -Force -ErrorAction SilentlyContinue }
  }
} else {
  Add-Row 'SKIP' 'MCP server stdio handshake' 'node or build/index.js unavailable'
}

# 4. ue-graph CLI on PATH (required for `agy plugin install` mcp_config.json)
$ueGraphCmd = Get-Command ue-graph -ErrorAction SilentlyContinue
if ($ueGraphCmd) {
  Add-Row 'PASS' 'ue-graph CLI on PATH' $ueGraphCmd.Source
} else {
  Add-Row 'WARN' 'ue-graph CLI on PATH' 'not found (run `npm link` if installing as an Antigravity plugin)'
}

# 5. MCP registration
$claudeCmd = Get-Command claude -ErrorAction SilentlyContinue
if ($claudeCmd) {
  Push-Location $env:TEMP
  $out = (cmd /c "claude mcp get $ServerName 2>&1") | Out-String
  $okc = ($LASTEXITCODE -eq 0)
  Pop-Location
  if ($okc) {
    $a = ''; if ($out -match '(?m)^\s*Args:\s*(.+?)\s*$') { $a = $Matches[1] }
    if ($a -ieq $ServerEntry) { Add-Row 'PASS' 'Claude Code MCP registration' "'$ServerName' -> this server" }
    else { Add-Row 'WARN' 'Claude Code MCP registration' "'$ServerName' points to '$a' (re-run install-agent.ps1 -Force)" }
  } else {
    Add-Row 'WARN' 'Claude Code MCP registration' "'$ServerName' not registered (run tools\install-agent.ps1)"
  }
} else {
  Add-Row 'SKIP' 'Claude Code MCP registration' 'claude CLI not found'
}

$cfg = Join-Path $CodexHome 'config.toml'
if (Test-Path -LiteralPath $cfg) {
  $t = Get-Content -Raw -LiteralPath $cfg -Encoding UTF8
  $m = [regex]::Match($t, "(?ms)^\[mcp_servers\.$([regex]::Escape($ServerName))\][ \t]*\r?\n(?<b>.*?)(?=^\[|\z)")
  if ($m.Success -and $m.Groups['b'].Value.Contains($ServerEntry)) { Add-Row 'PASS' 'Codex MCP registration' "[mcp_servers.$ServerName] -> this server" }
  elseif ($m.Success) { Add-Row 'WARN' 'Codex MCP registration' "[mcp_servers.$ServerName] points elsewhere (install-agent.ps1 -Force)" }
  else { Add-Row 'WARN' 'Codex MCP registration' "no [mcp_servers.$ServerName] in $cfg (run install-agent.ps1)" }
} else {
  Add-Row 'SKIP' 'Codex MCP registration' "no $cfg"
}

$agyCmd = Get-Command agy -ErrorAction SilentlyContinue
$agyCfg = Join-Path $AntigravityHome 'mcp_config.json'
if (Test-Path -LiteralPath $agyCfg) {
  try {
    $ac = Get-Content -Raw -LiteralPath $agyCfg -Encoding UTF8 | ConvertFrom-Json
    $ae = $null
    if ($ac -and $ac.PSObject.Properties['mcpServers'] -and $ac.mcpServers -and $ac.mcpServers.PSObject.Properties[$ServerName]) {
      $ae = $ac.mcpServers.PSObject.Properties[$ServerName].Value
    }
    $isNodeMatch = $ae -and ($ae.command -ieq 'node') -and ($ae.args -and (@($ae.args) | Where-Object { $_ -ieq $ServerEntry }).Count -gt 0)
    $isCliMatch  = $ae -and ($ae.command -ieq 'ue-graph') -and ($ae.args -and (@($ae.args) | Where-Object { $_ -ieq 'serve' }).Count -gt 0)
    if ($isNodeMatch) { Add-Row 'PASS' 'Antigravity MCP registration' "'$ServerName' -> this server" }
    elseif ($isCliMatch) { Add-Row 'PASS' 'Antigravity MCP registration' "'$ServerName' -> ue-graph serve" }
    elseif ($ae) {
      $aa = if ($ae.args) { $ae.args -join ' ' } else { '' }
      Add-Row 'WARN' 'Antigravity MCP registration' "'$ServerName' points to '$($ae.command) $aa' (install-agent.ps1 -Force)"
    } else {
      Add-Row 'WARN' 'Antigravity MCP registration' "no '$ServerName' in $agyCfg (run tools\install-agent.ps1)"
    }
  } catch {
    Add-Row 'WARN' 'Antigravity MCP registration' "could not parse $agyCfg"
  }
} elseif ($agyCmd -or (Test-Path -LiteralPath $AntigravityHome)) {
  Add-Row 'WARN' 'Antigravity MCP registration' "no $agyCfg (run tools\install-agent.ps1)"
} else {
  Add-Row 'SKIP' 'Antigravity MCP registration' 'Antigravity not detected'
}

# 6. Skills
$projRoot = ''
if ($ProjectDir -and (Test-Path -LiteralPath $ProjectDir)) {
  $p = (Resolve-Path -LiteralPath $ProjectDir).Path
  $projRoot = if ((Get-Item -LiteralPath $p).PSIsContainer) { $p } else { Split-Path -Parent $p }
}
function Skill-Status($dir) {
  $f = Join-Path $dir "$SkillName\SKILL.md"
  if (-not (Test-Path -LiteralPath $f)) { return $null }
  if ((Test-Path -LiteralPath $SkillSrc) -and ((Get-FileHash -LiteralPath $f).Hash -ne (Get-FileHash -LiteralPath $SkillSrc).Hash)) { return 'differs from the repo copy' }
  return 'ok'
}

$cs = Skill-Status (Join-Path $ClaudeHome 'skills')
$cp = $null; if ($projRoot) { $cp = Skill-Status (Join-Path $projRoot '.claude\skills') }
if ($cs -eq 'ok' -or $cp -eq 'ok') { Add-Row 'PASS' 'Claude Code skill' $(if ($cs -eq 'ok') { 'user scope' } else { 'project scope' }) }
elseif ($cs -or $cp) { Add-Row 'WARN' 'Claude Code skill' 'installed but differs from the repo copy (install-agent.ps1 -Force to refresh)' }
elseif ($claudeCmd -or (Test-Path -LiteralPath $ClaudeHome)) { Add-Row 'WARN' 'Claude Code skill' 'not installed (run tools\install-agent.ps1)' }
else { Add-Row 'SKIP' 'Claude Code skill' 'Claude Code not detected' }

$xs = Skill-Status (Join-Path $CodexHome 'skills')
if ($xs -eq 'ok') { Add-Row 'PASS' 'Codex skill' $CodexHome }
elseif ($xs) { Add-Row 'WARN' 'Codex skill' 'installed but differs from the repo copy' }
elseif (Test-Path -LiteralPath $CodexHome) { Add-Row 'WARN' 'Codex skill' 'not installed (run tools\install-agent.ps1)' }
else { Add-Row 'SKIP' 'Codex skill' 'Codex not detected' }

$as = Skill-Status (Join-Path $AntigravityHome 'skills')
$ap = $null; if ($projRoot) { $ap = Skill-Status (Join-Path $projRoot '.agents\skills') }
if ($as -eq 'ok' -or $ap -eq 'ok') { Add-Row 'PASS' 'Antigravity skill' $(if ($as -eq 'ok') { 'user scope' } else { 'project scope' }) }
elseif ($as -or $ap) { Add-Row 'WARN' 'Antigravity skill' 'installed but differs from the repo copy (install-agent.ps1 -Force to refresh)' }
elseif ($agyCmd -or (Test-Path -LiteralPath $AntigravityHome)) { Add-Row 'WARN' 'Antigravity skill' 'not installed (run tools\install-agent.ps1)' }
else { Add-Row 'SKIP' 'Antigravity skill' 'Antigravity not detected' }

# ---- report -------------------------------------------------------------------------------------------------
Write-Host ''
foreach ($r in $rows) {
  $color = switch ($r.Status) { 'PASS' { 'Green' } 'WARN' { 'Yellow' } 'FAIL' { 'Red' } default { 'DarkGray' } }
  Write-Host ("[{0}] {1}" -f $r.Status, $r.Check) -ForegroundColor $color -NoNewline
  Write-Host ("  - {0}" -f $r.Detail)
}
$fail = @($rows | Where-Object Status -eq 'FAIL').Count
$warn = @($rows | Where-Object Status -eq 'WARN').Count
Write-Host ''
Write-Host ("Summary: {0} PASS, {1} WARN, {2} FAIL, {3} SKIP" -f @($rows | Where-Object Status -eq 'PASS').Count, $warn, $fail, @($rows | Where-Object Status -eq 'SKIP').Count)
if ($fail -gt 0) { exit 1 } else { exit 0 }
