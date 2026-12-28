# Model Guard for Magpie

在 Magpie 网关上观察 Codex 的 `gpt-6.3-astra` 请求。平时继续在 Codex 里开任务，主线程和子代理照常工作。只有发现异常才额外调用模型。可选接入 [Agent Remote Control](https://github.com/w2hq/agent-remote-control)（ARC），在输出可能已进入任务时请求 Antigravity Neon 复核。

## 安装

配套安装器适用于登录图形桌面的 macOS 用户。需要正在运行的 [Magpie](https://github.com/yetone/magpie)、Node.js 24 或更新版本、npm、Python 3.10 或更新版本。确认 `magpie status --json` 成功，Codex 的请求已走本机网关，且 `~/.local/bin` 在 PATH 中。

先试用观察模式，检查真实流量能否匹配。这个模式不会拦截回复、修改路由或发起探针。

```sh
git clone https://github.com/whzxc/magpie-model-guard.git
cd magpie-model-guard
node setup.mjs install --observe
model-guard status
```

启用保护前，先缓存指定版本的 [lmfpd](https://www.npmjs.com/package/lmfpd)。评分时只使用本机缓存。下列命令会从你的 npm registry 获取并执行指定软件包，执行前请审查它。

```sh
mkdir -p -m 700 "$HOME/.magpie-model-guard/npm-cache"
FPD_NO_UPDATE_CHECK=1 npm_config_cache="$HOME/.magpie-model-guard/npm-cache" \
  npm exec --yes --ignore-scripts --package=lmfpd@0.0.1797840568792 -- fpd --help
node setup.mjs install
```

安装器会将插件复制到用户目录、在 Magpie 注册插件，并通过用户级 LaunchAgent 运行本地服务。只用 `magpie plugin add` 加载这个仓库时，默认仅观察，不会安装服务和 ARC 钩子。

## 可选的账号全局停用

默认只隔离可疑的 Astra 路由。如需在确认异常后停用本机 Magpie 中的整个 Codex 账号，运行以下命令。停用会影响所有经此网关使用该账号的模型和客户端，与路由隔离是否成功无关。

```sh
node setup.mjs install --disable-confirmed
model-guard status
```

`disableConfirmed` 为 `true` 时，`disableConfirmedSince` 是本次开启的 Unix 毫秒时间。只有从此时起新发生、经过 L1 和 L2（必要时还有 L3）且探针完成并判为 `confirmed` 的主事件才会触发。观察记录、可疑或证据不足的事件、关联事件和历史记录都不会触发。重复安装保留开关和起始时间。`node setup.mjs install --no-disable-confirmed` 可单独关闭此功能。切换到观察模式或卸载也会关闭，重新开启时重新计时。

此功能需要 Magpie 支持 `gateway-key admin <id> local` 和本机管理接口。服务按账号摘要核对唯一目标，已停用时跳过写入。需要停用时，服务创建一个随机命名的临时密钥，授予本机管理权限，仅向回环地址发送停用请求，随后删除密钥并核实删除结果，再读回账号状态。进程中断后优先清理遗留的密钥。

Magpie 对主账号可能只执行暂停，也可能拒绝停用最后一个可用账号。若读回时开关仍为开启，Model Guard 会报告停用未核实，继续保留路由隔离并按计划重试。请核对 Magpie 中该账号的状态。插件不会切换客户端登录或删除账号。

`model-guard status` 的 `accountDisable` 显示待处理任务 `pending`、重试耗尽的任务 `failed`、尚未核实删除的密钥名称 `cleanup` 和最近一次结果 `last`。用 `model-guard show ID` 查看事件记录。核实停用后记录 `account-disabled`，其中 `disabled` 表示本次停用，`already-off` 表示读回时已停用。失败记录 `account-disable-failed` 和原因，服务在 1 分钟、5 分钟后各重试一次。若提示密钥清理失败，请立即用 `magpie gateway-key list` 核对 `cleanup` 中的完整名称，若仍存在，用 `magpie gateway-key remove <id>` 删除对应密钥并再次核对。清理未核实前暂停其他全局停用。重试耗尽后请手动检查账号状态。

## 接入 ARC

使用 ARC 0.9.66 或更新版本。Codex 需要支持并启用原生 hooks。以下命令会备份用户级配置，添加并验证六个指向已选 ARC 可执行文件的命令钩子。安装前请确认这两个可执行文件的来源。如果你使用桌面版 Codex，请将 `--codex` 指向该客户端实际使用的可执行文件。

```sh
node setup.mjs install --arc "$(command -v arc)" --codex "$(command -v codex)"
node codex-hooks.mjs status --codex "$(command -v codex)"
arc guard status
```

需要自动复核时，在目标工作区以外保存插件源码，并将下面的工作区路径替换为你授权访问的目录。确保 ARC 已能使用 Antigravity。启用 `--neon` 表示允许将事件元数据提供给 Neon，并允许它在复核时读取关联会话、变更和验收证据。它会收到只读复核指令。复核工具的实际权限由本机 Agent 环境管理。

```sh
node setup.mjs install --neon "/absolute/path/to/workspace" --handoff
```

`--handoff` 允许在已确认异常、隔离成功、另一个账号出现正常采样、Neon 明确建议修复、仅涉及单一会话且 ARC 已看到对应轮次终止时，发起新的 Astra 任务。接力提示将工作限制在原授权范围内的本地可逆修复和验证。需要桌面端决策时可在 ARC 中处理。不会自动解除原会话的限制。

配合 ARC 0.9.68 或更新版本，已送达的异常仍会限制工具调用。在 macOS 和 Linux 上，原回合换号后，如果能核实当前请求采样正常、异常账号已隔离且没有额外风险，允许用 `/bin/cat` 或带 `-n` 的 `/usr/bin/head`、`/usr/bin/tail` 读取本轮异常前已引用过的 `runs/<项目>/<批次>/` 下的本地数据文件。每次只读一个绝对路径，最多放行八次。写入、网络访问、复合命令和无法归属的请求仍受限。保护不会自动解除。

对能明确关联的单次异常，插件等待原回合结束再请 Neon 核对最终结论。五分钟后仍未收到结束信号时，会提醒并仅请求只读复核。Neon 判定可以保留时无需接力。建议修复时，仍要确认原回合已结束且满足其他接力条件。

重复安装沿用已配置的 ARC、Neon 与接力选项。修改或退出这些授权时，先卸载，再按所需选项安装。已有会话可能仍使用旧的 hooks 配置，建议新开一个任务并检查 `arc guard status` 中的时间戳。

## 发生异常时

接入 ARC 后，macOS 通知中心会以 Agent Remote Control 的名义发送 Model Guard 提醒，显示拦截或隔离结果、复核进度和八位事件短号。点击通知会唤起 ARC 主窗口。请在系统设置中允许 ARC 发送通知。若 ARC 不可用或权限被拒，发送失败会写入事件记录。仅未接入 ARC 的独立安装使用系统脚本通知。

- **L0** 检查流式响应开头及结尾的 `top_p`，同时识别显式的模型名变化。请求主动指定 `top_p` 时跳过这项判断。开头已经异常且尚未输出时，将响应替换为失败事件，请求客户端在 3 秒后重试。选择账号、重试次数和是否继续由 Magpie 与 Codex 控制。
- **L1** 网关按匿名账号引用跳过可疑的 Codex Astra 路由。服务使用短期、限定账号和模型的 Magpie 密钥，在回环地址发送一次合成文字和一次合成音频检查。并发命中共享探测结果。
- **L2** 用三份独立的合成数字样本做指纹匹配。记录检测器版本、指纹库标识、阈值和原始样本。Luna 首位权重至少 90% 且 Astra 组不超过 5% 时，结合异常的 L1 信号判为 `confirmed`。匹配权重不能直接换算成识别准确率。
- **L3** 当信号和指纹冲突时，用另一个可用账号做同题对照，并核实对照结果。发生拒绝、超时、证据不全或对照异常时，保留具体原因。未复现和证据不足都会保留原始异常及隔离，供操作者决定是否恢复。

如果异常直到流结束才出现，ARC 可限制关联会话后续触发 `PreToolUse` 的工具。已经执行的命令、仍在运行的程序、已有 PTY 输入及在检测前发出的工具调用可能产生副作用。此时应先查看复核结果。Magpie 的插件执行失败、日志限流、异步回调丢失和 Codex hooks 超时都可能造成遗漏。没有经过本机网关的请求不在覆盖范围内。

## 查看和恢复

```sh
model-guard status
model-guard accounts
model-guard list
model-guard show ID
arc guard show ID
arc guard result ID
arc guard recovery ID
```

把 `ID` 替换为完整事件 ID。`model-guard show` 也可使用通知中的八位短号，遇到重名时请用完整 ID。`status` 给出后台服务心跳、最近 24 小时内网关请求和完成回调的匹配数、缺失信号及未结案事件。`expected` 表示完成采样符合预期且没有已知缺口。`notifications` 和 `lastNotification` 分别显示通知渠道和最近发送结果。成功表示渠道已接受请求，横幅显示还受系统设置和专注模式影响。

`unknownByKind` 按请求类型列出未知项的数量、时间范围及作用范围。输入预测、标题和会话描述等辅助请求归入 `auxiliary`。缺少这类采样时只保留记录，不派发复核、不限制会话，也不作为任务恢复的证据。首次安装前的请求没有可追溯的插件信号。切换账号后观察到的正常请求只说明该会话出现了新的正常采样。

Magpie 内部生成上下文摘要时可能绕过插件，账号隔离也可能对这类请求无效。这些 `compact` 请求保留为 `unknown`，单独出现不会触发额外调用。若分级检测确认账号异常，插件会查找从上次正常采样起与风险时段重叠的同账号缺失记录，最早追溯到启用后仍留存的用量记录。`show` 将它们列在 `risks`，与实际异常 `alerts` 分开。启用 ARC 和 Neon 后，关联会话会被限制并送复核。涉及未知采样的事件不会自动发起修复。复核开始后新发现的风险会单独关联原事件，沿用该账号的检测结果。

- `model-guard resume ID` 解除此次事件对会话的限制，保留账号隔离。
- `model-guard release ID` 结案并解除本事件设置的隔离。其他事件仍引用此账号时继续隔离。此操作和卸载都不会重新启用已停用的账号。需要恢复时请在 Magpie 中手动启用。
- `model-guard uninstall` 移除自己注册的 Codex 钩子、Magpie 插件、登录服务和命令入口。保留本机记录、安装副本、配置备份和 npm 缓存。卸载后不再保护后续请求。重新安装前请核对已有隔离。

## 数据

事件保存在 `~/.magpie-model-guard`，保留账号摘要、路由元数据、合成探针题目和回答、判定及处置记录。普通请求元数据保留 14 天，事件关联证据继续保留。ARC 使用自身的私有状态目录，记录请求、会话、线程、轮次和工具标识。插件无需保存业务提示词、业务回复、工具参数或凭据。原生会话、复核正文和接力结果由相应 Agent 及 ARC 的现有记录管理。

验证过的客户端组合为 macOS、Magpie 0.1.7760、0.1.7838 与 Codex CLI 0.180.0 系列。升级客户端后应先检查观察模式和钩子信任状态。

MIT License.
