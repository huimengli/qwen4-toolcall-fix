# qwen4-toolcall-fix

DSH (DeepSeek Harness) Host 插件：修复模型把工具调用误写进助手正文的问题——正文里出现调用 XML（function/parameter 标记）而没有产生真实工具调用，任务因此停摆。

## 原理

挂 `llm/stream` 瀑布流，流式扫描正文 `text-delta`。检出结构完整的调用块（且工具名已注册、未超单步上限）时，把该段改写为规范的 `block-start` / `tool-call-delta` / `block-end`（tool-call 块），agent-loop 随即按正常工具管线执行（含 `tools/pre-execute` 审批）。改写发生在会话日志提交之前，日志、投影与回放只含规范块，正文不再出现残留。

## 安装

本文件夹为自包含 ESM 包（无第三方依赖、无构建步骤）。用 DSH 插件管理工具安装：

    plugin_manager action=install_bundle target=<本文件夹绝对路径>

profile 级安装，立即生效（HMR），无需重启。注意：安装会链接本文件夹路径；移动或重命名文件夹后需重新安装。

## 配置

`cordis.patch.yml` 行内配置（全部可选）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| enabled | `true` | 总开关 |
| startTag / endTag | 内置标签 | 外层包裹标签（11/12 字符；见 index.js 的 TAG_OPEN / TAG_CLOSE，以字符码构造） |
| requireKnownTool | `true` | 仅改写工具名已注册的调用；未知工具按原文输出 |
| maxCallsPerStep | `16` | 每条模型流最多改写多少个调用 |
| maxBlockBytes | `65536` | 单个块超过上限时按原文输出 |
| providers | `[]` | 限定只对指定 provider 生效（空 = 全部） |

## 行为边界

- 结构不完整、非法、超上限的块或未知工具：按原文输出，绝不吞字。
- 仅修复今后的流式输出；不改写已提交的历史会话日志。
- 推理（reasoning）通道中的同类残留不处理（不会被执行，仅展示折叠）。
- 标签常量在源码中以 `String.fromCharCode` 构造（防止文本管道改写字面量）。

## 兼容性

- DSH v0.2.1-alpha.2 的 `llm/stream` 瀑布流 API（StreamChunk / ToolCallBlock）。
- 纯 Host 插件：无 UI、不注册工具。
