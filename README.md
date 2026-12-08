# dshm-github

用 **GitHub REST API** 提交目录的 DSH 宿主侧插件，注册一个模型工具 `github_push`。

> 为什么不用 git：HarmonyOS 端侧 `git push` 会因平台限制崩溃
> （`run-command.c: disabling cancellation: Operation not permitted`）。
> 本插件直接调用 GitHub Git Data API（blobs → tree → commit → ref），
> 纯 JS、零原生依赖、不需要 git 二进制。

## 安装

放进 DSH profile 并重启：

```bash
PROFILE=~/.dsh/home/profiles/ondevice
mkdir -p "$PROFILE/node_modules/dshm-github"
cp -r lib cordis.patch.yml package.json "$PROFILE/node_modules/dshm-github/"
```

`$PROFILE/package.json` 的 `dependencies` 加 `"dshm-github": "0.1.0"`，
`dsh.profile.bundles` 加 `"dshm-github"`，然后重启 DSHM。

## 认证

按优先级：

1. `GH_TOKEN` / `GITHUB_TOKEN` 环境变量
2. 复用 **gh CLI** 的登录：`~/.config/gh/hosts.yml` 里的 `oauth_token`

token 不写日志、不回显。

## 工具 `github_push`

| 参数 | 必填 | 说明 |
|---|---|---|
| `repo` | ✅ | `owner/name`；只给 `name` 时用当前账号 |
| `dir` | ✅ | 本地目录绝对路径 |
| `message` | ✅ | 提交信息 |
| `branch` | | 目标分支，缺省用仓库默认分支 |
| `create` | | 仓库不存在时自动创建（默认 false） |
| `private` | | `create=true` 时新建仓库是否私有（默认 true；显式 `false` 才建公开仓库） |
| `replace` | | 镜像模式：删除远端多余文件（默认 false） |
| `dry_run` | | 只报告将新增/修改/删除的文件（默认 false） |

行为：

- 比较本地文件的 git blob sha 与远端树，**只上传变更**；无变更时直接返回（不造空提交）
- 空仓库自动用 Contents API 造首个提交（Git Data API 对空仓库返回 409）
- 返回 `{ ok, repo, branch, commit, url, added, modified, deleted }`

## 安全

- 只写显式指定的仓库；默认增量提交，不会删除远端文件
- **新建仓库默认私有**：要公开必须显式传 `private: false`，避免误把代码发到公网
- `replace: true` 才会镜像删除，建议先 `dry_run: true` 预览
- 单文件上限 90MB（GitHub 限制 100MB）；不支持 Git LFS

## 限制

- 不支持 LFS、超大文件；
- 并发推送同一分支可能 422，重试即可；
- 目录遍历跳过 `.git`、`node_modules`、符号链接。

## License

MIT
