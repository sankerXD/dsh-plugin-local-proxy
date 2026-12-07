# dsh-plugin-local-proxy

DeepSeek Harness（DSH Next）本地大模型代理编排插件：在输入框底部「记忆」旁新增 **「代理」** 按钮，让主控模型把重上下文子任务派发给你的本地大模型（如 `llama-swap` 托管的 Qwen3.8 Flash / Qwen4，或任意 OpenAI 兼容 API）执行，本地独立跑完工具循环后只返回精简结构化汇报，最大程度节省云端 Token。

## 功能亮点

- **底部「代理」开关（按会话隔离，关闭 0 Token）**：紧挨着「记忆」按钮（`conversation.input.right`），点一下选择本地模型即可为当前会话开启 Orchestrator 模式；关闭后每轮不注入任何额外提示词，也不破坏前缀缓存。
- **内置设置页 & DSH 设置分区**：支持在弹窗内或「设置 → 本地代理」填写本地 API 地址（带或不带 `/v1` 均可）与可选 API Key（以 `0600` 权限保存在 `~/.dsh/local-proxy/config.json`），点「保存并测试连接」自动拉取 `/v1/models` 并识别 `llama-swap` 运行状态。
- **原生 DSH 工具 + 沙箱本地 Agent 循环**：
  - 注册原生工具 `local_proxy_dispatch` 与 `local_proxy_models`，自动继承当前 DSH 会话的工作区目录。
  - 支持三档安全权限上限：
    - **🔍 只读 (`read_only`)**：`list_dir`、`find_files`、`grep_search`、`read_file`
    - **✏️ 读写 (`edit_files`)**：额外支持 `write_file`、`edit_file`
    - **⚡ 执行 (`full_exec`)**：额外支持 `run_command`（所有路径严格限制在工作区内，拦截越界与高危命令）
- **llama-swap 专属优化**：一键「🔥 预热加载」、一键「🧊 释放显存 (`/unload`)」、自动剥离 `<think>` 思考过程以节省云端汇报 Token、支持长达 600s 的冷启动单轮超时。
- **0 云端 Token 本地直测 & 历史追踪**：内置直测输入框、实时任务进度/终止按钮以及累计节省云端 Token 估算。
- **零运行时依赖**：纯 Node.js ≥ 20 ESM + 原生 React，无需构建即可直接安装。

## 在 DSH Next 中安装

打开 DSH Next → **「插件」→「添加插件」**，输入以下任一地址点击安装：

```text
https://github.com/sankerXD/dsh-plugin-local-proxy
```

或简写：

```text
github:sankerXD/dsh-plugin-local-proxy
```

安装完成后重启/刷新 DSH 窗口，输入框底部「记忆」旁边就会出现 **「代理」** 按钮。

## 使用方式

1. 点击底部 **「代理」→「设置」**（或 DSH **「设置 → 本地代理」**）。
2. 填入你的本地 API 地址（如 `http://127.0.0.1:8080/v1`）与 API Key（若已开启鉴权），点击 **「🔌 保存并测试连接（自动获取模型）」**。
3. 切回 **「模型」** 页，选择权限级别（只读 / 读写 / 执行），点选一个本地模型即可在本会话开启代理编排。

## 本地开发与测试

```bash
npm test
```

## License

MIT
