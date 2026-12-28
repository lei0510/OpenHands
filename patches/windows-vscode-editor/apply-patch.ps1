#requires -Version 5.1
<#
  OpenHands 内置 VSCode 编辑器 —— Windows 兼容补丁应用脚本（幂等）
  适配版本：openhands-agent-server 1.73.1（PyPI 包，uvx 运行时解包在 uv 缓存里）

  原理：agent-server 的编辑器服务原生只支持 Linux/macOS 写法（unix socket、/dev/null、
        lib/node 无 .exe、os.killpg），在 Windows 上会直接报
        "VSCode server binary not found, VSCode will be disabled"。
        本脚本把本目录下改好的两个同名文件覆盖进 uv 缓存中所有 openhands\agent_server 目录。

  安全机制：覆盖前核对目标文件的 SHA256：
    - 等于“官方 1.73.1 原版”哈希 → 说明是原版文件，覆盖为补丁版；
    - 等于“补丁版”哈希           → 已打过，跳过；
    - 都不是                     → 说明 agent-server 已升级/换版本，跳过并提示需要重新适配。

  用法：powershell -ExecutionPolicy Bypass -File apply-patch.ps1 [-UvCacheDir <uv缓存archive-v0路径>]
#>
param(
  [string]$UvCacheDir = (Join-Path $env:LOCALAPPDATA "uv\cache\archive-v0")
)

$ErrorActionPreference = "Stop"
$SrcDir = $PSScriptRoot

# 文件名 -> @(官方 1.73.1 原版 SHA256, 补丁版 SHA256)
$Manifest = @{
  "vscode_service.py" = @(
    "83D18B56E267E317E33BCE18316AA2E55BF36F6BF433F5EA4E4FFB6DB621F313",
    "AE43E3BE1F124DBC8AD964755C32AB0D36DE551E0A6A52A62161622B2B8CC260"
  )
  "code_server_proxy.cjs" = @(
    "3C16A533A1B214BF7393693B1F6581F101E523BFA966745C8B104E89819E4B45",
    "FC58949B9F092EEDAB3EC7AFC498AF4784D0527B727770D6CB0CB5B2897A1AF9"
  )
}

if (-not (Test-Path $UvCacheDir)) {
  Write-Host "[补丁] 未找到 uv 缓存目录：$UvCacheDir，跳过"
  exit 0
}

$applied = 0; $already = 0; $skipped = 0

Get-ChildItem $UvCacheDir -Directory | ForEach-Object {
  foreach ($rel in @("openhands\agent_server", "Lib\site-packages\openhands\agent_server")) {
    $dir = Join-Path $_.FullName $rel
    if (-not (Test-Path (Join-Path $dir "vscode_service.py"))) { continue }
    foreach ($name in $Manifest.Keys) {
      $dst = Join-Path $dir $name
      if (-not (Test-Path $dst)) { continue }
      $hash = (Get-FileHash $dst -Algorithm SHA256).Hash
      if ($hash -eq $Manifest[$name][1]) {
        $already++
      } elseif ($hash -eq $Manifest[$name][0]) {
        (Get-Item $dst).IsReadOnly = $false
        Copy-Item (Join-Path $SrcDir $name) $dst -Force
        $applied++
      } else {
        $skipped++
        Write-Host "[补丁] 跳过（版本不匹配，需要重新适配）：$dst" -ForegroundColor Yellow
      }
    }
  }
}

if ($skipped -gt 0) {
  Write-Host "[补丁] 完成：新打 $applied 个，已是最新 $already 个，跳过(版本不符) $skipped 个 —— agent-server 可能升级了，请重新核对补丁。" -ForegroundColor Yellow
} else {
  Write-Host "[补丁] VSCode 编辑器 Windows 补丁就绪（新打 $applied 个，已是最新 $already 个）"
}