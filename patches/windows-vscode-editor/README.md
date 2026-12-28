# Windows 内置 VSCode 编辑器补丁（openhands-agent-server 1.73.1）

在 Windows 原生（无 Docker）模式下让 OpenHands Agent Canvas 的内置网页版 VSCode 编辑器可用。

## 问题
agent-server 自带的编辑器基于 `coder/code-server 4.149.0`，但 `openhands/agent_server/vscode_service.py`
与 `code_server_proxy.cjs` 只按 Linux/macOS 写法启动它：unix socket、`/dev/null`、`lib/node`（无 `.exe`）、
`os.killpg`。在 Windows 上启动时直接打警告并禁用编辑器：

```
WARNING  VSCode server binary not found, VSCode will be disabled  vscode_service.py:58
WARNING  VSCode service failed to start, continuing without VSCode  api.py:417
```

## 解决办法
1. 下载官方 Windows 版 code-server 并解压到 `E:\ai-workspace\code-server`（不在本仓库内）：
   ```
   curl -L -o code-server.tar.gz https://github.com/coder/code-server/releases/download/v4.149.0/code-server-4.149.0-windows-amd64.tar.gz
   mkdir E:\ai-workspace\code-server && tar -xzf code-server.tar.gz -C E:\ai-workspace\code-server --strip-components=1
   ```
2. 运行 `apply-patch.ps1`：把本目录下两个补丁文件写入 uv 缓存中所有 `openhands\agent_server` 目录
   （覆盖前先校验原版 SHA256，版本不符会跳过并提示，不会把旧代码盖到新版本上）。
3. 启动 OpenHands 前设置环境变量 `CODE_SERVER_ROOT=E:\ai-workspace\code-server`。

## 改了什么
- `vscode_service.py`
  - Windows 下用 `lib\node.exe` 启动编辑器代理（原来写死 `lib/node`）；
  - 停止时 Windows 没有 `os.killpg`，退回 `process.terminate()`。
- `code_server_proxy.cjs`
  - Windows 下用命名管道 `\\.\pipe\openhands-editor-<hash>` 代替 unix socket 文件；
  - 用 `NUL` 代替 `--config /dev/null`，去掉仅 Unix 有效的 `--socket-mode` / `--session-socket`；
  - 直接用 `node.exe <code-server 根目录> ...` 启动（等价于 `bin\code-server.cmd`，避免 cmd 包装）；
  - 只监听 `127.0.0.1`。
- 完整差异见 `diffs/`；本目录下的 `.py` / `.cjs` 是补丁后的完整文件（对应 1.73.1 原版）。

## 验证方法
- 启动日志不再出现 `VSCode server binary not found`；`127.0.0.1:19000` 在监听；
- 无 token 访问 `http://127.0.0.1:19000/vscode/` 和 `http://127.0.0.1:8000/vscode/` 均返回 401；
- 带 `X-Session-API-Key`（`~/.openhands/agent-canvas/api-key.txt`）访问 `http://127.0.0.1:18000/api/vscode/url`
  返回带 `tkn=...` 的地址，跟随跳转后 200。

## 升级后怎么重新适配
升级 OpenHands（uvx 拉新的 openhands-agent-server）后重跑 `apply-patch.ps1`：
- 若提示“跳过（版本不匹配）”，说明上游这两个文件变了：
  1. 下载新版 wheel 解包出这两个原版文件；
  2. 照着 `diffs/` 里的改动重新改一遍；
  3. 更新 `apply-patch.ps1` 里的两组 SHA256（原版/补丁版）。
- 也可以顺便把改动提给上游（OpenHands/software-agent-sdk 仓库的 openhands-agent-server 子目录），
  上游支持 Windows 后本补丁即可废弃。