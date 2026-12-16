# 发布流程规则（RELEASE PROCESS）

> 本文件是**发布操作的红线规则**，任何一次对外发布（npm / GitHub Release）都必须遵守。

## 铁律：发布前必须人工确认

**任何版本（正式版 / 补丁版）在推 tag、npm publish、创建 GitHub Release 之前，必须先向仓库所有者（wenbin-wb）确认，得到明确同意后才可执行。**

原因（2026-09-01 教训）：v2.10.0 发布时未先确认就自行完成了 合并 → 打 tag → 推送 → npm publish 全流程，随后发现发布说明措辞需要修订，而 npm 不允许覆盖已发布版本，只能再补 v2.10.1 修正，造成不必要的版本噪音。

### 确认清单（发布前发给所有者）

1. **版本号**：下一个版本号（如 `v2.10.1`）是否认可？
2. **发布说明（releaseNotes / CHANGELOG）**：内容是否准确？是否只包含用户可感知的变更（新功能、真实修复），不包含开发过程细节？
3. **发布范围**：npm 发布 + GitHub Release + tag，是否全部执行？

得到「可以发布」的明确回复后，才允许执行发布动作。

## 发布流程

1. **改版本**：`package.json` 的 `version` + `releaseNotes`
2. **写 CHANGELOG**：`CHANGELOG.md` 顶部新增对应版本条目
3. **构建与测试**：
   - `npm run build:client`（**必须**：客户端产物要与源码同步，`npm test` 有一项断言会校验产物内嵌的 CSS 与源码逐字一致）
   - `npm test` + `npm run lint`
   - `npm run verify:mobile-ui`（**发布前必做**：跑真实 GUI 的移动端行为验收，9 个套件（清单以 `test/browser/run-all.mjs` 的 SUITES 为准）。需要 dsh web 正在运行；Chrome 路径可用 `PUPPETEER_EXECUTABLE_PATH` 指定。它不在 CI 里跑，因为 CI 没有宿主）
   - `npm run build:banner`（**仅当 `docs/screenshots/` 素材有变、需要重出 README banner 时执行**；输入没变时应跳过，否则只会产生 JPEG 重编码噪声。注意该脚本默认 Chrome 路径是写死的 Windows 路径，需用 `PUPPETEER_EXECUTABLE_PATH` 覆盖）
   - `npm run build:lark`（**仅在需要重建飞书 vendor bundle 时执行**。它用当前 esbuild 重新打包 `lib/feishu/lark-bundled.mjs`，产物会随 esbuild 版本漂移；**不要放进 `prepack`**，否则每次 `npm publish` 都会让线上 tarball 里的 vendor 文件与 tag 里的不一致）
4. **提交**：合并到 `main`（fast-forward），提交信息 `release: vX.Y.Z — ...`
5. **打 tag**：`git tag vX.Y.Z && git push origin vX.Y.Z`（触发 GitHub Actions 自动创建 Release）
6. **npm 发布**：`npm publish`（prepack 自动构建产物）
7. **发布后校验**：按下一节「发布后校验（必做）」逐条核对，**全部通过才算发版完成**

## 发布后校验（必做）

> 事故（v2.17.11）：另一台机器完成了 合并 → 打 tag → GitHub Release，但 **`npm publish` 没执行**。
> GitHub Release 页面看起来「已发布」，实际 registry 上仍是 `2.17.10`，线上用户「检查更新」完全看不到新版本，
> 直到有人手动核对才发现。**GitHub Release 存在 ≠ npm 已发布**，两者必须分别校验。

逐条执行，命令里把 `X.Y.Z` 换成本次版本。本清单已在 v2.17.11 上实测可用（含 5 条命令的真实输出）：

```bash
# 1) tag 与提交必须一致（**打完 tag 后立即执行**；之后再提交新 commit，
#    --exact-match 会失效但不代表 tag 有问题，此时改用下一行的 rev-parse 比对）
git fetch --tags origin
git describe --tags --exact-match HEAD          # 应输出 vX.Y.Z
git rev-parse "vX.Y.Z^{commit}" && git rev-parse HEAD   # 两者应相同
git ls-remote --tags origin "vX.Y.Z"

# 2) npm 版本必须是新版本，且 latest 指向它（v2.17.11 就是漏了这一步）
npm view @wenbin_wb/dsh-bridge version          # 应输出 X.Y.Z
npm view @wenbin_wb/dsh-bridge dist-tags --json # latest 必须等于 X.Y.Z

# 2b) 本机 npm 可能命中代理/缓存而假报 404 或旧版本（v2.17.13 实测）：
#     此时不要据 npm view 下结论，直接用 registry API 交叉验证（无本地缓存）
node -e "fetch('https://registry.npmjs.org/@wenbin_wb%2Fdsh-bridge/X.Y.Z',{headers:{'cache-control':'no-cache'}}).then(r=>r.json()).then(j=>console.log(j.version, j.gitHead))"
curl -s "https://registry.npmjs.org/-/package/@wenbin_wb%2Fdsh-bridge/dist-tags"   # {"latest":"X.Y.Z"}

# 3) registry 上的 releaseNotes 必须是本版内容（面板「更新亮点」读的就是它）
node -e "fetch('https://registry.npmjs.org/@wenbin_wb%2Fdsh-bridge/X.Y.Z').then(r=>r.json()).then(j=>console.log(j.releaseNotes))"

# 4) GitHub Release 存在、非草稿/预发布、正文非空
gh release view vX.Y.Z --repo wenbin-wb/dsh-bridge --json isDraft,isPrerelease,body \
  --template '{{.isDraft}} {{.isPrerelease}} {{len .body}}'

# 5) 线上 tarball 冒烟（确认 prepack 产物真的进了包：client bundle 与 vendor bundle）
tmp=$(mktemp -d) && cd "$tmp" && npm init -y >/dev/null \
  && npm i @wenbin_wb/dsh-bridge@X.Y.Z --no-audit --no-fund \
  && node -e "console.log(require('@wenbin_wb/dsh-bridge/package.json').version)" \
  && ls node_modules/@wenbin_wb/dsh-bridge/client/client.js \
        node_modules/@wenbin_wb/dsh-bridge/lib/qq/qqbot-bundled.mjs
```

处置规则：

| 现象 | 处置 |
| :--- | :--- |
| npm 上没有该版本（`404`） | **补执行 `npm publish`**；不要重新打 tag、不要 bump 版本 |
| `npm view version` 是旧版本 / `latest` 没更新 | 同上传补发；确认 `publishConfig.access=public` 与登录账号 `wenbin_wb` |
| 重复 `npm publish` 报 `E409 Cannot publish over previously staged version` | 说明该版本**已存在**（可能已发布但本机还看不到）。**立即停止重试**，按 2b 用 registry API 确认版本、`gitHead`、`dist.shasum` 是否与本次 tag 一致；确认后按已发布处理 |
| registry `releaseNotes` 仍是上一版 | 说明发版前漏改 `package.json`；npm 不可覆盖 → bump 补丁版本重发 |
| tag 指向错误提交 | 删除并重建 tag（`git tag -d` + 远端删除后重推），**npm 未发布前**才可这样修 |
| Release 缺失或为 draft | 重跑 `release.yml`（或手动发布），npm 侧不受影响 |

> registry 存在**传播延迟**（实测 v2.17.11 从 `publish` 成功到可查询约 2 分钟后才可见）。`npm view` 立刻看到 404 时先等 2–3 分钟再重试，不要急着重复 publish（会因版本已存在而失败）。
>
> 另一种更隐蔽的情况（v2.17.13 实测）：本机启用 fake-IP 透明代理时（域名解析落在 `198.18.0.0/15`），`npm view` 的 packument 请求会被代理/缓存污染，**持续**返回 404 或旧 `latest`，而 registry 上其实早已发布成功（`PUT 202` + `dist.shasum` 与本地一致）。此时以 2b 的 registry API 结果为准；必要时 `npm cache clean --force` 后再查。

## releaseNotes 格式规范（更新提示用）

`package.json` 的 `releaseNotes` 会被插件「检查更新」直接展示在面板里（`lib/index.js` 的 `checkVersion()` 从 npm registry 读取 → 客户端 `formatReleaseNotes()` 归一后渲染），因此**格式必须固定**，否则旧格式会在卡片里挤成一坨：

1. **第一行**：`【vX.Y.Z】`（版本前缀，只此一处；客户端渲染时会自动去掉，不重复显示）；
2. **其后每行一条**：以 `• ` 开头，一条一句话、**不超过 50 字**，最多 **5 条**；
3. 只写**用户可感知**的变更：新功能 / 真实修复；不写内部重构、不写 issue 编号、不写开发过程；
4. 允许的强调：直接写文字，不要用 `**加粗**`、`##`、表格、链接等 Markdown 语法（卡片按纯文本渲染）；
5. 多条目用换行分隔（客户端 `white-space: pre-line` + 归一化逻辑兼容旧的一整段写法，但新版本一律按本规范写）。

---

## 发布说明写作规范

- ✅ 只写**用户可感知**的变更：新功能、真实修复（用户报告的问题）
- ❌ 不写开发过程中自己引入又修复的内部 bug
- ❌ 不罗列内部重构/清理细节（一句话概括即可）
- ✅ 修复类条目建议**合并成一条概括**，不逐条展开技术实现

## 注意事项

- npm **不允许覆盖已发布版本**（403）。发布后发现说明要改，只能 bump 补丁版本——所以发布前确认说明尤其重要。
- `release.yml` workflow 只创建 GitHub Release，npm 发布是手动步骤，**不要漏**。v2.17.11 就是只做了 tag + Release、漏了 `npm publish`，线上一直停在 2.17.10（详见「发布后校验（必做）」）。
- **GitHub Release 存在 ≠ npm 已发布**：两者是独立步骤，必须分别校验（tag/Release 由 workflow 自动建，npm 靠人执行）。
- 发版后如发现问题，走补丁版本（`vX.Y.Z+1`），不要尝试覆盖。
- 多台机器发版时，先 `git fetch --tags && git checkout main && git pull --ff-only`，确认 `HEAD` 恰好是目标 tag、工作区干净，再执行 `npm publish`——避免在旧代码或脏工作区上发布。
