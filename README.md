# qwen4-toolcall-fix

DSH (DeepSeek Harness) Host 插件：修复模型把工具调用误写进助手正文的问题——正文里出现调用 XML（function/parameter 标记）而没有产生真实工具调用，任务因此停摆。

## 原理

挂 `llm/stream` 瀑布流，流式扫描正文 `text-delta`。检出结构完整的调用块（且工具名已注册、未超单步上限）时，把该段改写为规范的 `block-start` / `tool-call-delta` / `block-end`（tool-call 块），agent-loop 随即按正常工具管线执行（含 `tools/pre-execute` 审批）。改写发生在会话日志提交之前，日志、投影与回放只含规范块，正文不再出现残留。

流式关键点（v1.2）：thinking 模型会在正文流里穿插 `reasoning-delta`。插件遇到穿插时**只吐开始标签之前的正文**，保留在途的半截调用块等正文续到；只有流末 `finish` 与适配器正文块边界（`block-start`/`block-end`）才整块吐出（此时半截块按原文输出，不吞字）。

## 标签识别（v1.2 模式匹配，不再假定定长字面量）

外层开始标签模式：开括号 + 空白/垃圾* + `tool` + 可选分隔（`_` / `-` / 空白）+ `call` + 可选复数 `s` + 垃圾* + 闭括号；结束标签同模式加斜杠。因此下列写法都能识别：

- 规范 11 字符开始 / 12 字符结束标签（`tool_call`，见 `index.js` 的 `TAG_OPEN` / `TAG_CLOSE`，以字符码构造）
- 无下划线写法（`toolcall`）、连字符写法（`tool-call`）、复数（`tool_calls`）
- 大小写不敏感；全角 / 数学角括号 / CJK 括号等同形单字符
- 标签内与结构元素之间的空白、居中点、零宽、BOM、NBSP、全角空格

内层：`function=名称` … `/function`；`parameter=名` 值 `parameter` 闭合；参数值未逐个闭合时自动闭合（撞下一个开标签或函数/外层闭合）。工具名与参数名允许 `A-Za-z0-9_.-`（覆盖形如 `tools.call`）。

## 安装

本文件夹为自包含 ESM 包（无第三方依赖、无构建步骤）。用 DSH 插件管理工具安装：

    plugin_manager action=install_bundle target=<本文件夹绝对路径>

profile 级安装。**代码变更后需重启 dsh** 才能加载新代码（bundle 为 `link:` 源）；首次安装可即时生效。注意：安装会链接本文件夹路径；移动或重命名文件夹后需重新安装。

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

- 结构不完整、非法、超上限的块或未知工具：按原文输出，绝不吞字（`invalid` 逐字吐出，不按定长切片）。
- 流末仍未闭合的半截块按原文输出（无解），不吞字。
- 仅修复今后的流式输出；不改写已提交的历史会话日志。
- 推理（reasoning）通道中的同类残留不处理（不会被执行，仅展示折叠）。
- 标签常量在源码中以 `String.fromCharCode` 构造（防止文本管道改写字面量）。

## 兼容性

- DSH v0.2.1-alpha.2 的 `llm/stream` 瀑布流 API（StreamChunk / ToolCallBlock）。
- 纯 Host 插件：无 UI、不注册工具。

## 版本

- v1.0（2026-12-06）：定长字面量标签 + 流式扫描，首版单元测试 9 组。
- v1.1（2026-12-07）：宽容解析（同形括号、结构垃圾、大小写、参数自动闭合、流式前缀）。重启后仍泄漏。
- v1.2（2026-12-07）：根因修复两处——(A) 穿插 `reasoning-delta` / `usage` 不再冲掉在途半截调用块（qwen4-35b-a3b 为 thinking 模型，正文流穿插思考，v1.1 必漏）；(B) 外层标签改为模式匹配 + 前缀模式判定，去掉定长切片假设。测试 3 轮共 106 断言全过（`tests/2026-12-07-12-26-00`），含 9 段真实泄漏原文与穷举分片。
