<#
.SYNOPSIS
  Register the ue-codegraph MCP server and install the ue-codegraph skill for Claude Code, Codex, and/or Antigravity (idempotent).

.DESCRIPTION
  MCP server  : name "ue-codegraph" -> node <this repo>\build\index.js  (stdio)
                Claude Code : `claude mcp add -s user ue-codegraph node <build\index.js>`
                Codex       : [mcp_servers.<name>] block in <CODEX_HOME>\config.toml
                Antigravity : `agy mcp add ...` / mcpServers.<name> in <AntigravityHome>\mcp_config.json
  Skill       : skills\ue-codegraph  ->  <ClaudeHome>\skills\      (or <Project>\.claude\skills\ with -SkillScope Project)
                                         <CodexHome>\skills\
                                         <AntigravityHome>\skills\ (or <Project>\.agents\skills\ with -SkillScope Project)

  Safe to re-run. An existing, different registration or skill is NOT overwritten unless -Force is given.
  Do not move this repo after running it: the MCP registration stores the absolute path of build\index.js
  (if you move it, run this script again with -Force).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\install-agent.ps1
  powershell -ExecutionPolicy Bypass -File tools\install-agent.ps1 -Client Antigravity
  powershell -ExecutionPolicy Bypass -File tools\install-agent.ps1 -Client Claude -SkillScope Project -ProjectDir "C:\UEProjects\MyGame"
  powershell -ExecutionPolicy Bypass -File tools\install-agent.ps1 -DryRun

.NOTES
  Exit codes: 0 ok, 1 error, 2 something was skipped because a different version already exists (use -Force).
  After installing, restart the Claude Code / Codex / Antigravity session so the new MCP server and skill are loaded.
#>
[CmdletBinding()]
param(
  [ValidateSet('Auto', 'Claude', 'Codex', 'Antigravity', 'All', 'Both')][string]$Client = 'Auto',
  [ValidateSet('User', 'Project')][string]$SkillScope = 'User',
  [string]$ProjectDir = '',
  [string]$ServerName = 'ue-codegraph',
  [string]$ClaudeHome = '',
  [string]$CodexHome = '',
  [string]$AntigravityHome = '',
  [switch]$SkipMcp,
  [switch]$SkipSkill,
  [switch]$Force,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
function Step($m) { Write-Host "[*] $m" -ForegroundColor Cyan }
function Ok($m)   { Write-Host "[ok] $m" -ForegroundColor Green }
function Warn($m) { Write-Host "[!] $m" -ForegroundColor Yellow }
function Die($m, $code = 1) { Write-Host "[x] $m" -ForegroundColor Red; exit $code }
function Act($actDesc, [scriptblock]$actBody) {   # parameter names are unique on purpose: blocks run in this scope (dynamic scoping)
  if ($DryRun) { Write-Host "[dry-run] $actDesc" -ForegroundColor DarkGray } else { & $actBody }
}
$script:Skipped = $false

$Repo        = Split-Path -Parent $PSScriptRoot
$ServerEntry = Join-Path $Repo 'build\index.js'
$SkillName   = 'ue-codegraph'
$SkillSrc    = Join-Path $Repo "skills\$SkillName"
$defaultAgyHome = Join-Path $env:USERPROFILE '.gemini\config'
if (-not $ClaudeHome)      { $ClaudeHome      = Join-Path $env:USERPROFILE '.claude' }
if (-not $CodexHome)       { $CodexHome       = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' } }
if (-not $AntigravityHome) { $AntigravityHome = $defaultAgyHome }

# ---- prerequisites ------------------------------------------------------------------------------------------
if (-not (Test-Path -LiteralPath $ServerEntry)) {
  Die "build\index.js not found: $ServerEntry. Run setup.bat or `npm run build` first."
}
if (-not (Test-Path -LiteralPath (Join-Path $SkillSrc 'SKILL.md'))) {
  Die "Skill source not found: $SkillSrc"
}
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Die 'Node.js (even LTS >= 20, e.g. 22 LTS) is required but `node` is not on PATH. Install Node.js LTS and re-run.'
}
$nodeVer = (cmd /c "node --version 2>&1").Trim()
if ($nodeVer -notmatch '^v(\d+)\.') { Die "Could not parse Node.js version: '$nodeVer'." }
$nodeMajor = [int]$Matches[1]
if ($nodeMajor -lt 20) { Die "Node.js >= 20 (even LTS) is required (found '$nodeVer')." }
if (($nodeMajor % 2) -ne 0) {
  Warn "Node.js $nodeVer is an odd-numbered Current release; tree-sitter native bindings require an even LTS release (20, 22, or 24)."
}
Step "Node $nodeVer ; server: $ServerEntry"

$claudeCmd = Get-Command claude -ErrorAction SilentlyContinue
$codexCmd  = Get-Command codex  -ErrorAction SilentlyContinue
$agyCmd    = Get-Command agy    -ErrorAction SilentlyContinue
$doClaude = ($Client -in 'Claude', 'Both', 'All') -or ($Client -eq 'Auto' -and $claudeCmd)
$doCodex  = ($Client -in 'Codex', 'Both', 'All')  -or ($Client -eq 'Auto' -and ($codexCmd -or (Test-Path -LiteralPath $CodexHome)))
$doAgy    = ($Client -in 'Antigravity', 'All')    -or ($Client -eq 'Auto' -and ($agyCmd -or (Test-Path -LiteralPath $AntigravityHome)))
if (-not ($doClaude -or $doCodex -or $doAgy)) {
  Die 'Neither Claude Code (claude), Codex (codex / ~/.codex), nor Antigravity (agy / ~/.gemini/config) was detected. Pass -Client Claude|Codex|Antigravity|All.'
}
$targets = @()
if ($doClaude) { $targets += 'Claude Code' }
if ($doCodex)  { $targets += 'Codex' }
if ($doAgy)    { $targets += 'Antigravity' }
Step ("Targets: {0}" -f ($targets -join ', '))

$ProjRoot = ''
if ($SkillScope -eq 'Project') {
  if (-not $ProjectDir) { Die '-SkillScope Project requires -ProjectDir (your UE project root).' }
  if (-not (Test-Path -LiteralPath $ProjectDir)) { Die "Path not found: $ProjectDir" }
  $ProjRoot = (Resolve-Path -LiteralPath $ProjectDir).Path
  if (-not (Get-Item -LiteralPath $ProjRoot).PSIsContainer) { $ProjRoot = Split-Path -Parent $ProjRoot }
}

# ---- MCP: Claude Code ---------------------------------------------------------------------------------------
function Register-ClaudeMcp {
  if (-not $claudeCmd) {
    Warn 'claude CLI not found. Add the server manually:'
    Write-Host "  claude mcp add -s user $ServerName -- node `"$ServerEntry`""
    $script:Skipped = $true
    return
  }
  Push-Location $env:TEMP   # neutral directory so nothing is tied to the current project
  try {
    $out = (cmd /c "claude mcp get $ServerName 2>&1") | Out-String
    $exists = ($LASTEXITCODE -eq 0)
    if ($exists) {
      $argLine = ''
      if ($out -match '(?m)^\s*Args:\s*(.+?)\s*$') { $argLine = $Matches[1] }
      if ($argLine -ieq $ServerEntry) { Ok "Claude Code: '$ServerName' is already registered with this server."; return }
      if (-not $Force) {
        Warn "Claude Code: '$ServerName' is registered with a different command (Args: $argLine). Re-run with -Force to replace."
        $script:Skipped = $true
        return
      }
      Step "Claude Code: replacing existing '$ServerName' registration."
      Act "claude mcp remove $ServerName -s user" {
        $r = (cmd /c "claude mcp remove $ServerName -s user 2>&1") | Out-String
        if ($LASTEXITCODE -ne 0) { Die "claude mcp remove failed: $r" }
      }
    }
    Step "Claude Code: registering '$ServerName' (user scope)."
    Act "claude mcp add --scope user $ServerName -- node $ServerEntry" {
      $r = (cmd /c "claude mcp add --scope user $ServerName -- node `"$ServerEntry`" 2>&1") | Out-String
      if ($LASTEXITCODE -ne 0) { Die "claude mcp add failed: $r" }
      Ok "Claude Code: registered '$ServerName'."
    }
  } finally { Pop-Location }
}

# ---- MCP: Codex (config.toml) -------------------------------------------------------------------------------
function Register-CodexMcp {
  $cfg = Join-Path $CodexHome 'config.toml'
  $text = ''
  if (Test-Path -LiteralPath $cfg) { $text = Get-Content -Raw -LiteralPath $cfg -Encoding UTF8 }
  $hdrEsc = [regex]::Escape("[mcp_servers.$ServerName]")
  $blockRx = "(?ms)^$hdrEsc[ \t]*\r?\n(?<body>.*?)(?=^\[|\z)"
  $m = [regex]::Match($text, $blockRx)
  if ($m.Success) {
    if ($m.Groups['body'].Value.Contains($ServerEntry)) { Ok "Codex: [mcp_servers.$ServerName] already points to this server."; return }
    if (-not $Force) {
      Warn "Codex: [mcp_servers.$ServerName] exists in $cfg with a different command. Re-run with -Force to replace."
      $script:Skipped = $true
      return
    }
    Step "Codex: replacing existing [mcp_servers.$ServerName] block."
    $text = $text.Remove($m.Index, $m.Length)
  }
  $tomlBlock = "[mcp_servers.$ServerName]`ncommand = `"node`"`nargs = ['$ServerEntry']`n"
  Step "Codex: adding [mcp_servers.$ServerName] to $cfg"
  Act "append MCP block to $cfg (backup first)" {
    if (-not (Test-Path -LiteralPath $CodexHome)) { New-Item -ItemType Directory -Path $CodexHome | Out-Null }
    if (Test-Path -LiteralPath $cfg) { Copy-Item -LiteralPath $cfg -Destination ("{0}.bak-{1}" -f $cfg, (Get-Date -Format 'yyyyMMddHHmmss')) }
    $sep = ''
    if ($text.Length -gt 0 -and -not $text.EndsWith("`n")) { $sep = "`n" }
    if ($text.Length -gt 0) { $sep += "`n" }
    $enc = New-Object System.Text.UTF8Encoding($false)
    [IO.File]::WriteAllText($cfg, $text + $sep + $tomlBlock, $enc)
    Ok "Codex: registered '$ServerName' in config.toml."
  }
}

# ---- MCP: Antigravity (agy / mcp_config.json) ---------------------------------------------------------------
function Register-AntigravityMcp {
  $cfg = Join-Path $AntigravityHome 'mcp_config.json'
  $rootObj = $null
  $entry = $null
  if (Test-Path -LiteralPath $cfg) {
    $raw = Get-Content -Raw -LiteralPath $cfg -Encoding UTF8
    if ($raw -and $raw.Trim()) {
      try { $rootObj = $raw | ConvertFrom-Json } catch { Die "Failed to parse ${cfg}: $_" }
      if ($rootObj.PSObject.Properties['mcpServers'] -and $rootObj.mcpServers -and $rootObj.mcpServers.PSObject.Properties[$ServerName]) {
        $entry = $rootObj.mcpServers.PSObject.Properties[$ServerName].Value
      }
    }
  }
  if ($entry) {
    $cmdMatch = ($entry.command -ieq 'node')
    $argMatch = ($entry.args -and (@($entry.args) | Where-Object { $_ -ieq $ServerEntry }).Count -gt 0)
    if ($cmdMatch -and $argMatch) { Ok "Antigravity: '$ServerName' is already registered with this server."; return }
    if (-not $Force) {
      $desc = "$($entry.command) $($entry.args -join ' ')".Trim()
      Warn "Antigravity: '$ServerName' exists in $cfg with a different command ($desc). Re-run with -Force to replace."
      $script:Skipped = $true
      return
    }
    Step "Antigravity: replacing existing '$ServerName' registration."
  }

  $useAgyCli = ($null -ne $agyCmd) -and ([IO.Path]::GetFullPath($AntigravityHome).TrimEnd('\') -ieq [IO.Path]::GetFullPath($defaultAgyHome).TrimEnd('\'))
  if ($useAgyCli) {
    Step "Antigravity: registering '$ServerName' via agy CLI."
    Act "agy mcp add $ServerName node $ServerEntry" {
      $r = (cmd /c "agy mcp add $ServerName node `"$ServerEntry`" 2>&1") | Out-String
      if ($LASTEXITCODE -ne 0) { Die "agy mcp add failed: $r" }
      Ok "Antigravity: registered '$ServerName'."
    }
    return
  }

  Step "Antigravity: writing '$ServerName' to $cfg"
  Act "update $cfg (backup first)" {
    if (-not (Test-Path -LiteralPath $AntigravityHome)) { New-Item -ItemType Directory -Path $AntigravityHome -Force | Out-Null }
    if (Test-Path -LiteralPath $cfg) { Copy-Item -LiteralPath $cfg -Destination ("{0}.bak-{1}" -f $cfg, (Get-Date -Format 'yyyyMMddHHmmss')) }
    if (-not $rootObj) { $rootObj = [pscustomobject]@{} }
    if (-not $rootObj.PSObject.Properties['mcpServers'] -or -not $rootObj.mcpServers) {
      $rootObj | Add-Member -MemberType NoteProperty -Name 'mcpServers' -Value ([pscustomobject]@{}) -Force
    }
    $serverObj = [pscustomobject]@{ command = 'node'; args = @($ServerEntry) }
    $rootObj.mcpServers | Add-Member -MemberType NoteProperty -Name $ServerName -Value $serverObj -Force
    $enc = New-Object System.Text.UTF8Encoding($false)
    [IO.File]::WriteAllText($cfg, ($rootObj | ConvertTo-Json -Depth 10) + "`n", $enc)
    Ok "Antigravity: registered '$ServerName' in mcp_config.json."
  }
}

# ---- Skill --------------------------------------------------------------------------------------------------
function Install-SkillTo($root, $label) {
  $dest = Join-Path $root $SkillName
  $srcMd = Join-Path $SkillSrc 'SKILL.md'
  $dstMd = Join-Path $dest 'SKILL.md'
  if (Test-Path -LiteralPath $dstMd) {
    if ((Get-FileHash -LiteralPath $srcMd).Hash -eq (Get-FileHash -LiteralPath $dstMd).Hash) { Ok "${label}: skill already up to date ($dest)"; return }
    if (-not $Force) { Warn "${label}: a different '$SkillName' skill exists at $dest. Re-run with -Force to overwrite."; $script:Skipped = $true; return }
    Step "${label}: overwriting existing skill (-Force)."
  }
  Step "${label}: installing skill to $dest"
  Act "copy skill -> $dest" {
    if (-not (Test-Path -LiteralPath $dest)) { New-Item -ItemType Directory -Path $dest -Force | Out-Null }
    Copy-Item -Path (Join-Path $SkillSrc '*') -Destination $dest -Recurse -Force
    Ok "${label}: skill installed."
  }
}

if (-not $SkipMcp) {
  if ($doClaude) { Register-ClaudeMcp }
  if ($doCodex)  { Register-CodexMcp }
  if ($doAgy)    { Register-AntigravityMcp }
}
if (-not $SkipSkill) {
  if ($doClaude) {
    $root = if ($SkillScope -eq 'Project') { Join-Path $ProjRoot '.claude\skills' } else { Join-Path $ClaudeHome 'skills' }
    Install-SkillTo $root 'Claude Code'
  }
  if ($doCodex) {
    if ($SkillScope -eq 'Project') { Warn 'Codex skills are installed in the user directory (project-level Codex skills are not assumed).' }
    Install-SkillTo (Join-Path $CodexHome 'skills') 'Codex'
  }
  if ($doAgy) {
    $root = if ($SkillScope -eq 'Project') { Join-Path $ProjRoot '.agents\skills' } else { Join-Path $AntigravityHome 'skills' }
    Install-SkillTo $root 'Antigravity'
  }
}

Write-Host ''
if ($Skipped) { Warn 'Finished with skipped items (see warnings above).'; }
else { Ok 'Agent integration step done.' }
Write-Host 'Restart the Claude Code / Codex / Antigravity session so the new MCP server and skill load, then run tools\verify.ps1.'
if ($Skipped) { exit 2 } else { exit 0 }
