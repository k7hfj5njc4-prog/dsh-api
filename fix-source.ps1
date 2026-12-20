# dsh-model-fetch 2.3.0 一键修复
# 把本目录（dist\dsh-model-fetch）里的修复版写回你的插件源目录，再调用它自带的 install.ps1 安装。
# 全部写前备份；只动插件自己的文件，不碰 profile 里已写入的渠道配置。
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

$dist = Split-Path -Parent $MyInvocation.MyCommand.Path
$target = if ($args.Count -ge 1 -and $args[0]) { $args[0] } else { 'D:\zdownload\AI破甲\DSH插件\dsh-model-fetch' }
$stamp = Get-Date -Format 'yyyyMMddHHmmss'

Write-Host "修复源目录：$target"
if (-not (Test-Path -LiteralPath $target)) {
  Write-Host "  目录不存在，跳过回写（仍会安装到 DSH 家目录）"
} else {
  $backup = "$target.bak-$stamp"
  Copy-Item -LiteralPath $target -Destination $backup -Recurse -Force
  Write-Host "  旧版本已备份：$backup"

  $files = @(
    'lib\core.js','lib\index.js','lib\client.js',
    'package.json','cordis.patch.yml','icon.svg','LICENSE',
    'README.md','README.zh.md','changelog.md','install.ps1','uninstall.ps1',
    'locale\zh.json','locale\en.json','test\core.test.js'
  )
  foreach ($f in $files) {
    $from = Join-Path $dist $f
    if (-not (Test-Path -LiteralPath $from)) { continue }
    $to = Join-Path $target $f
    $parent = Split-Path -Parent $to
    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    Copy-Item -LiteralPath $from -Destination $to -Force
  }
  Write-Host "  已写回 $($files.Count) 个文件"
}

Write-Host ""
Write-Host "开始安装到 DSH ……"
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $dist 'install.ps1')
Write-Host ""
Write-Host "完成。请完全退出并重新打开 DSH，然后进入 设置 -> 自动模型抓取。"
Write-Host "自检：在浏览器控制台或 PowerShell 里执行"
Write-Host "  (Invoke-WebRequest http://127.0.0.1:<端口>/api/model-fetch/status).Content"
Write-Host "  返回的 engineVersion 应为 2.3.0，audit 为 semantic 或 textual。"
