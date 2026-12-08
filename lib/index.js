/**
 * dshm-github — 用 GitHub REST API 提交目录的宿主侧插件（tool: github_push）。
 *
 * 为什么不用 git：HarmonyOS 端侧 git 的 push/fetch 会因平台限制崩溃
 * （run-command.c: disabling cancellation: Operation not permitted）。
 * 本插件直接调用 GitHub Git Data API（blobs → tree → commit → ref），
 * 纯 JS、无原生依赖、不需要 git 二进制。
 *
 * 认证：GH_TOKEN / GITHUB_TOKEN 环境变量 → 否则复用 gh CLI 登录
 * （~/.config/gh/hosts.yml 里的 oauth_token）。token 不写日志、不回显。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import https from 'node:https'
import crypto from 'node:crypto'

export const name = 'dshm-github'
export const inject = ['tools']

const API_HOST = 'api.github.com'
const MAX_FILE = 90 * 1024 * 1024
const SKIP_DIRS = new Set(['.git', 'node_modules', '.DS_Store'])

function log(...a) {
  try { console.log('[dshm-github]', ...a) } catch (_) { }
}

function readToken() {
  const env = process.env.GH_TOKEN || process.env.GITHUB_TOKEN
  if (env && String(env).trim()) return String(env).trim()
  try {
    const p = path.join(os.homedir(), '.config', 'gh', 'hosts.yml')
    const txt = fs.readFileSync(p, 'utf8')
    const m = txt.match(/oauth_token:\s*([A-Za-z0-9_]+)/)
    if (m) return m[1]
  } catch (_) { }
  return ''
}

function api(token, method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body))
    const req = https.request({
      host: API_HOST, method, path: p, port: 443,
      headers: {
        authorization: 'Bearer ' + token,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'dshm-github',
        ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {})
      }
    }, (res) => {
      let buf = ''
      res.setEncoding('utf8')
      res.on('data', (d) => { buf += d })
      res.on('end', () => {
        let json = null
        try { json = buf ? JSON.parse(buf) : null } catch (_) { }
        resolve({ status: res.statusCode, json, text: buf })
      })
    })
    req.on('error', reject)
    if (data) req.write(data)
    req.end()
  })
}

function gitBlobSha(buf) {
  return crypto.createHash('sha1').update('blob ' + buf.length + '\0').update(buf).digest('hex')
}

function walk(dir, base = dir, out = []) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (_) { return out }
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue
    const full = path.join(dir, e.name)
    if (e.isDirectory()) { walk(full, base, out); continue }
    if (!e.isFile()) continue
    let st
    try { st = fs.statSync(full) } catch (_) { continue }
    if (st.size > MAX_FILE) { log('跳过超大文件: ' + full); continue }
    out.push({
      abs: full,
      rel: path.relative(base, full).split(path.sep).join('/'),
      mode: (st.mode & 0o111) ? '100755' : '100644',
      size: st.size
    })
  }
  return out
}

function parseRepo(input) {
  const s = String(input || '').trim()
  const m = s.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/)
  if (m) return { owner: m[1], name: m[2] }
  if (/^[A-Za-z0-9_.-]+$/.test(s)) return { owner: '', name: s }
  return null
}

async function ensureRepo(token, owner, name, create, isPrivate, dryRun) {
  let o = owner
  if (!o) {
    const me = await api(token, 'GET', '/user')
    if (me.status !== 200) throw new Error('读取 GitHub 账号失败: ' + me.text.slice(0, 200))
    o = me.json.login
  }
  let r = await api(token, 'GET', `/repos/${o}/${name}`)
  if (r.status === 200) return { owner: o, name, created: false, defaultBranch: r.json.default_branch || 'main' }
  if (r.status !== 404) throw new Error('查询仓库失败: ' + r.status + ' ' + r.text.slice(0, 200))
  if (!create) throw new Error(`仓库 ${o}/${name} 不存在（create=true 可自动创建）`)
  if (dryRun) return { owner: o, name, created: true, wouldCreate: true, defaultBranch: 'main' }
  const c = await api(token, 'POST', '/user/repos', { name, private: isPrivate !== false, auto_init: false })
  if (c.status !== 201) throw new Error('创建仓库失败: ' + c.status + ' ' + c.text.slice(0, 200))
  return { owner: o, name, created: true, defaultBranch: c.json.default_branch || 'main' }
}

async function getRef(token, o, n, branch) {
  const r = await api(token, 'GET', `/repos/${o}/${n}/git/ref/heads/${encodeURIComponent(branch)}`)
  if (r.status === 404 || r.status === 409) return null   // 409 = 空仓库
  if (r.status !== 200) throw new Error('读取分支失败: ' + r.status + ' ' + r.text.slice(0, 200))
  return r.json.object.sha
}

async function getTree(token, o, n, sha) {
  const r = await api(token, 'GET', `/repos/${o}/${n}/git/trees/${sha}?recursive=1`)
  if (r.status !== 200) throw new Error('读取文件树失败: ' + r.status + ' ' + r.text.slice(0, 200))
  const map = new Map()
  for (const t of (r.json.tree || [])) if (t.type === 'blob') map.set(t.path, t.sha)
  return map
}

async function createBlob(token, o, n, buf) {
  const r = await api(token, 'POST', `/repos/${o}/${n}/git/blobs`, {
    content: buf.toString('base64'), encoding: 'base64'
  })
  if (r.status !== 201) throw new Error('创建 blob 失败: ' + r.status + ' ' + r.text.slice(0, 200))
  return r.json.sha
}

// 空仓库无法直接走 Git Data API（409 Git Repository is empty）：先放一个文件造首提交
async function initEmptyRepo(token, o, n, branch, first) {
  const r = await api(token, 'PUT', `/repos/${o}/${n}/contents/${encodeURIComponent(first.rel)}`, {
    message: 'chore: init repository', content: first.buf.toString('base64'), branch
  })
  if (r.status !== 201) throw new Error('初始化仓库失败: ' + r.status + ' ' + r.text.slice(0, 200))
  return r.json.commit.sha
}

async function pushFiles(token, o, n, branch, message, files, opts) {
  const ref = await getRef(token, o, n, branch)
  let head = ref
  let baseTree = null
  let initSha = null

  if (!head) {
    if (opts.dryRun) {
      return { ok: true, repo: `${o}/${n}`, branch, created: opts.created, dryRun: true, added: files.map((f) => f.rel), modified: [], deleted: [], commit: '', url: '' }
    }
    initSha = await initEmptyRepo(token, o, n, branch, files[0])
    head = initSha
  }

  const headCommit = await api(token, 'GET', `/repos/${o}/${n}/git/commits/${head}`)
  if (headCommit.status !== 200) throw new Error('读取提交失败: ' + headCommit.text.slice(0, 200))
  baseTree = headCommit.json.tree.sha

  const remote = await getTree(token, o, n, baseTree)

  const added = []
  const modified = []
  const unchanged = []
  const treeEntries = []

  if (opts.replace) {
    // 镜像：整棵树重写（会删除远端多余文件），全部上传
    const keep = new Set()
    for (const f of files) {
      keep.add(f.rel)
      const sha = await createBlob(token, o, n, f.buf)
      treeEntries.push({ path: f.rel, mode: f.mode, type: 'blob', sha })
      if (remote.has(f.rel)) { if (remote.get(f.rel) === sha) unchanged.push(f.rel); else modified.push(f.rel) }
      else added.push(f.rel)
    }
    for (const p of remote.keys()) if (!keep.has(p)) { /* 删除 */ }
  } else {
    for (const f of files) {
      const sha = gitBlobSha(f.buf)
      const remoteSha = remote.get(f.rel)
      if (remoteSha === sha) { unchanged.push(f.rel); continue }
      if (opts.dryRun) {
        if (remoteSha) modified.push(f.rel); else added.push(f.rel)
        continue
      }
      const uploaded = await createBlob(token, o, n, f.buf)
      treeEntries.push({ path: f.rel, mode: f.mode, type: 'blob', sha: uploaded })
      if (remoteSha) modified.push(f.rel); else added.push(f.rel)
    }
  }

  if (opts.dryRun) {
    return {
      ok: true, repo: `${o}/${n}`, branch, created: opts.created, dryRun: true,
      added, modified, deleted: opts.replace ? [...remote.keys()].filter((p) => !files.some((f) => f.rel === p)) : [],
      commit: '', url: ''
    }
  }

  if (treeEntries.length === 0 && !opts.replace) {
    return { ok: true, repo: `${o}/${n}`, branch, created: opts.created, dryRun: false, added: [], modified: [], deleted: [], commit: head, url: `https://github.com/${o}/${n}/commit/${head}`, note: '无变更' }
  }

  const treeBody = opts.replace ? { tree: treeEntries } : { tree: treeEntries, base_tree: baseTree }
  const treeRes = await api(token, 'POST', `/repos/${o}/${n}/git/trees`, treeBody)
  if (treeRes.status !== 201) throw new Error('创建 tree 失败: ' + treeRes.status + ' ' + treeRes.text.slice(0, 300))

  const commitRes = await api(token, 'POST', `/repos/${o}/${n}/git/commits`, {
    message, tree: treeRes.json.sha, parents: [head]
  })
  if (commitRes.status !== 201) throw new Error('创建 commit 失败: ' + commitRes.status + ' ' + commitRes.text.slice(0, 300))

  const upd = await api(token, 'PATCH', `/repos/${o}/${n}/git/refs/heads/${encodeURIComponent(branch)}`, { sha: commitRes.json.sha })
  if (upd.status !== 200) throw new Error('更新分支失败: ' + upd.status + ' ' + upd.text.slice(0, 300))

  return {
    ok: true, repo: `${o}/${n}`, branch, created: opts.created, dryRun: false,
    added, modified, deleted: opts.replace ? [...remote.keys()].filter((p) => !files.some((f) => f.rel === p)) : [],
    commit: commitRes.json.sha, url: `https://github.com/${o}/${n}/commit/${commitRes.json.sha}`
  }
}

const tool = {
  name: 'github_push',
  description: '把本地目录通过 GitHub REST API 提交到仓库（不需要 git；支持自动建仓、增量提交、dry_run 预览）。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['repo', 'dir', 'message'],
    properties: {
      repo: { type: 'string', description: 'owner/name；只给 name 时用当前账号' },
      dir: { type: 'string', description: '本地目录绝对路径（工作区内）' },
      message: { type: 'string', description: '提交信息' },
      branch: { type: 'string', description: '目标分支；缺省用仓库默认分支' },
      create: { type: 'boolean', description: '仓库不存在时自动创建（默认 false）' },
      private: { type: 'boolean', description: 'create=true 时新建仓库是否私有（默认 true；显式传 false 才建公开仓库）' },
      replace: { type: 'boolean', description: '镜像模式：删除远端多余文件（默认 false）' },
      dry_run: { type: 'boolean', description: '只报告将新增/修改/删除的文件，不写入（默认 false）' }
    }
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        repo: { type: 'string' },
        branch: { type: 'string' },
        created: { type: 'boolean' },
        dryRun: { type: 'boolean' },
        added: { type: 'array', items: { type: 'string' } },
        modified: { type: 'array', items: { type: 'string' } },
        deleted: { type: 'array', items: { type: 'string' } },
        commit: { type: 'string' },
        url: { type: 'string' },
        note: { type: 'string' }
      },
      required: ['ok', 'repo', 'branch']
    },
    render(args, v) {
      const lines = []
      lines.push((v.dryRun ? '[preview] ' : '') + v.repo + (v.branch ? '@' + v.branch : ''))
      if (v.created) lines.push('仓库已创建')
      if (v.added && v.added.length) lines.push('新增: ' + v.added.join(', '))
      if (v.modified && v.modified.length) lines.push('修改: ' + v.modified.join(', '))
      if (v.deleted && v.deleted.length) lines.push('删除: ' + v.deleted.join(', '))
      if (!v.added.length && !v.modified.length && !v.deleted.length) lines.push('无变更')
      if (v.url) lines.push(v.url)
      return [{ type: 'text', text: lines.join('\n') }]
    }
  },
  async execute(args) {
    const token = readToken()
    if (!token) throw new Error('未找到 GitHub token：设置 GH_TOKEN，或先运行 gh auth login')
    const repo = parseRepo(args.repo)
    if (!repo) throw new Error('repo 格式应为 owner/name 或 name')
    const dir = path.resolve(String(args.dir || ''))
    let st
    try { st = fs.statSync(dir) } catch (_) { throw new Error('目录不存在: ' + dir) }
    if (!st.isDirectory()) throw new Error('不是目录: ' + dir)

    const walked = walk(dir)
    if (!walked.length) throw new Error('目录为空: ' + dir)
    const files = walked.map((f) => ({ ...f, buf: fs.readFileSync(f.abs) }))

    const info = await ensureRepo(token, repo.owner, repo.name, args.create === true, args.private, args.dry_run === true)
    const branch = String(args.branch || info.defaultBranch || 'main')
    const result = await pushFiles(token, info.owner, info.name, branch, String(args.message || ''), files, {
      replace: args.replace === true, dryRun: args.dry_run === true, created: info.created
    })
    log(result.dryRun ? 'dry-run' : 'pushed', result.repo, branch, result.commit || '(noop)')
    return result
  }
}

export function apply(ctx) {
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') {
    log('没有 tools 服务，跳过注册')
    return
  }
  ctx.tools.register(tool)
  log('已注册工具 github_push')
}
