# 飞书 SDK 本地留档与集成选择

本目录保存飞书官方文档/SDK 的快照，供改动 `lib/feishu/` 时按需查阅；不自动进入智能体上下文。

## 权威来源

- **API 与类型**：`channel-sdk-0.7.1-types.d.mts`（`@larksuite/channel` 类型快照）最权威；其次是 `README.zh.md` / `README.en.md`（SDK README）。
- **平台事实**：`official-*.md` 是官方文档原文快照，字段表与限制不复述在本文件。
- **版本**：以 `package.json` / `package-lock.json` 为准；升级 SDK 后运行 `node scripts/bundle-lark.mjs`，CI 会校验 `lib/feishu/lark-bundled.mjs` 同步。

## 关键设计决定（改动前先读）

1. **出站一律用 `chat_id`（`oc_…`）**：飞书已限制按用户 `open_id` 主动发消息（HTTP 200 + `code=230101`，issue #72）。`open_id` 仅用于身份（白名单、审批决议者校验）。回归见 `test/feishu-service.test.mjs`。
2. **媒体用 `Buffer` 而不是本地路径**：`allowedFileDirs` 只能构造期设定，而工作区目录运行期可变；路径安全由会话桥的 `SEND_FILE` 白名单负责。
3. **`safety.chatQueue.cardActions: 'separate'`**：审批卡片点击与消息处理共用会话队列会在“消息处理等待卡片点击”时互锁；决议者校验由本仓库 `_handleAction` 负责。
4. **不使用 SDK 白名单（`dmAllowlist`/`groupAllowlist`）**：桥内 `allowFrom` 有“首条消息自动授权 + 群聊可配自动授权”语义，SDK 门禁会在桥看到消息前丢弃首条消息。
5. **不使用 `includeRawEvent` / `resolveChatMode` / `resolveSenderNames`**：保持载荷精简、避免额外 `chat.get` 调用。
6. **`sendChunkDelayMs` 仍是首片打字机步进**：SDK 的 `streamThrottleMs` 对 `setContent` 无效，首片仍由桥逐段覆盖。

## 已知边界

- `registerApp` 创建的权限/事件订阅随确认页一次性生效，可用范围由用户在确认页决定。
- 执行层能力（飞书 CLI：文档/日历/表格/邮件/任务）与远程访问桥无关，未接入。
- 视频/音频按文件下载并投喂本地路径；转写需另行接入。
- `channel.onRawEvent` 可接未来事件，但会绕过 SDK 入站防护。

## 刷新快照

```bash
# 官方文档（.md 后缀才是纯 Markdown）
curl -sL "https://open.feishu.cn/document/mcp_open_tools/integrating-agents-with-feishu/overview.md" -o official-1click-create-overview.md
# SDK README 与类型
base=https://raw.githubusercontent.com/larksuite/channel-sdk-node/main
curl -sL "$base/README.zh.md" -o README.zh.md
npm pack @larksuite/channel@<version> && tar -xzf larksuite-channel-*.tgz && \
  cp package/dist/index.d.mts channel-sdk-<version>-types.d.mts
```
