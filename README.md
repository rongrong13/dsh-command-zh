# dsh-command-zh

DeepSeek Harness 插件：把已安装插件的**斜杠命令说明**翻成中文并写回插件文件，让输入 `/` 的候选列表右侧显示中文。

**In English** — a DSH plugin that translates the slash-command descriptions of installed plugins into Simplified Chinese and writes them back into the owning plugin files, so the `/` command menu reads in Chinese. Re-running it after a plugin upgrade restores the Chinese text with zero tokens, because translations are cached.

**想找这个插件时**：DSH 插件 · 命令说明中文 · 斜杠命令汉化 · 命令菜单本地化 · 插件简介翻译 · `/cmd-zh` · slash command descriptions in Chinese · localize the DSH command menu · translate DSH plugin descriptions · Chinese i18n for DeepSeek Harness.

插件升级会把文件重新解包、翻译退回英文——这时再运行一次本插件即可恢复，且**不花 token**（译文有缓存）。

## 效果

安装前，命令列表右侧显示的是插件源码里的英文原文：

![安装前：命令列表右侧为英文说明](https://files.catbox.moe/aqmley.png)

运行 `/cmd-zh` 并按 unlag 刷新（或重启）后：

![安装后：命令列表右侧为中文说明](https://files.catbox.moe/o8pqdt.png)

对比里能看到 `/cmd-zh` 自己也在列表中，说明它只多占一行，其它条目只是换了说明文字。

> 两张截图托管在 catbox.moe；若外链失效，用自己的截图替换上面的图片地址即可。

## 安装

三种方式任选：

1. **Plugins → Add plugin**，选择本目录（本地目录安装，改动即时可见）；
2. 命令：`plugin_manager` 的 `install_bundle`，目标为包目录绝对路径；
3. 发布到 npm 后：`pnpm add dsh-command-zh`（profile 目录内）。

安装后在 Plugins 列表里会出现「命令说明中文化」。

## 用法

| 命令 | 作用 |
|---|---|
| `/cmd-zh` | 翻译并写回（默认动作） |
| `/cmd-zh check` | 只检查差多少条、多少条能免 token 写回 |
| `/cmd-zh list` | 逐条列出命令与语言状态 |
| `/cmd-zh revert` | 从缓存还原成英文 |
| `/cmd-zh cache` | 查看缓存位置与条数 |
| `/cmd-zh cache --clear` | 清空缓存（下次会重新调用模型） |

任意动作加 `--dry`：只预览，不调用模型、不写文件。

写完需要**重启 DSH 或按 unlag 刷新按钮**，命令列表才会重新读取说明。

## 它做了什么

1. `ctx.get('commands').list(agent)` 取全部命令说明，跳过已含中文的条目和内置命令（`goal`/`plan`/`compact`/`permission`/`export`/`feedback`，这些走语言包）；
2. 未翻译过的说明按 20 条一批交给当前会话的模型（`agent.model.current()` 的路由），要求返回 JSON 数组；
3. 译文写入 `~/.dsh/command-desc-zh/cache.json`；
4. 在 `$DSH_PROFILE_DIR/node_modules` 下按字节定位这些字符串，确认落在 `description` 附近后替换为中文，原文件先备份到 `~/.dsh/command-desc-zh/backups/`。

## Token 成本

- 首次：一次批量请求，按条数计费（通常几百到一两千 token）。
- 之后：全部命中缓存，0 token。
- 只有出现缓存里没有的新说明才再次调用模型。

## 对其它插件与 DSH 的影响

没有常驻副作用，不会影响任何插件或 DSH 功能：

- 不注册服务、不注入 hook、不拦截命令执行、不监听事件、不启动定时器；插件激活时只向命令目录加一行 `/cmd-zh`。
- 不修改 DSH 本体，不改 profile 配置，不动 `pnpm-lock.yaml`，不装卸其它插件。
- 平时零开销：只有你手动执行 `/cmd-zh` 时才会运行；模型调用也只发生在那一刻。
- 唯一会写盘的动作是「把目标文件里的 `description` 字面量换成中文」：
  - 只碰 `$DSH_PROFILE_DIR/node_modules` 下的 `.js` / `.mjs` / `.cjs`；
  - 必须命中 `description` 附近 400 字符内才写，否则判为不可定位并跳过；
  - 每个文件写前先复制到 `~/.dsh/command-desc-zh/backups/`；
  - 只改说明文本，不改任何逻辑、导出、配置或命令名；`/cmd-zh revert` 或重装插件即可完全还原。
- 结论：其它插件的功能、DSH 的命令 / 工具 / 会话行为都不受影响，变化的只是命令列表右侧那段文字。

## 限制

- 只处理 `node_modules` 下 `.js` / `.mjs` / `.cjs` 的字符串字面量；打包成单文件或把说明放进外部 JSON 的插件可能定位不到，输出里会列出这些条目。
- 内置命令不在范围内。
- 写回的是插件安装目录，重装插件后需再运行一次（缓存让这次恢复不花 token）。

## 开发

```powershell
node test/selftest.mjs   # 纯函数与文件改写
node test/e2e.mjs        # 用假 commands/llm 跑完整流程（含缓存、revert、dry）
```

## License

MIT
