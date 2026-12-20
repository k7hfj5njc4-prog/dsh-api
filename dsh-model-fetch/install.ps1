# dsh-model-fetch 安装脚本（Windows PowerShell 5.1 / 7）
# 复制插件 -> 建目录联接 -> 校正 profile 的 package.json -> 往 profile patch 追加 loader 入口
# 全程 UTF-8(no BOM)，写前备份；任何一步失败都会打印原因并停下，不会写坏配置。
$ErrorActionPreference = 'Stop'

function Read-Utf8([string] $path) {
  if (-not (Test-Path -LiteralPath $path)) { return '' }
  return [System.IO.File]::ReadAllText($path, (New-Object System.Text.UTF8Encoding($false)))
}
function Write-Utf8([string] $path, [string] $text) {
  $dir = Split-Path -Parent $path
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  [System.IO.File]::WriteAllText($path, $text, (New-Object System.Text.UTF8Encoding($false)))
}

$src = Split-Path -Parent $MyInvocation.MyCommand.Path
$dsh = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
$pluginDir = Join-Path $dsh 'plugins\dsh-model-fetch'
$profileDir = Join-Path $dsh 'profiles\desktop'
$nodeModules = Join-Path $profileDir 'node_modules'
$link = Join-Path $nodeModules 'dsh-model-fetch'
$patchFile = Join-Path $profileDir 'cordis.patch.yml'
$packageFile = Join-Path $profileDir 'package.json'
$stamp = Get-Date -Format 'yyyyMMddHHmmss'

if (-not (Test-Path -LiteralPath $profileDir)) {
  throw "找不到 profile 目录：$profileDir（先启动一次 DSH 让它生成）"
}

Write-Host "[1/4] 复制插件到 $pluginDir"
$resolvedSrc = (Resolve-Path -LiteralPath $src).Path
$resolvedDst = if (Test-Path -LiteralPath $pluginDir) { (Resolve-Path -LiteralPath $pluginDir).Path } else { $pluginDir }
if ($resolvedSrc -ne $resolvedDst) {
  New-Item -ItemType Directory -Force -Path $pluginDir | Out-Null
  foreach ($item in @('lib', 'locale', 'package.json', 'cordis.patch.yml', 'icon.svg', 'LICENSE', 'README.md', 'README.zh.md', 'changelog.md')) {
    $from = Join-Path $src $item
    if (Test-Path -LiteralPath $from) { Copy-Item -LiteralPath $from -Destination $pluginDir -Recurse -Force }
  }
} else {
  Write-Host "    源目录就是插件目录，跳过复制"
}

Write-Host "[2/4] 建立目录联接 $link"
New-Item -ItemType Directory -Force -Path $nodeModules | Out-Null
if (Test-Path -LiteralPath $link) {
  $existing = Get-Item -LiteralPath $link -Force
  if ($existing.LinkType) { $existing.Delete() } else { Remove-Item -LiteralPath $link -Recurse -Force }
}
New-Item -ItemType Junction -Path $link -Target $pluginDir | Out-Null

Write-Host "[3/4] 校正 profile 的 package.json（依赖 + bundles）"
if (Test-Path -LiteralPath $packageFile) {
  Copy-Item -LiteralPath $packageFile -Destination "$packageFile.bak-model-fetch-$stamp" -Force
  $json = Read-Utf8 $packageFile | ConvertFrom-Json
  if ($null -eq $json.PSObject.Properties['dependencies']) {
    $json | Add-Member -NotePropertyName dependencies -NotePropertyValue ([pscustomobject]@{}) -Force
  }
  $spec = 'link:' + ($pluginDir -replace '\\', '/')
  if ($json.dependencies.PSObject.Properties['dsh-model-fetch']) {
    $json.dependencies.'dsh-model-fetch' = $spec
  } else {
    $json.dependencies | Add-Member -NotePropertyName 'dsh-model-fetch' -NotePropertyValue $spec -Force
  }
  if ($null -eq $json.PSObject.Properties['dsh']) {
    $json | Add-Member -NotePropertyName dsh -NotePropertyValue ([pscustomobject]@{}) -Force
  }
  if ($null -eq $json.dsh.PSObject.Properties['profile']) {
    $json.dsh | Add-Member -NotePropertyName profile -NotePropertyValue ([pscustomobject]@{}) -Force
  }
  $bundles = @()
  if ($json.dsh.profile.PSObject.Properties['bundles']) { $bundles = @($json.dsh.profile.bundles) }
  if ($bundles -notcontains 'dsh-model-fetch') { $bundles += 'dsh-model-fetch' }
  if ($json.dsh.profile.PSObject.Properties['bundles']) {
    $json.dsh.profile.bundles = $bundles
  } else {
    $json.dsh.profile | Add-Member -NotePropertyName bundles -NotePropertyValue $bundles -Force
  }
  Write-Utf8 $packageFile (($json | ConvertTo-Json -Depth 32) + [Environment]::NewLine)
  Write-Host "    已写回（备份：$packageFile.bak-model-fetch-$stamp）"
} else {
  Write-Host "    没有 $packageFile，跳过（loader 入口仍会写入 patch）"
}

Write-Host "[4/4] 写入 profile patch 的 loader 入口"
$text = Read-Utf8 $patchFile
if ($text -match 'id:\s*dsh-model-fetch') {
  Write-Host "    loader 入口已存在，跳过"
} else {
  if (Test-Path -LiteralPath $patchFile) {
    Copy-Item -LiteralPath $patchFile -Destination "$patchFile.bak-model-fetch-$stamp" -Force
  }
  $nl = [Environment]::NewLine
  $entry = $nl + '- insert:' + $nl + '    - id: dsh-model-fetch' + $nl + '      name: dsh-model-fetch' + $nl
  if ($text -ne '' -and -not $text.EndsWith($nl)) { $text += $nl }
  Write-Utf8 $patchFile ($text + $entry)
  Write-Host "    已追加 loader 入口（备份：$patchFile.bak-model-fetch-$stamp）"
}

Write-Host ""
Write-Host "安装完成。重启 DSH 后打开：设置 -> 自动模型抓取"
Write-Host "  插件目录：$pluginDir"
Write-Host "  配置文件：$patchFile"
