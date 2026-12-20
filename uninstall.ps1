# dsh-model-fetch 卸载脚本（Windows PowerShell 5.1 / 7）
# 删目录联接 -> 从 package.json 摘掉依赖与 bundle -> 清 patch 里的 loader 入口 -> 删插件目录
# 全程 UTF-8(no BOM)，写前备份。
$ErrorActionPreference = 'Continue'

function Read-Utf8([string] $path) {
  if (-not (Test-Path -LiteralPath $path)) { return '' }
  return [System.IO.File]::ReadAllText($path, (New-Object System.Text.UTF8Encoding($false)))
}
function Write-Utf8([string] $path, [string] $text) {
  [System.IO.File]::WriteAllText($path, $text, (New-Object System.Text.UTF8Encoding($false)))
}

$dsh = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$pluginDir = Join-Path $dsh 'plugins\dsh-model-fetch'
$profileDir = Join-Path $dsh 'profiles\desktop'
$link = Join-Path $profileDir 'node_modules\dsh-model-fetch'
$patchFile = Join-Path $profileDir 'cordis.patch.yml'
$packageFile = Join-Path $profileDir 'package.json'
$stamp = Get-Date -Format 'yyyyMMddHHmmss'

Write-Host "[1/4] 删除目录联接"
if (Test-Path -LiteralPath $link) {
  $item = Get-Item -LiteralPath $link -Force
  if ($item.LinkType) { $item.Delete() } else { Remove-Item -LiteralPath $link -Recurse -Force }
}

Write-Host "[2/4] 从 profile 的 package.json 摘掉依赖与 bundles"
if (Test-Path -LiteralPath $packageFile) {
  Copy-Item -LiteralPath $packageFile -Destination "$packageFile.bak-model-fetch-uninstall-$stamp" -Force
  $json = Read-Utf8 $packageFile | ConvertFrom-Json
  if ($json.PSObject.Properties['dependencies'] -and $json.dependencies.PSObject.Properties['dsh-model-fetch']) {
    $json.dependencies.PSObject.Properties.Remove('dsh-model-fetch')
  }
  if ($json.PSObject.Properties['dsh'] -and $json.dsh.PSObject.Properties['profile'] -and $json.dsh.profile.PSObject.Properties['bundles']) {
    $json.dsh.profile.bundles = @($json.dsh.profile.bundles | Where-Object { $_ -ne 'dsh-model-fetch' })
  }
  Write-Utf8 $packageFile (($json | ConvertTo-Json -Depth 32) + [Environment]::NewLine)
  Write-Host "    已写回（备份：$packageFile.bak-model-fetch-uninstall-$stamp）"
}

Write-Host "[3/4] 清理 profile patch 中的 loader 入口"
if (Test-Path -LiteralPath $patchFile) {
  Copy-Item -LiteralPath $patchFile -Destination "$patchFile.bak-model-fetch-uninstall-$stamp" -Force
  $raw = Read-Utf8 $patchFile
  $new = [regex]::Replace($raw, "(?ms)^- insert:\s*\r?\n\s+- id: dsh-model-fetch\s*\r?\n\s+name: dsh-model-fetch\s*\r?\n", '')
  $new = [regex]::Replace($new, "(?ms)^- insert:\s*\r?\n\s+- id: dsh-model-fetch\s*\r?\n(?:\s+[^\r\n]*\r?\n)*", '')
  Write-Utf8 $patchFile $new
  Write-Host "    已移除 loader 入口（备份：$patchFile.bak-model-fetch-uninstall-$stamp）"
}

Write-Host "[4/4] 删除插件目录"
if (Test-Path -LiteralPath $pluginDir) { Remove-Item -LiteralPath $pluginDir -Recurse -Force }

Write-Host ""
Write-Host "卸载完成。重启 DSH 生效；配置里已写入的渠道不会被删除。"
