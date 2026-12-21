# 灵感墙 · dsh-idea-wall

给 DeepSeek Harness 加一面便签墙：把念头贴上去，停笔几秒它自己读一遍，把想法摊成一张思维导图；决定留下的进抽屉，决定不留的进黑盒。

A sticky-note wall for DeepSeek Harness. Write a thought, stop typing, and the plugin reads it and expands it into a mind map. Keep it, or drop it into a black box you don't have to look at.

![灵感墙：左边标题树与便签墙，中间是便签卡片，右边是阅读器与思维导图](assets/screenshot-1.png)

## 它做什么

灵感墙不是「记下来就完了」的笔记。它的重点在第 4 步：**读一遍**。

1. 建一个标题（文件夹）——标题可以嵌套，也可以拖到别的标题下面。
2. 贴一张便签，写下还没想清楚的东西。
3. 停笔。默认停 5 秒，插件把你写的内容连同这张便签的历史一起读一遍。
4. 读出结果变成图：**核心节点是这一遍的总结**，往外是几个分支（可以继续追问的方向），点分支就地展开细节。
5. 读完之后你选：**留下**，正文写进抽屉（一个便签一个目录，`note.md` + `meta.json`）；**不留**，正文进黑盒，界面上只剩标题和「掀盖」。
6. 留下的便签可以让它生成一段定稿总结（标题、一句话结论、分节正文），复制走或者留在便签里。

## 界面

三栏，都能拖：

| 区域 | 内容 |
| --- | --- |
| 标题树 | 全部 / 各标题（多层，带便签数）/ 没想过 / 黑盒；底部是封存区 |
| 便签墙 | 便签卡片：标题、正文预览、「核心」一行、右下角多久以前 |
| 阅读器 | 标题、正文、思考 / 留下 / ⋯（重新读、复制正文、不留）、思维导图、定稿 |

- 两条竖分隔线（标题树 ⇄ 便签墙、便签墙 ⇄ 阅读器）和一条横线（标题树 ⇄ 黑盒）可拖动；双击任一条回到默认布局。
- 标题树、黑盒都能折叠成窄条；尺寸和折叠状态存在浏览器 `localStorage`（`dsh-idea-wall.layout.v1`），刷新和重载插件后保持。

## 「读一遍」什么时候触发

这是这个插件唯一需要解释的机制，因为它决定你写字的时候会不会被打断：

- **自动**（默认）：最后编辑之后安静 `quietMs`（默认 5000ms，面板里 1–300 秒可调）才开始读；如果这期间你还在打字（最近一次按键距今不到 `guardMs`，默认 800ms），它会重新等。**先落盘，再读**——读到的永远是你已经写下的文本。
- **手动**：只有点「思考」才读，改多少字都不会自己跑。
- 每次真的读之前，宿主会比对正文指纹：**内容和上次读过的一模一样就不重复读**，省模型调用；不足 8 个字符也不读。

## 黑盒

选「不留」的便签正文搬进 `blackbox/`，面板上只留标题和「掀盖」，默认不下发正文。掀盖才能再看一眼，看完可以改成「留下」。在抽屉里删掉的便签会在黑盒留一个「已经没了」的空位——删掉的是内容，不是记忆。

## 权限与路由准入

插件对宿主暴露了四条同源 HTTP 路由，全部在 `/api/idea-wall/` 下：`state`（读墙）、`call`（所有操作）、`backup`（下载备份）、`restore`（上传还原）。

- 每条路由注册时都显式声明 `auth: 'required'`，由 DeepSeek Harness 的 WebServer 在进入 handler 之前做准入：来源检查（Host / Origin / Sec-Fetch-Site，防 DNS rebinding 与跨站请求）和浏览器凭据校验（经 `connection` 的登录会话）。没通过的请求由宿主直接挡下（401 / 403 / 503），不会到达插件代码。
- 需要 DeepSeek Harness **≥ 0.2.3**（`package.json` 的 `engines.dsh` 已声明 `>=0.2.3`）。旧宿主不认识路由的 `auth` 字段，会直接调用 handler 而不传已准入的 `PeerScope`；这种情况下插件自己的 `admitted()` 守卫会拒绝执行并返回 `503`（`error: "admission-unavailable"`），不读也不写任何便签。
- 准入发生在方法检查、读请求体、加载数据之前。插件不提供匿名入口，也没有绕过准入的开关。

## 备份与还原

- **一键导出**：把当前全部数据（标题树、层级、便签正文、每张便签的阅读历史与导图、定稿总结、黑盒条目、思考节奏设置）打成**一个 JSON 文件**，写到数据目录的 `backups/` 下，同时触发一次浏览器下载。导出过程只读，不改现有数据。
- **还原**：`replace` 整盘换入（备份优先，当前比备份多的条目会被删掉）；`merge` 只把备份里的便签加进来，不删任何东西。还原前自动先给当前数据做一份备份，还原错了还能回来。
- **数据量大时**：导出把整份数据序列化成一个缩进 JSON 一次写入（临时文件 + rename，写一半不会留坏文件）；面板的备份列表只渲染最近 20 份，**磁盘上的旧备份不会自动删除**，要不要清理由你决定——这样备份永远不会在你不知情的时候消失。还原是整表读进内存再落盘，几千条以内不会有明显停顿。

备份文件的形状（`format: "dsh-idea-wall.backup"`，`version: 1`）：

```jsonc
{
  "format": "dsh-idea-wall.backup",
  "version": 1,
  "app": "dsh-idea-wall",
  "exportedAt": "2026-12-12T12:00:00.000Z",
  "counts": { "folders": 4, "ideas": 11, "drawer": 6, "blackbox": 5, "ghosts": 0 },
  "settings": { "mode": "auto", "quietMs": 7000, "guardMs": 900, "autosaveMs": 700 },
  "folders": [ { "id": "…", "name": "工作", "parentId": null, "group": null, "count": 3, "dir": "工作", "path": ["工作"] } ],
  "ideas": [ { "id": "…", "title": "…", "noteText": "…", "folderId": "…", "scope": "drawer", "rev": 3, "reads": 2, "tree": { "…": "…" }, "summary": { "…": "…" } } ],
  "ghosts": [ { "id": "…", "title": "已经没了", "exists": false } ]
}
```

便签条目是完整快照（正文、`rev`、阅读历史、思维导图、定稿总结、封存状态都在），所以 `replace` 还原回来的便签与备份那一刻逐字相同——包括黑盒里那些「不要看」的正文。

## 给 agent 的工具

插件向对话注册了四个工具，所以你也可以直接说「记一下……」「灵感墙上有哪些」「以后改成手动思考」「备份一下灵感墙」：

| 工具 | 作用 |
| --- | --- |
| `idea_wall_capture` | 贴一张便签（`noteText` 必填，`title`、`folder` 可选；文件夹不存在会建） |
| `idea_wall_read` | 读墙（`includeSealed` 默认 false，黑盒只给标题；`folder` 可只看一个标题） |
| `idea_wall_settings` | 读/改思考节奏（`mode`、`quietMs`、`guardMs`） |
| `idea_wall_backup` | `export` / `list` / `restore` 备份与还原 |

## 安装

从插件市场一键安装，或者手动装：

```sh
# 在目标 profile 里
dsh plugin add dsh-idea-wall@0.1.2
```

需要 DeepSeek Harness ≥ 0.2.3。从更早的版本升级：宿主先升到 0.2.3 或更新，再升级插件。

手动（不走包管理器时）：把仓库放进 profile 的 `node_modules/dsh-idea-wall`，在 profile 的 `package.json` 里加依赖，并把包名加进 `dsh.profile.bundles`，然后重启 Harness。

装完左侧栏「全局面板」会多一个「灵感墙」入口。

## 配置

在 profile 的插件配置里（都可不写）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `model` | 宿主默认模型 | 想固定用某个模型来读 |
| `dataDir` | `%APPDATA%\DeepSeek Harness\idea-wall` | 数据目录（抽屉、黑盒、备份都在这里） |
| `thinkMode` | 不写 | `auto` 停笔即读 / `manual` 只认按钮；不写就由面板里选 |
| `thinkQuietMs` | `5000` | 停多久算读完（1000–300000） |
| `thinkGuardMs` | `800` | 打字闸门（0–5000，且必须短于 `thinkQuietMs`） |

## 数据在哪

```
<dataDir>/
  settings.json          # 思考节奏
  backups/               # 备份文件（保留最近 20 份）
  drawer/
    folders.json         # 标题树（含 parentId / group）
    ideas.json           # 抽屉索引
    <标题>/<便签目录>/    # note.md + meta.json（正文、导图、阅读历史、定稿）
  blackbox/
    ideas.json           # 封存索引
    <id>.json            # 封存正文（掀盖才下发）
    tombstones.json      # 删掉的便签留下的空位
```

`note.md` 就是你的正文，可以单独拿走；`meta.json` 是这张便签的完整状态。

## 开发与自检

```sh
node --check lib/client.js            # 语法
node --test scripts/admission.test.mjs # 路由准入（node --test 在受限沙箱会派生失败，等价于直接 node scripts/admission.test.mjs）
node scripts/selftest.mjs <临时目录>   # 不开 GUI 跑一遍：建档 → 指纹 → 读 → 留下/不留 → 定稿
```

`selftest.mjs` 只读写在临时目录里，不碰你的真实数据。

## 已知边界

- 前端只用宿主提供的 React 与 slot API，没有自己的依赖；`@deepseek-ai/schemastery` 是 peer 依赖（宿主自带 3.x）。
- 备份是 JSON 单文件，不做压缩与加密；要存到别处请自己复制 `backups/` 里的文件。
- 黑盒只是「界面上不下发正文」，不是加密——正文仍在你自己机器的 `blackbox/` 里。

## 更新日志

### 0.1.2（2026-12-21）

- 接入 DSH 路由准入：四条 `/api/idea-wall/*` 路由全部显式 `auth: 'required'`，由宿主校验来源与登录凭据后才进入 handler；handler 另加 fail-closed 守卫，拿不到已准入的 `PeerScope` 时返回 503，不读不写任何数据（兼容旧宿主时的兜底）。
- `package.json` 声明 `engines.dsh: ">=0.2.3"` 并升至 0.1.2；新增 `scripts/admission.test.mjs` 覆盖「声明 required / 无 Peer 拒绝 / 有 Peer 正常 / 准入先于方法与数据」。
- 修复：`/call` 或 `/restore` 收到格式不合法的 JSON 请求体时，解析异常在事件回调里变成未捕获异常，会把整个 Harness 进程带崩。现在只让这一个请求得到 `400 bad-request`，进程与其他会话不受影响；补充了回归测试。
- README 增加「权限与路由准入」一节。

### 0.1.1（2026-12-13）

- 修复：生成总结后点「留下」，总结文字会消失。现在点「留下」不再清空，刷新页面或重载插件后仍在。
- 总结改为结构化渲染（标题、导语、小节），并同时写进抽屉里的 `note.md`（正文 + 思考树 + 定稿），档案可以离线阅读。
- 之前已经生成过、但一直显示不全的总结，升级后直接就能看到。

### 0.1.0（2026-12-12）

- 首个公开版本：便签墙、停笔自动读、思维导图、抽屉与黑盒、单文件备份与还原。

## License

MIT © Why1000
