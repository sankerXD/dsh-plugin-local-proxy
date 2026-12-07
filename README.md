# dsh-plugin-local-proxy（本地大模型代理编排）

为 **DeepSeek Harness（DSH Next）** 增加 **Orchestrator（云端主控编排 + 本地模型执行）** 工作流，帮你大幅节省云端 Token。

开启后，云端主模型负责拆解任务与最终验收，把耗上下文的重活（大范围代码检索与阅读、批量修改文件、写样板与单测、运行终端排查命令等）派发给你的本地大模型执行；本地模型在工作区沙箱内自主完成多轮工具调用，最后只把精简结果汇报给主模型。

## 核心功能

- **输入框「代理」一键开关（按会话隔离，关闭 0 消耗）**
  - 在聊天输入框底部模型选择器左侧新增 **「代理」** 按钮。
  - 每个会话独立开关：未开启时 **0 Token 注入**；开启后注入固定简短编排指令，不破坏前缀缓存。
- **支持任意 OpenAI 兼容本地/私有 API**
  - 兼容 **llama-swap**、**Ollama**、**LM Studio**、**llama.cpp**、**vLLM** 等任意 OpenAI 兼容服务端。
  - 在弹窗 **「设置」** 页或 DSH **「设置 → 本地代理」** 中填入 API 地址（带或不带 `/v1` 均可）与可选 API Key，点击测试连接即可自动拉取 `/v1/models` 可用模型列表。
  - 所有配置与 Key 仅保存在本机 `~/.dsh/local-proxy/config.json`（权限 `0600`），绝不上传。
- **内置本地 Agent 工具循环与三档安全权限**
  - 自动注册原生工具 `local_proxy_dispatch`、`local_proxy_models` 与 `local_proxy_tasks`，自动继承当前会话工作区目录，并严格限制所有文件读写与命令执行在工作区路径内。
  - 随时切换三档权限上限：
    - **🔍 只读 (`read_only`)**：`list_dir`、`find_files`、`grep_search`、`read_file`（内置防重复读取缓存与 `vendor/`/`*.min.js` 自动屏蔽）
    - **✏️ 读写 (`edit_files`)**：额外支持 `write_file`、`edit_file`（支持单次 `edits` 批量数组替换）
    - **⚡ 执行 (`full_exec`)**：额外支持 `run_command`（内置高危命令拦截与超时控制）
- **针对推理模型与 `llama-swap` 深度优化（v1.1.0）**
  - **SSE 流式输出 + 双段超时**：冷启动/首字等待最长支持 900 秒，吐字阶段切换为 90 秒无输出空闲看门狗，长代码生成不会被整轮硬超时误杀，弹窗实时显示思考/正文流式字符进度。
  - **KV Cache 原地续跑 (`resume_task_id`)**：保留近期任务完整消息前缀，撞轮次上限或需接续修改时直接原地续跑，充分复用本地引擎（如 Strata / llama.cpp）的 Prefix KV Cache。
  - **预算收敛守卫 & 单任务思考深度覆盖**：修改类任务剩余 3 轮 / 1 轮尚未落盘时自动注入收敛提醒；支持在 `local_proxy_dispatch` 中按任务覆盖 `reasoning_effort` 与最高 50 轮步数。
  - **思考等级可选 `none` / `low` / `medium` / `high` / `xhigh`**（`xhigh` 为部分服务端模型支持的超高思考等级，例如 llama.cpp / vLLM 上的 Qwen 系列；服务端不支持时会自动降级或忽略，不会报错）。
  - 自动剥离 `<think>` / `reasoning_content` 思考过程再汇报给云端主模型，进一步压缩云端输入 Token。
  - 自动识别 `llama-swap` 的模型加载状态，支持一键 **🔥 预热加载**、一键 **🧊 释放显存 (`/unload`)**。
- **0 云端 Token 本地直测 & 任务轨迹**
  - 内置本地直测输入框、执行中任务实时进度与 **⏹ 终止** 按钮、历史工具调用轨迹与预估节省云端 Token 统计。
- **零运行时依赖**：纯 Node.js ≥ 20 ESM + 原生 React，无需构建即可直接安装。

## 在 DSH Next 中安装

打开 DSH Next → **「插件」→「添加插件」**，输入以下地址点击安装：

```text
https://github.com/sankerXD/dsh-plugin-local-proxy
```

或简写：

```text
github:sankerXD/dsh-plugin-local-proxy
```

安装并启用后，输入框底部模型选择器左侧就会出现 **「代理」** 按钮。

## 快速上手

1. 点击底部 **「代理」→「设置」**（或进入 DSH **「设置 → 本地代理」**）。
2. 填入本地模型服务的 API 地址（例如 `http://127.0.0.1:8080/v1`）和 API Key（如服务端未开启鉴权可留空）。
3. 点击 **「🔌 保存并测试连接（自动获取模型）」**，确认连通并拉取模型列表。
4. 切回 **「模型」** 页，选好权限级别（只读 / 读写 / 执行），点选一个本地模型即可在本会话开启代理编排。

## 本地测试

```bash
npm test
```

## License

MIT
