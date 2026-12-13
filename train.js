import { createHash, randomUUID } from 'node:crypto'
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'

const nowIso = () => new Date().toISOString()
const clamp = (value, min, max, fallback) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}
const ensureDir = (dir) => {
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    /* ignore */
  }
  return dir
}
const readJson = (file, fallback = null) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}
const writeJson = (file, value) => {
  ensureDir(dirname(file))
  writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
}
const isFile = (file) => {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}
const isDir = (dir) => {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}
const safeName = (name) =>
  basename(String(name || 'audio.wav'))
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 120) || 'audio.wav'
const toPosix = (p) => String(p).replace(/\\/g, '/')
const yamlPath = (p) => JSON.stringify(toPosix(p))
const fmt = (n, digits = 6) => Number(Number(n) || 0).toFixed(digits)
const readTail = (file, maxLines = 240) => {
  try {
    const size = statSync(file).size
    const start = Math.max(0, size - 128 * 1024)
    const text = readFileSync(file).subarray(start).toString('utf8')
    return text.split(/\r?\n/).slice(-maxLines)
  } catch {
    return []
  }
}

export function createTraining({ root, settingsRef, log, runProcess, audioUrl, defaultScript, previewVoxCPM, onCheckpoint, onExit, protection, resolveSaveRoot }) {
  const trainRoot = join(root, 'train')
  const draftsRoot = join(trainRoot, 'drafts')
  const sessionsRoot = join(trainRoot, 'sessions')
  const modesRoot = join(trainRoot, 'modes')
  const sessionsIndexFile = join(sessionsRoot, 'index.json')
  const savesMarkerFile = join(sessionsRoot, 'saves-migrated.json')
  for (const dir of [trainRoot, draftsRoot, sessionsRoot, modesRoot]) ensureDir(dir)

  const voiceRoot = (presetId = '') => {
    try {
      return String(resolveSaveRoot?.(String(presetId || '')) || '').trim()
    } catch {
      return ''
    }
  }
  const voiceSessionsRoot = (presetId = '') => {
    const saveRoot = voiceRoot(presetId)
    return saveRoot ? join(saveRoot, 'train', 'sessions') : sessionsRoot
  }
  const sessionsIndex = () => {
    const value = readJson(sessionsIndexFile, {})
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  }
  const rememberSession = (meta) => {
    if (!meta?.id || !meta?.sessionDir) return
    const map = sessionsIndex()
    if (map[meta.id] === meta.sessionDir) return
    map[meta.id] = meta.sessionDir
    writeJson(sessionsIndexFile, map)
  }
  const rewritePrefix = (value, from, to) => {
    const text = String(value || '')
    if (!text || !from || !to) return text
    return text === from || text.startsWith(`${from}\\`) || text.startsWith(`${from}/`)
      ? `${to}${text.slice(from.length)}`
      : text
  }

  let currentDraftId = ''
  let currentSessionId = ''
  let active = null
  let ffmpegCache = ''
  let cleanupTimer = null

  const validMode = (mode) => (mode === 'weights' ? 'weights' : 'multi')
  const modeFile = (presetId) => join(modesRoot, `${String(presetId || '').replace(/[^a-z0-9_-]/gi, '_')}.json`)
  const activeMode = (presetId = '') => {
    if (!presetId) return 'multi'
    const raw = readJson(modeFile(presetId), {})
    return validMode(raw.mode)
  }
  const setActiveMode = (presetId = '', mode = 'multi') => {
    if (!presetId) return
    writeJson(modeFile(presetId), { presetId, mode: validMode(mode), updatedAt: nowIso() })
  }

  const settings = () => settingsRef() || {}
  const trainCfg = () => settings().train || {}
  const scriptPath = () => {
    const configured = String(trainCfg().scriptPath || '').trim()
    return configured || defaultScript
  }
  const pythonPath = () => String(settings().voxcpm?.pythonPath || settings().moss?.pythonPath || '').trim()
  const baseModel = () => String(settings().voxcpm?.baseModel || '').trim()

  const modelProfiles = () => {
    const base = baseModel()
    const cfg = readJson(join(base, 'config.json'), {})
    const sampleRate = clamp(cfg?.audio_vae_config?.sample_rate, 8000, 48000, 16000)
    const outSampleRate = clamp(cfg?.audio_vae_config?.out_sample_rate, 8000, 96000, 48000)
    const py = pythonPath()
    const script = scriptPath()
    const available = Boolean(py && isFile(py) && base && isDir(base) && script && isFile(script))
    let reason = ''
    if (!py || !isFile(py)) reason = '未找到 VoxCPM Python（引擎设置 → VoxCPM）'
    else if (!base || !isDir(base)) reason = '未找到 VoxCPM 底座目录'
    else if (!script || !isFile(script)) reason = '未找到训练脚本 python/voxcpm_train.py'
    return [
      {
        id: 'voxcpm',
        name: 'VoxCPM2 + LoRA',
        sampleRate,
        outSampleRate,
        lora: true,
        available,
        reason,
      },
      {
        id: 'moss',
        name: 'MOSS-TTS-Nano',
        sampleRate: 16000,
        outSampleRate: 24000,
        lora: false,
        available: false,
        reason: 'MOSS 微调后端尚未接入；可继续使用 MOSS 零样本声线',
      },
    ]
  }

  // ── 草稿 / 写入端口数据 ──
  const draftDir = (id) => join(draftsRoot, id)
  const draftJson = (id) => join(draftDir(id), 'draft.json')
  const loadDraft = (id) => {
    if (!id || !/^[a-z0-9-]{3,80}$/i.test(String(id))) return null
    const draft = readJson(draftJson(id), null)
    if (!draft || !Array.isArray(draft.items)) return null
    return draft
  }
  const saveDraft = (draft) => {
    draft.updatedAt = nowIso()
    writeJson(draftJson(draft.id), draft)
    return draft
  }
  const newDraft = (presetId = '', mode = 'multi') => {
    const id = `d-${Date.now()}-${randomUUID().slice(0, 6)}`
    const draft = {
      id,
      presetId: String(presetId || ''),
      mode: validMode(mode),
      name: validMode(mode) === 'weights' ? '权重训练参考音' : '新的多音频训练',
      createdAt: nowIso(),
      updatedAt: nowIso(),
      model: 'voxcpm',
      sampleRate: 16000,
      items: [],
    }
    ensureDir(join(draftDir(id), 'audio'))
    saveDraft(draft)
    currentDraftId = id
    return draft
  }
  const latestDraft = (presetId = '', mode = '') => {
    let best = null
    try {
      for (const name of readdirSync(draftsRoot)) {
        const d = loadDraft(name)
        if (!d) continue
        if (presetId && d.presetId !== presetId) continue
        if (mode && validMode(d.mode) !== mode) continue
        if (!best || String(d.updatedAt || '') > String(best.updatedAt || '')) best = d
      }
    } catch {
      /* ignore */
    }
    return best
  }
  const ensureDraft = (presetId = '', mode = '') => {
    const wanted = String(presetId || '')
    const selectedMode = mode ? validMode(mode) : wanted ? activeMode(wanted) : 'multi'
    if (currentDraftId) {
      const d = loadDraft(currentDraftId)
      if (d && (!wanted || d.presetId === wanted) && (!wanted || validMode(d.mode) === selectedMode)) return d
    }
    if (wanted) {
      const found = latestDraft(wanted, selectedMode)
      if (found) {
        currentDraftId = found.id
        return found
      }
      const created = newDraft(wanted, selectedMode)
      currentDraftId = created.id
      return created
    }
    const d = latestDraft('', selectedMode) || newDraft('', selectedMode)
    currentDraftId = d.id
    return d
  }
  const itemView = (item) => ({
    id: item.id,
    index: item.index,
    name: item.name,
    text: item.text || '',
    url: audioUrl(item.path) || '',
    path: item.path,
    originalPath: item.original || '',
    sampleRate: item.sampleRate,
    sourceSampleRate: item.sourceSampleRate,
    durationSec: item.durationSec,
    size: item.size,
  })
  const draftView = (draft) => ({
    id: draft.id,
    presetId: draft.presetId || '',
    mode: draft.mode === 'weights' ? 'weights' : 'multi',
    name: draft.name || '',
    createdAt: draft.createdAt,
    updatedAt: draft.updatedAt,
    model: draft.model || 'voxcpm',
    sampleRate: draft.sampleRate || 16000,
    items: draft.items.map(itemView),
    initWeights: draft.initWeights
      ? {
          id: draft.initWeights.id,
          name: draft.initWeights.name,
          r: draft.initWeights.r || null,
          size: draft.initWeights.size || 0,
          importedAt: draft.initWeights.importedAt || '',
        }
      : null,
  })

  const clearDraftData = (draft) => {
    const dir = draftDir(draft.id)
    for (const item of draft.items || []) {
      for (const file of [item.original, item.path]) {
        try {
          if (file && isFile(file)) rmSync(file, { force: true })
        } catch {
          /* ignore */
        }
      }
    }
    try {
      rmSync(join(dir, 'audio'), { recursive: true, force: true })
    } catch {
      /* ignore */
    }
    ensureDir(join(dir, 'audio'))
    for (const name of ['dataset.jsonl', 'train.jsonl', 'data.jsonl', 'jsonl.txt']) {
      try {
        rmSync(join(dir, name), { force: true })
      } catch {
        /* ignore */
      }
    }
    draft.items = []
    return draft
  }

  const resolveWeightsSource = (input) => {
    const raw = String(input || '').trim().replace(/^["']|["']$/g, '')
    if (!raw) throw new Error('请填写训练权重目录或 lora_weights.safetensors 路径')
    const source = resolve(raw)
    if (!isFile(source) && !isDir(source)) throw new Error(`权重路径不存在：${source}`)
    if (isFile(source) && !/\.(safetensors|ckpt)$/i.test(source)) {
      throw new Error('请选择 lora_weights.safetensors / .ckpt 文件，或包含两个权重文件的目录；ZIP 请先解压')
    }
    const candidates = []
    if (isFile(source)) {
      candidates.push(source)
    } else {
      for (const base of [source, join(source, 'latest'), join(source, 'save', 'latest'), join(source, 'weights')]) {
        candidates.push(join(base, 'lora_weights.safetensors'), join(base, 'lora_weights.ckpt'))
      }
      for (const base of [source, join(source, 'save')]) {
        try {
          const steps = readdirSync(base)
            .filter((name) => /^step_\d+$/.test(name))
            .sort((a, b) => Number(b.slice(5)) - Number(a.slice(5)))
          for (const step of steps) {
            candidates.push(join(base, step, 'lora_weights.safetensors'), join(base, step, 'lora_weights.ckpt'))
          }
        } catch {
          /* ignore */
        }
      }
      try {
        const versions = readdirSync(source, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .sort()
          .reverse()
        for (const version of versions) {
          candidates.push(
            join(source, version, 'lora_weights.safetensors'),
            join(source, version, 'lora_weights.ckpt'),
          )
        }
      } catch {
        /* ignore */
      }
    }
    const weights = candidates.find((file) => isFile(file))
    if (!weights) throw new Error('没有找到 lora_weights.safetensors；请选择包含该文件的目录或直接选文件')
    const weightDir = dirname(weights)
    const configCandidates = [join(weightDir, 'lora_config.json')]
    if (isDir(source)) configCandidates.push(join(source, 'lora_config.json'))
    const config = configCandidates.find((file) => isFile(file)) || ''
    let r = 0
    if (config) {
      const parsed = readJson(config, null)
      r = Number(parsed?.lora_config?.r ?? parsed?.r ?? 0) || 0
    }
    return {
      source,
      weights,
      config,
      r: r >= 4 && r <= 128 ? r : 0,
      file: /\.ckpt$/i.test(weights) ? 'lora_weights.ckpt' : 'lora_weights.safetensors',
      name: basename(isDir(source) ? source : weightDir),
      size: statSync(weights).size || 0,
    }
  }

  const importWeights = async (payload = {}) => {
    if (active) throw new Error('当前有训练在运行；请先暂停或停止再导入权重')
    const keepDraft = payload.keepDraft === true
    const resolved = resolveWeightsSource(payload.path)
    const draft = loadDraft(payload.draftId) || ensureDraft(payload.presetId)
    const initsRoot = ensureDir(join(trainRoot, 'inits'))
    const initId = `init-${Date.now()}-${randomUUID().slice(0, 6)}`
    const initDir = ensureDir(join(initsRoot, initId))
    copyFileSync(resolved.weights, join(initDir, resolved.file))
    if (resolved.config) copyFileSync(resolved.config, join(initDir, 'lora_config.json'))
    const old = draft.initWeights
    const init = {
      id: initId,
      name: resolved.name,
      source: resolved.source,
      weights: join(initDir, resolved.file),
      config: resolved.config ? join(initDir, 'lora_config.json') : '',
      file: resolved.file,
      r: resolved.r || null,
      size: resolved.size,
      importedAt: nowIso(),
    }
    if (!keepDraft) clearDraftData(draft)
    draft.initWeights = init
    saveDraft(draft)
    if (old?.id && old.id !== initId) {
      try {
        rmSync(join(initsRoot, old.id), { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
    log(`已导入训练权重：${init.name}（r=${init.r || '未知'}），并清空当前写入端口音频/台词`)
    return {
      ok: true,
      draft: draftView(draft),
      initWeights: draftView(draft).initWeights,
      loraR: init.r,
    }
  }

  const clearImportedWeights = async (payload = {}) => {
    if (active) throw new Error('当前有训练在运行；请先暂停或停止再清除权重')
    const draft = loadDraft(payload.draftId) || ensureDraft(payload.presetId)
    const old = draft.initWeights
    draft.initWeights = null
    saveDraft(draft)
    if (old?.id) {
      try {
        rmSync(join(trainRoot, 'inits', old.id), { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
    return { ok: true, draft: draftView(draft) }
  }

  // ── FFmpeg / 音频适配 ──
  const findFfmpeg = async () => {
    if (ffmpegCache && (ffmpegCache === 'ffmpeg' || isFile(ffmpegCache))) return ffmpegCache
    const env = String(process.env.VOICE_LAB_FFMPEG || '').trim()
    if (env && isFile(env)) {
      ffmpegCache = env
      return env
    }
    const py = pythonPath() || String(settings().moss?.pythonPath || '').trim()
    const pythons = [py, String(settings().moss?.pythonPath || '').trim(), String(settings().voxcpm?.pythonPath || '').trim()]
      .filter((p, i, arr) => p && isFile(p) && arr.indexOf(p) === i)
    for (const python of pythons) {
      const res = await runProcess(python, ['-c', 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'], '', 30_000)
      const hit = String(res.out || '').trim().split(/\r?\n/).filter(Boolean).pop()
      if (res.ok && hit && isFile(hit)) {
        ffmpegCache = hit
        return hit
      }
    }
    const res = await runProcess('ffmpeg', ['-version'], '', 15_000)
    if (res.ok) {
      ffmpegCache = 'ffmpeg'
      return 'ffmpeg'
    }
    throw new Error('找不到 FFmpeg：请安装 imageio-ffmpeg 或设置 VOICE_LAB_FFMPEG')
  }
  const normalizeAudio = async (input, out, sampleRate) => {
    const ffmpeg = await findFfmpeg()
    const res = await runProcess(
      ffmpeg,
      ['-y', '-i', input, '-vn', '-ac', '1', '-ar', String(sampleRate), '-c:a', 'pcm_s16le', out],
      dirname(out),
      180_000,
    )
    if (!res.ok) {
      const detail = String(res.err || res.out || '').trim().split(/\r?\n/).slice(-6).join(' | ')
      throw new Error(`音频转 ${sampleRate}Hz 失败：${detail || `FFmpeg code=${res.code}`}`)
    }
    const text = String(res.err || '')
    const rateMatch = text.match(/Audio:\s*[^\n]*?(\d{2,6})\s*Hz/i)
    const durationMatch = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i)
    const sourceSampleRate = rateMatch ? Number(rateMatch[1]) : sampleRate
    const durationSec = durationMatch
      ? Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3])
      : null
    return { sourceSampleRate, sampleRate, durationSec }
  }

  // ── 上传（原始文件 + 规范化 WAV）──
  const readBody = (req, limit) =>
    new Promise((resolvePromise, reject) => {
      const chunks = []
      let size = 0
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > limit) {
          reject(new Error(`文件太大（上限 ${Math.round(limit / 1048576)}MB）`))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => resolvePromise(Buffer.concat(chunks)))
      req.on('error', reject)
    })
  const sendJson = (res, status, value) => {
    try {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(value))
    } catch {
      /* ignore */
    }
  }
  const handleUpload = async (req, res, url, opts = {}) => {
    try {
      const draft = loadDraft(url.searchParams.get('draftId')) || ensureDraft(url.searchParams.get('presetId'))
      if (draft.items.length >= 100) throw new Error('最多 100 个音频文件')
      const rawName = decodeURIComponent(String(req.headers['x-file-name'] || url.searchParams.get('name') || 'audio.wav'))
      const name = safeName(rawName)
      const sampleRate = clamp(url.searchParams.get('sampleRate'), 8000, 48000, draft.sampleRate || 16000)
      const buf = await readBody(req, 200 * 1024 * 1024)
      if (buf.length < 512) throw new Error('文件太小，可能不是音频')
      const hash = createHash('sha256').update(buf).digest('hex')
      const duplicate = draft.items.find((item) => item.hash === hash)
      if (duplicate) throw new Error(`这段音频已经在列表里：[${duplicate.index}] ${duplicate.name}`)
      const index = draft.items.length + 1
      const dir = ensureDir(join(draftDir(draft.id), 'audio'))
      const stem = String(index).padStart(3, '0')
      const original = join(dir, `${stem}_${name}`)
      writeFileSync(original, buf)
      const wav = join(dir, `${stem}_${name.replace(/\.[^.]+$/, '')}_${sampleRate}.wav`)
      const stats = await normalizeAudio(original, wav, sampleRate)
      const item = {
        id: `a-${Date.now()}-${randomUUID().slice(0, 6)}`,
        index,
        name,
        original,
        path: wav,
        text: '',
        sourceSampleRate: stats.sourceSampleRate,
        sampleRate,
        durationSec: stats.durationSec,
        size: buf.length,
        hash,
        at: nowIso(),
      }
      draft.items.push(item)
      draft.sampleRate = sampleRate
      saveDraft(draft)
      currentDraftId = draft.id
      const mirrorDir = String(opts.audioDir || '').trim()
      let mirrorError = ''
      if (mirrorDir) {
        try {
          ensureDir(mirrorDir)
          for (const source of [original, wav]) {
            const destination = join(mirrorDir, basename(source))
            if (resolve(source) !== resolve(destination)) copyFileSync(source, destination)
          }
        } catch (e) {
          mirrorError = String(e?.message || e)
        }
      }
      sendJson(res, 200, {
        ok: true,
        item: itemView(item),
        draft: draftView(draft),
        mirror: mirrorDir ? { dir: mirrorDir, error: mirrorError } : null,
      })
    } catch (e) {
      sendJson(res, 400, { ok: false, error: String(e?.message || e) })
    }
  }

  // ── 训练会话 ──
  const sessionDir = (id) => String(sessionsIndex()[id] || join(sessionsRoot, id))
  const metaPath = (id) => join(sessionDir(id), 'meta.json')
  const loadMeta = (id) => {
    if (!id || !/^[a-z0-9-]{3,80}$/i.test(String(id))) return null
    const dir = sessionDir(id)
    const meta = readJson(join(dir, 'meta.json'), null)
    if (meta) {
      meta.sessionDir = meta.sessionDir || dir
      meta.saveDir = meta.saveDir || join(meta.sessionDir, 'save')
    }
    return meta
  }
  const saveMeta = (meta) => {
    if (!meta?.id) return meta
    const dir = String(meta.sessionDir || sessionDir(meta.id))
    meta.sessionDir = dir
    ensureDir(dir)
    meta.updatedAt = nowIso()
    writeJson(join(dir, 'meta.json'), meta)
    rememberSession(meta)
    return meta
  }
  const listMetas = () => {
    const list = []
    const seen = new Set()
    const add = (id) => {
      if (!id || seen.has(id)) return
      seen.add(id)
      const meta = loadMeta(id)
      if (meta) list.push(meta)
    }
    try {
      for (const id of Object.keys(sessionsIndex())) add(id)
    } catch {
      /* ignore */
    }
    try {
      for (const name of readdirSync(sessionsRoot)) {
        if (name.startsWith('.') || name === 'index.json' || name === 'saves-migrated.json') continue
        if (!isDir(join(sessionsRoot, name))) continue
        add(name)
      }
    } catch {
      /* ignore */
    }
    return list.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
  }
  const normalizeStaleSession = (meta) => {
    if (!meta) return meta
    if (active && active.meta?.id === meta.id) return meta
    if (!['starting', 'training', 'pausing', 'stopping'].includes(meta.status)) return meta
    meta.status = 'interrupted'
    meta.error = meta.error || '训练进程已结束但状态未更新（可能是崩溃或异常退出）'
    meta.finishedAt = meta.finishedAt || nowIso()
    saveMeta(meta)
    return meta
  }
  const migrateSessionsToSaves = () => {
    const done = readJson(savesMarkerFile, {}) || {}
    const migrated = []
    for (const meta of listMetas()) {
      if (!meta?.presetId && !meta?.targetPresetId) continue
      if (done[meta.id]) continue
      const presetId = String(meta.presetId || meta.targetPresetId || '')
      let saveRoot = voiceRoot(presetId)
      if (!saveRoot) saveRoot = voiceRoot('')
      if (!saveRoot) continue
      const src = String(meta.sessionDir || '')
      const dst = join(saveRoot, 'train', 'sessions', meta.id)
      if (!src || !isDir(src) || resolve(src) === resolve(dst)) continue
      try {
        if (isDir(dst)) rmSync(dst, { recursive: true, force: true })
        ensureDir(dirname(dst))
        cpSync(src, dst, { recursive: true, force: true })
        const copied = readJson(join(dst, 'meta.json'), null)
        if (copied) {
          copied.sessionDir = dst
          copied.saveRoot = saveRoot
          copied.saveId = basename(saveRoot)
          copied.saveDir = rewritePrefix(copied.saveDir, src, dst) || join(dst, 'save')
          copied.datasetPath = rewritePrefix(copied.datasetPath, src, dst)
          copied.configPath = rewritePrefix(copied.configPath, src, dst)
          copied.runLog = rewritePrefix(copied.runLog, src, dst)
          copied.crashLog = rewritePrefix(copied.crashLog, src, dst)
          copied.checkpoints = (copied.checkpoints || []).map((checkpoint) => ({
            ...checkpoint,
            dir: rewritePrefix(checkpoint.dir, src, dst),
            weights: rewritePrefix(checkpoint.weights, src, dst),
            config: rewritePrefix(checkpoint.config, src, dst),
          }))
          copied.previews = (copied.previews || []).map((preview) => ({
            ...preview,
            file: rewritePrefix(preview.file, src, dst),
          }))
          writeJson(join(dst, 'meta.json'), copied)
          rememberSession(copied)
        }
        done[meta.id] = dst
        migrated.push({ id: meta.id, saveId: basename(saveRoot), dir: dst })
        log(`训练会话已迁入声线存档：${meta.id} → ${dst}`)
      } catch (e) {
        log(`迁移训练会话 ${meta.id} 失败：${String(e?.message || e)}`)
      }
    }
    writeJson(savesMarkerFile, done)
    return migrated
  }
  const currentMeta = (presetId = '', mode = '') => {
    const wanted = String(presetId || '')
    const selectedMode = mode ? validMode(mode) : wanted ? activeMode(wanted) : 'multi'
    if (currentSessionId) {
      const meta = loadMeta(currentSessionId)
      if (meta && (!wanted || meta.presetId === wanted) && (!wanted || validMode(meta.mode) === selectedMode)) {
        return normalizeStaleSession(meta)
      }
    }
    const sessions = listMetas().filter(
      (m) => (!wanted || m.presetId === wanted) && (!wanted || validMode(m.mode) === selectedMode),
    )
    const latest = sessions[0]
    currentSessionId = latest?.id || ''
    return normalizeStaleSession(latest || null)
  }
  const sessionSummary = (meta) => ({
    id: meta.id,
    presetId: meta.presetId || '',
    mode: validMode(meta.mode),
    name: meta.name,
    model: meta.model,
    status: meta.status,
    steps: meta.steps,
    loraR: meta.loraR,
    sampleRate: meta.sampleRate,
    createdAt: meta.createdAt,
    finishedAt: meta.finishedAt || null,
    lastStep: meta.lastStep || 0,
    itemCount: meta.items?.length || 0,
    checkpoints: meta.checkpoints?.length || 0,
    logAvailable: isFile(meta.runLog) || isFile(join(meta.saveDir || '', 'train.log')),
    crashLog: meta.crashLog || '',
    logsDeletedAt: meta.logsDeletedAt || null,
  })
  const sessionView = (meta) => {
    if (!meta) return null
    const logs = active && active.meta?.id === meta.id ? active.lines.slice(-240) : readTail(meta.runLog, 240)
    return {
      ...sessionSummary(meta),
      metrics: meta.metrics || {},
      checkpoints: [...(meta.checkpoints || [])].sort((a, b) => Number(b.step || 0) - Number(a.step || 0)),
      previews: meta.previews || [],
      logs,
      error: meta.error || '',
      items: (meta.items || []).map((item) => ({
        id: item.id,
        index: item.index,
        name: item.name,
        text: item.text,
        durationSec: item.durationSec,
      })),
    }
  }
  const state = (presetId = '') => {
    const wanted = String(presetId || '')
    const selectedMode = wanted ? activeMode(wanted) : 'multi'
    const draft = ensureDraft(wanted, selectedMode)
    const meta = currentMeta(wanted, selectedMode)
    const sessions = listMetas()
      .filter((m) => (!wanted || m.presetId === wanted) && (!wanted || validMode(m.mode) === selectedMode))
      .map(normalizeStaleSession)
    return {
      models: modelProfiles(),
      backend: {
        pythonPath: pythonPath(),
        scriptPath: scriptPath(),
        baseModel: baseModel(),
        available: modelProfiles()[0].available,
        reason: modelProfiles()[0].reason,
      },
      presetId: wanted,
      mode: selectedMode,
      draft: draftView(draft),
      currentSessionId: meta?.id || '',
      session: sessionView(meta),
      sessions: sessions.map(sessionSummary),
      active: Boolean(active),
      activePresetId: active?.meta?.presetId || '',
      targetPresetId: String(trainCfg().targetPresetId || ''),
      defaults: {
        model: 'voxcpm',
        steps: clamp(trainCfg().steps, 10, 100000, 1000),
        loraR: clamp(trainCfg().loraR, 4, 128, 32),
        checkpointSteps: clamp(trainCfg().checkpointEverySteps, 10, 100000, 100),
        checkpointSec: clamp(trainCfg().checkpointEverySec, 30, 3600, 300),
        pathMode: trainCfg().pathMode === 'normalized' ? 'normalized' : 'original',
        exportDir: String(trainCfg().exportDir || join(trainRoot, 'exports')),
      },
    }
  }

  const presetInfo = (presetId = '') => {
    const wanted = String(presetId || '')
    const selectedMode = wanted ? activeMode(wanted) : 'multi'
    const draft = wanted ? latestDraft(wanted, selectedMode) : null
    const sessions = listMetas().filter(
      (m) => (!wanted || m.presetId === wanted) && (!wanted || validMode(m.mode) === selectedMode),
    )
    return {
      presetId: wanted,
      mode: selectedMode,
      draft: draft ? draftView(draft) : null,
      sessionCount: sessions.length,
      lastSession: sessions[0] ? sessionSummary(sessions[0]) : null,
    }
  }
  const setMode = (payload = {}) => {
    const presetId = String(payload.presetId || '')
    if (!presetId) throw new Error('缺少预设 id')
    const mode = validMode(payload.mode)
    const draft = ensureDraft(presetId, mode)
    if (mode === 'weights' && draft.items.length > 1) {
      throw new Error('权重训练参考音只能保留 1 条；请先删除多余音频再切换')
    }
    setActiveMode(presetId, mode)
    draft.mode = mode
    saveDraft(draft)
    return { ok: true, draft: draftView(draft), mode }
  }
  const ensurePreset = (presetId = '') => draftView(ensureDraft(String(presetId || '')))

  const appendLine = (meta, line) => {
    const text = String(line || '').replace(/\r/g, '').trimEnd()
    if (!text) return
    if (active && active.meta?.id === meta.id) {
      active.lines.push(text)
      if (active.lines.length > 500) active.lines = active.lines.slice(-500)
    }
    try {
      appendFileSync(meta.runLog, `${text}\n`, 'utf8')
    } catch {
      /* ignore */
    }
  }
  const writeCrashLog = (meta, code, signal) => {
    try {
      const dir = ensureDir(join(meta.sessionDir, 'crash'))
      const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
      const file = join(dir, `crash-${stamp}.log`)
      const tail = readTail(meta.runLog, 80).join('\n')
      const body = [
        `time: ${nowIso()}`,
        `session: ${meta.id}`,
        `preset: ${meta.presetId || ''}`,
        `status: ${meta.status}`,
        `exitCode: ${code ?? '?'}`,
        `signal: ${signal || ''}`,
        `baseModel: ${meta.baseModel || ''}`,
        `steps: ${meta.steps || ''}`,
        '',
        '--- train.log tail ---',
        tail || '(empty)',
        '',
      ].join('\n')
      writeFileSync(file, body, 'utf8')
      meta.crashLog = file
    } catch {
      /* 崩溃日志写不进去时不要影响训练状态 */
    }
  }

  const parseTrainLine = (line) => {
    const m = String(line).match(/^\[train\]\s+step\s+(\d+):\s*(.*)$/)
    if (!m) return null
    const step = Number(m[1])
    const fields = {}
    for (const part of m[2].split(/,\s*/)) {
      const idx = part.indexOf(':')
      if (idx < 0) continue
      const key = part.slice(0, idx).trim()
      const value = Number(part.slice(idx + 1).trim().replace(/s$/i, ''))
      if (Number.isFinite(value)) fields[key] = value
    }
    const normalized =
      `[train] step ${step}: loss/diff: ${fmt(fields['loss/diff'] || 0)}, ` +
      `loss/stop: ${fmt(fields['loss/stop'] || 0)}, lr: ${fmt(fields.lr || 0)}, ` +
      `epoch: ${fmt(fields.epoch || 0)}, grad_norm: ${fmt(fields.grad_norm || 0)}, ` +
      `log interval: ${fmt(fields['log interval'] || 0, 2)} s`
    return {
      step,
      metrics: {
        'loss/diff': fields['loss/diff'] || 0,
        'loss/stop': fields['loss/stop'] || 0,
        lr: fields.lr || 0,
        epoch: fields.epoch || 0,
        grad_norm: fields.grad_norm || 0,
        'log interval': fields['log interval'] || 0,
      },
      line: normalized,
    }
  }

  const writeDataset = (meta) => {
    const lines = (meta.items || []).map((item) => {
      const audio = meta.pathMode === 'normalized' ? item.path : item.original || item.path
      return JSON.stringify({ audio, text: String(item.text || '').trim() })
    })
    writeFileSync(meta.datasetPath, `${lines.join('\n')}\n`, 'utf8')
    return meta.datasetPath
  }
  const writeConfig = (meta) => {
    const t = trainCfg()
    const batchSize = clamp(t.batchSize, 1, 16, 1)
    const gradAccum = clamp(t.gradAccum, 1, 64, 8)
    const maxTokens = clamp(t.maxBatchTokens, 0, 32768, 2048)
    const workers = clamp(t.numWorkers, 0, 32, 2)
    const lines = [
      `pretrained_path: ${yamlPath(meta.baseModel)}`,
      `train_manifest: ${yamlPath(meta.datasetPath)}`,
      `val_manifest: null`,
      `sample_rate: ${meta.sampleRate}`,
      `out_sample_rate: ${meta.outSampleRate || 48000}`,
      `batch_size: ${batchSize}`,
      `grad_accum_steps: ${gradAccum}`,
      `num_workers: ${workers}`,
      `preprocessing_num_workers: ${workers}`,
      `num_iters: ${meta.steps}`,
      `log_interval: 10`,
      `valid_interval: ${meta.steps + 1}`,
      `save_interval: ${meta.checkpointSteps}`,
      `learning_rate: 0.0001`,
      `weight_decay: 0.01`,
      `warmup_steps: ${Math.min(100, meta.steps)}`,
      `max_steps: ${meta.steps}`,
      `max_batch_tokens: ${maxTokens}`,
      `max_grad_norm: 1.0`,
      `save_path: ${yamlPath(meta.saveDir)}`,
      `tensorboard: ${yamlPath(join(meta.sessionDir, 'logs'))}`,
      `lambdas:`,
      `  loss/diff: 1.0`,
      `  loss/stop: 1.0`,
      `lora:`,
      `  enable_lm: true`,
      `  enable_dit: true`,
      `  enable_proj: false`,
      `  r: ${meta.loraR}`,
      `  alpha: ${meta.loraR}`,
      `  dropout: 0.0`,
    ]
    writeFileSync(meta.configPath, `${lines.join('\n')}\n`, 'utf8')
    return meta.configPath
  }

  const checkpointId = (kind, step, tag) => `${kind}-${tag || Date.now()}-${step}`
  const addCheckpoint = (meta, checkpoint) => {
    meta.checkpoints = Array.isArray(meta.checkpoints) ? meta.checkpoints : []
    if (meta.checkpoints.some((c) => c.id === checkpoint.id || (c.dir && checkpoint.dir && c.dir === checkpoint.dir))) return false
    meta.checkpoints.push(checkpoint)
    if (typeof onCheckpoint === 'function') {
      Promise.resolve(onCheckpoint({ meta, checkpoint })).catch(() => {})
    }
    return true
  }
  const scanCheckpoints = (meta) => {
    let changed = false
    if (!meta.saveDir) return false
    let names = []
    try {
      names = readdirSync(meta.saveDir)
    } catch {
      return false
    }
    for (const name of names) {
      const m = name.match(/^step_(\d+)$/)
      if (!m) continue
      const dir = join(meta.saveDir, name)
      const weights = join(dir, 'lora_weights.safetensors')
      const alt = join(dir, 'model.safetensors')
      if (!isFile(weights) && !isFile(alt)) continue
      const step = Number(m[1])
      if (
        addCheckpoint(meta, {
          id: `step-${step}`,
          kind: 'step',
          step,
          dir,
          weights: isFile(weights) ? weights : alt,
          config: isFile(join(dir, 'lora_config.json')) ? join(dir, 'lora_config.json') : '',
          createdAt: nowIso(),
          size: (isFile(weights) ? statSync(weights).size : statSync(alt).size) || 0,
        })
      ) {
        changed = true
        log(`训练检查点：${meta.id} step ${step}`)
      }
    }
    const extracted = join(meta.sessionDir, 'extracted')
    try {
      for (const name of readdirSync(extracted)) {
        const dir = join(extracted, name)
        if (!isDir(dir)) continue
        const weights = join(dir, 'lora_weights.safetensors')
        if (!isFile(weights)) continue
        const m = name.match(/step_(\d+)/)
        if (
          addCheckpoint(meta, {
            id: name,
            kind: 'timer',
            step: m ? Number(m[1]) : 0,
            dir,
            weights,
            config: isFile(join(dir, 'lora_config.json')) ? join(dir, 'lora_config.json') : '',
            createdAt: nowIso(),
            size: statSync(weights).size || 0,
          })
        ) {
          changed = true
        }
      }
    } catch {
      /* ignore */
    }
    if (changed) saveMeta(meta)
    return changed
  }
  const extractLatest = (meta, kind = 'timer') => {
    const ckpts = (meta.checkpoints || [])
      .filter((c) => c.kind === 'step' && c.weights && isFile(c.weights))
      .sort((a, b) => Number(b.step || 0) - Number(a.step || 0))
    const latest = ckpts[0]
    if (!latest) return null
    const hash = createHash('sha256').update(readFileSync(latest.weights)).digest('hex').slice(0, 16)
    if (meta.lastExtractHash === hash && kind !== 'final') return null
    if (kind === 'final' && meta.lastExtractHash === hash) return null
    const tag = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
    const dir = ensureDir(join(meta.sessionDir, 'extracted', `auto_${tag}_step_${latest.step}`))
    copyFileSync(latest.weights, join(dir, 'lora_weights.safetensors'))
    if (latest.config && isFile(latest.config)) copyFileSync(latest.config, join(dir, 'lora_config.json'))
    const checkpoint = {
      id: `auto-${tag}-${latest.step}`,
      kind,
      step: latest.step,
      dir,
      weights: join(dir, 'lora_weights.safetensors'),
      config: isFile(join(dir, 'lora_config.json')) ? join(dir, 'lora_config.json') : '',
      createdAt: nowIso(),
      size: statSync(join(dir, 'lora_weights.safetensors')).size || 0,
    }
    addCheckpoint(meta, checkpoint)
    meta.lastExtractHash = hash
    saveMeta(meta)
    appendLine(meta, `[checkpoint] 已提取 step ${latest.step} → ${dir}`)
    return checkpoint
  }

  const spawnTrainer = (meta) => {
    const py = pythonPath()
    const script = scriptPath()
    if (!py || !isFile(py)) throw new Error('训练 Python 不存在，请检查引擎设置 → VoxCPM')
    if (!script || !isFile(script)) throw new Error('训练脚本不存在：python/voxcpm_train.py')
    if (!meta.baseModel || !isDir(meta.baseModel)) throw new Error('VoxCPM 底座目录不存在')
    const child = spawn(py, ['-u', script, '--config_path', meta.configPath], {
      cwd: meta.sessionDir,
      env: {
        ...process.env,
        PYTHONUNBUFFERED: '1',
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        TOKENIZERS_PARALLELISM: 'false',
        HF_HUB_OFFLINE: '1',
        TRANSFORMERS_OFFLINE: '1',
      },
      windowsHide: true,
    })
    active = {
      child,
      meta,
      pauseRequested: false,
      stopRequested: false,
      pauseTimer: null,
      lines: [],
      startedAt: Date.now(),
    }
    meta.status = 'training'
    meta.startedAt = meta.startedAt || nowIso()
    saveMeta(meta)
    appendLine(meta, `[train] 启动：${py} ${script} --config_path ${meta.configPath}`)
    let bufOut = ''
    let bufErr = ''
    const flush = (which, text) => {
      const buffer = (which === 'out' ? bufOut : bufErr) + text
      const parts = buffer.split(/\r?\n/)
      const rest = parts.pop() || ''
      if (which === 'out') bufOut = rest
      else bufErr = rest
      for (const raw of parts) {
        const line = raw.trim()
        if (!line) continue
        const parsed = parseTrainLine(line)
        if (parsed) {
          meta.lastStep = parsed.step
          meta.metrics = parsed.metrics
          appendLine(meta, parsed.line)
          saveMeta(meta)
        } else {
          appendLine(meta, line)
        }
      }
    }
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => flush('out', String(chunk)))
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk) => flush('err', String(chunk)))
    child.on('error', (e) => {
      appendLine(meta, `[error] 无法启动训练：${String(e?.message || e)}`)
      meta.status = 'failed'
      meta.error = String(e?.message || e)
      saveMeta(meta)
    })
    child.on('exit', (code, signal) => {
      if (bufOut.trim()) flush('out', '\n')
      if (bufErr.trim()) flush('err', '\n')
      const wasPause = Boolean(active?.pauseRequested)
      const wasStop = Boolean(active?.stopRequested)
      if (active?.pauseTimer) clearTimeout(active.pauseTimer)
      if (active) {
        if (active.watcher) clearInterval(active.watcher)
        if (active.extractor) clearInterval(active.extractor)
        if (active.protectTimer) clearInterval(active.protectTimer)
        if (active.protectKill) clearTimeout(active.protectKill)
      }
      active = null
      scanCheckpoints(meta)
      extractLatest(meta, 'final')
      meta.finishedAt = nowIso()
      if (wasPause) meta.status = 'paused'
      else if (wasStop) meta.status = 'interrupted'
      else if (code === 0) meta.status = 'completed'
      else meta.status = 'failed'
      meta.exitCode = code
      meta.exitSignal = signal || ''
      if (meta.status === 'failed') {
        writeCrashLog(meta, code, signal)
        const tail = readTail(meta.runLog, 8).join(' | ')
        meta.error = tail.slice(-1000)
      }
      saveMeta(meta)
      appendLine(meta, `[train] ${meta.status === 'completed' ? '训练完成' : meta.status === 'paused' ? '训练暂停' : meta.status === 'interrupted' ? '训练中断' : '训练失败'}（code=${code ?? '?'}${signal ? `, signal=${signal}` : ''}）`)
      log(`多音频训练 ${meta.id} → ${meta.status}`)
      if (typeof onExit === 'function') {
        Promise.resolve(onExit({ meta })).catch(() => {})
      }
    })
    active.watcher = setInterval(() => {
      try {
        scanCheckpoints(meta)
      } catch {
        /* ignore */
      }
    }, 3000)
    active.watcher.unref?.()
    active.extractor = setInterval(() => {
      try {
        scanCheckpoints(meta)
        extractLatest(meta, 'timer')
      } catch {
        /* ignore */
      }
    }, clamp(meta.checkpointSec, 30, 3600, 300) * 1000)
    active.extractor.unref?.()
    if (protection && typeof protection.check === 'function') {
      active.protectTimer = setInterval(async () => {
        if (!active || active.meta?.id !== meta.id || active.protectionTriggered || active.protectBusy) return
        if (!protection.enabled()) return
        active.protectBusy = true
        try {
          const info = await protection.check(false, protection.trainingThresholds?.() || {})
          if (!info.ok && !info.disabled && !active.protectionTriggered) {
            active.protectionTriggered = true
            active.stopRequested = true
            const message = `智能保护：${info.reasons.join('；')}，已自动停止训练`
            meta.status = 'stopping'
            meta.error = message
            saveMeta(meta)
            appendLine(meta, `[protect] ${message}`)
            try {
              protection.noteEvent?.(message, info.snapshot)
            } catch {
              /* ignore */
            }
            if (active.protectTimer) clearInterval(active.protectTimer)
            try {
              active.child.kill('SIGINT')
            } catch {
              /* ignore */
            }
            active.protectKill = setTimeout(() => {
              try {
                active?.child?.kill()
              } catch {
                /* ignore */
              }
            }, 10_000)
            active.protectKill.unref?.()
          }
        } catch {
          /* ignore */
        } finally {
          if (active) active.protectBusy = false
        }
      }, 2500)
      active.protectTimer.unref?.()
    }
    return meta
  }

  const startSession = async (payload = {}) => {
    if (active) throw new Error('已有训练在运行；请先暂停或停止')
    const presetId = String(payload.presetId || '')
    const pathMode = payload.pathMode === 'normalized' ? 'normalized' : 'original'
    const draft = loadDraft(payload.draftId) || ensureDraft(presetId)
    if (presetId && draft.presetId !== presetId) {
      draft.presetId = presetId
      saveDraft(draft)
    }
    if (Array.isArray(payload.items)) {
      for (const update of payload.items) {
        const item = draft.items.find((x) => x.id === update.id)
        if (item) item.text = String(update.text || '')
      }
    }
    if (!draft.items.length) throw new Error('请先上传音频文件')
    if (draft.items.length > 100) throw new Error('最多 100 个音频文件')
    draft.items.forEach((item, index) => {
      item.index = index + 1
      if (!String(item.text || '').trim()) throw new Error(`第 ${index + 1} 段还没有角色台词`)
      const audio = pathMode === 'normalized' ? item.path : item.original || item.path
      if (!isFile(audio)) throw new Error(`第 ${index + 1} 段音频文件不存在：${audio}`)
    })
    saveDraft(draft)
    const models = modelProfiles()
    const model = models.find((m) => m.id === (payload.model || 'voxcpm')) || models[0]
    if (!model.available) throw new Error(model.reason || '训练后端不可用')
    const mismatch = pathMode === 'normalized'
      ? draft.items.find((item) => Number(item.sampleRate || 0) !== Number(model.sampleRate || 0))
      : null
    if (mismatch) {
      throw new Error(
        `第 ${mismatch.index} 段是 ${mismatch.sampleRate}Hz，与所选模型要求的 ${model.sampleRate}Hz 不匹配；请重新上传或切换模型`,
      )
    }
    if (protection && typeof protection.enabled === 'function' && protection.enabled()) {
      await protection.release()
      const info = await protection.check(true, protection.trainingThresholds?.() || {})
      if (!info.ok) {
        const message = `训练启动被智能保护拦截：${info.reasons.join('；')}`
        protection.noteEvent?.(message, info.snapshot)
        throw new Error(`${message}。请关闭占用内存/显存的程序，或提高可用资源后重试。`)
      }
    }
    const steps = clamp(payload.steps, 10, 100000, 1000)
    const init = draft.initWeights && draft.initWeights.weights && isFile(draft.initWeights.weights) ? draft.initWeights : null
    if (draft.initWeights && !init) throw new Error('导入的训练权重文件不存在，请重新点击「使用权重训练」导入')
    const initR = Number(init?.r || 0)
    const loraR = clamp(initR >= 4 ? initR : payload.loraR, 4, 128, 32)
    const checkpointSteps = clamp(payload.checkpointSteps, 10, steps, 100)
    const checkpointSec = clamp(payload.checkpointSec, 30, 3600, 300)
    const id = `t-${Date.now()}-${randomUUID().slice(0, 6)}`
    const saveRoot = voiceRoot(presetId)
    const sessionBase = voiceSessionsRoot(presetId)
    const dir = ensureDir(join(sessionBase, id))
    for (const sub of ['save', 'logs', 'extracted', 'previews', 'dataset']) ensureDir(join(dir, sub))
    const datasetDir = join(dir, 'dataset')
    const sessionItems = draft.items.map((item, index) => {
      const path = String(item.path || '')
      if (!path || !isFile(path)) throw new Error(`训练音频不存在：${item.name || path}`)
      const target = join(datasetDir, `${String(index + 1).padStart(3, '0')}_${safeName(basename(path))}`)
      copyFileSync(path, target)
      return {
        id: item.id,
        index: item.index,
        name: item.name,
        text: String(item.text || '').trim(),
        path: target,
        original: item.original || path,
        durationSec: item.durationSec,
      }
    })
    const meta = {
      id,
      name: String(payload.name || `多音频训练 ${new Date().toLocaleString('zh-CN')}`).slice(0, 80),
      model: model.id,
      sampleRate: model.sampleRate,
      outSampleRate: model.outSampleRate,
      baseModel: baseModel(),
      steps,
      loraR,
      checkpointSteps,
      checkpointSec,
      pathMode,
      presetId,
      saveId: saveRoot ? basename(saveRoot) : '',
      saveRoot,
      mode: validMode(draft.mode),
      targetPresetId: presetId || String(settings().train?.targetPresetId || payload.targetPresetId || ''),
      initWeights: init
        ? { name: init.name, r: init.r || null, source: init.source, importedAt: init.importedAt }
        : null,
      status: 'starting',
      createdAt: nowIso(),
      updatedAt: nowIso(),
      sessionDir: dir,
      saveDir: join(dir, 'save'),
      datasetPath: join(dir, 'dataset.jsonl'),
      configPath: join(dir, 'config.yaml'),
      runLog: join(dir, 'run.log'),
      items: sessionItems,
      checkpoints: [],
      metrics: {},
      lastStep: 0,
      previews: [],
      error: '',
    }
    writeDataset(meta)
    writeConfig(meta)
    saveMeta(meta)
    if (init) {
      const latest = ensureDir(join(meta.saveDir, 'latest'))
      copyFileSync(init.weights, join(latest, init.file || 'lora_weights.safetensors'))
      if (init.config && isFile(init.config)) copyFileSync(init.config, join(latest, 'lora_config.json'))
      draft.initWeights = null
      saveDraft(draft)
      try {
        rmSync(join(trainRoot, 'inits', init.id), { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
    currentSessionId = id
    writeFileSync(meta.runLog, '', 'utf8')
    spawnTrainer(meta)
    const warning =
      draft.items.length < 5 || draft.items.length > 50
        ? `当前 ${draft.items.length} 个样本；推荐 5–50 个，数量过少/过多可能影响效果。`
        : ''
    return { ok: true, sessionId: id, warning, session: sessionView(meta), jsonlPath: meta.datasetPath }
  }

  const pauseSession = () => {
    if (!active) throw new Error('当前没有正在运行的训练')
    active.pauseRequested = true
    active.meta.status = 'pausing'
    saveMeta(active.meta)
    appendLine(active.meta, '[train] 收到暂停请求，正在让训练器保存检查点…')
    try {
      active.child.kill('SIGINT')
    } catch {
      /* ignore */
    }
    active.pauseTimer = setTimeout(() => {
      if (!active) return
      try {
        active.child.kill()
      } catch {
        /* ignore */
      }
    }, 20_000)
    active.pauseTimer.unref?.()
    return { ok: true, status: 'pausing' }
  }
  const resumeSession = (payload = {}) => {
    if (active) throw new Error('已有训练在运行')
    const meta = loadMeta(payload.sessionId) || currentMeta()
    if (!meta) throw new Error('找不到训练会话')
    if (!['paused', 'interrupted', 'failed'].includes(meta.status)) throw new Error('这个训练当前不需要继续')
    if (!isDir(join(meta.saveDir, 'latest')) && !readdirSync(meta.saveDir).some((name) => /^step_\d+$/.test(name))) {
      throw new Error('没有找到可继续的检查点')
    }
    currentSessionId = meta.id
    meta.status = 'starting'
    meta.error = ''
    saveMeta(meta)
    appendLine(meta, '[train] 从最新检查点继续训练…')
    spawnTrainer(meta)
    return { ok: true, sessionId: meta.id, session: sessionView(meta) }
  }
  const stopSession = () => {
    if (!active) throw new Error('当前没有正在运行的训练')
    active.stopRequested = true
    active.meta.status = 'stopping'
    saveMeta(active.meta)
    appendLine(active.meta, '[train] 收到停止请求…')
    try {
      active.child.kill()
    } catch {
      /* ignore */
    }
    return { ok: true, status: 'stopping' }
  }

  const deleteCheckpoint = (payload = {}) => {
    const meta = loadMeta(payload.sessionId) || currentMeta()
    if (!meta) throw new Error('找不到训练会话')
    const id = String(payload.checkpointId || '')
    const checkpoint = (meta.checkpoints || []).find((c) => c.id === id)
    if (!checkpoint) throw new Error('找不到这个训练版本')
    try {
      if (checkpoint.dir && isDir(checkpoint.dir)) rmSync(checkpoint.dir, { recursive: true, force: true })
      if (checkpoint.kind === 'step') {
        const latestState = readJson(join(meta.saveDir || '', 'latest', 'training_state.json'), {})
        if (Number(latestState?.step) === Number(checkpoint.step)) {
          rmSync(join(meta.saveDir, 'latest'), { recursive: true, force: true })
        }
      }
    } catch (e) {
      throw new Error(`删除失败：${String(e?.message || e)}`)
    }
    meta.checkpoints = (meta.checkpoints || []).filter((c) => c.id !== id)
    meta.previews = (meta.previews || []).filter((p) => p.checkpointId !== id)
    saveMeta(meta)
    return { ok: true, session: sessionView(meta) }
  }

  const previewCheckpoint = async (payload = {}) => {
    const meta = loadMeta(payload.sessionId) || currentMeta()
    if (!meta) throw new Error('找不到训练会话')
    const checkpoint = (meta.checkpoints || []).find((c) => c.id === String(payload.checkpointId || ''))
    if (!checkpoint) throw new Error('找不到这个训练版本')
    if (!checkpoint.weights || !isFile(checkpoint.weights)) throw new Error('这个版本没有可用的 LoRA 权重')
    if (!checkpoint.config || !isFile(checkpoint.config)) throw new Error('这个版本缺少 lora_config.json')
    const first = (meta.items || [])[0]
    if (!first || !isFile(first.path)) throw new Error('找不到训练参考音')
    const tag = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)
    const dir = ensureDir(join(meta.sessionDir, 'previews', `preview_${tag}`))
    copyFileSync(checkpoint.weights, join(dir, 'lora_weights.safetensors'))
    copyFileSync(checkpoint.config, join(dir, 'lora_config.json'))
    copyFileSync(first.path, join(dir, 'ref.wav'))
    writeFileSync(join(dir, 'ref.txt'), String(first.text || '').trim(), 'utf8')
    const out = join(dir, 'preview.wav')
    const text = String(payload.text || '你好，我是训练后的声线。').trim().slice(0, 2000)
    await previewVoxCPM({ weightsDir: dir, text, out })
    const entry = {
      checkpointId: checkpoint.id,
      text,
      file: out,
      url: audioUrl(out) || '',
      at: nowIso(),
    }
    meta.previews = [entry, ...(meta.previews || [])].slice(0, 20)
    saveMeta(meta)
    return { ok: true, url: entry.url, text, checkpointId: checkpoint.id, session: sessionView(meta) }
  }

  const exportPackage = async (payload = {}) => {
    const draft = loadDraft(payload.draftId) || ensureDraft(payload.presetId)
    const session = payload.sessionId ? loadMeta(payload.sessionId) : null
    const items = session?.items?.length ? session.items : draft.items
    if (!items.length) throw new Error('还没有可导出的音频')
    const base = resolve(String(payload.dir || trainCfg().exportDir || join(trainRoot, 'exports')))
    ensureDir(base)
    if (!isDir(base)) throw new Error(`导出地址不是目录：${base}`)
    const stamp = `${Date.now()}-${randomUUID().slice(0, 4)}`
    const dir = join(base, `voxcpm_autodl_trainset_${stamp}`)
    ensureDir(dir)
    const audioDir = ensureDir(join(dir, 'audio'))
    const rows = []
    let totalSeconds = 0
    items.forEach((item, index) => {
      const text = String(item.text || '').trim()
      if (!text) throw new Error(`第 ${index + 1} 段还没有角色台词，先补充后再导出`)
      const source = item.path
      if (!source || !isFile(source)) throw new Error(`第 ${index + 1} 段音频不存在：${source}`)
      const target = join(audioDir, `${index + 1}.wav`)
      copyFileSync(source, target)
      rows.push({ audio: `audio/${index + 1}.wav`, text })
      totalSeconds += Number(item.durationSec || 0)
    })
    const trainPath = join(dir, 'train.jsonl')
    const jsonl = rows
      .map((row) => `{"audio": ${JSON.stringify(row.audio)}, "text": ${JSON.stringify(row.text)}}`)
      .join('\n')
    writeFileSync(trainPath, `${jsonl}\n`, 'utf8')
    const minutes = totalSeconds > 0 ? (totalSeconds / 60).toFixed(1) : '—'
    const steps = clamp(payload.steps, 10, 100000, session?.steps || trainCfg().steps || 1000)
    const loraR = clamp(payload.loraR, 4, 128, session?.loraR || trainCfg().loraR || 32)
    const readmePath = join(dir, 'README_AutoDL.txt')
    const readme = [
      'VoxCPM2 单说话人 LoRA 微调数据包（AutoDL 用）',
      '=================================================',
      `audio/           ${rows.length} 个 16 kHz 单声道 WAV（PCM_16），合计 ${minutes} 分钟`,
      `train.jsonl      ${rows.length} 行，格式 {"audio": "audio/N.wav", "text": "台词"}`,
      '',
      '上传建议',
      '  把本包解压到 AutoDL 的数据盘：/root/autodl-tmp/voxcpm_data/',
      '    /root/autodl-tmp/voxcpm_data/audio/1.wav ... ' + rows.length + '.wav',
      '    /root/autodl-tmp/voxcpm_data/train.jsonl',
      '',
      '命令速查（在 AutoDL 的 JupyterLab 终端里）',
      '  # 1) 拉代码',
      '  source /etc/network_turbo',
      '  git clone https://github.com/OpenBMB/VoxCPM.git',
      '  cd VoxCPM && pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple',
      '  pip install -e .',
      '',
      '  # 2) 下权重（国内走 ModelScope）',
      '  pip install -i https://pypi.tuna.tsinghua.edu.cn/simple modelscope',
      '  modelscope download --model OpenBMB/VoxCPM2 --local_dir /root/autodl-tmp/models/VoxCPM2',
      '',
      '  # 3) 校验数据',
      '  python -c "from voxcpm.training.validate import validate_manifest as v; r=v(\'/root/autodl-tmp/voxcpm_data/train.jsonl\'); print(r.is_valid())"',
      '',
      '  # 4) 修改 conf/voxcpm_v2/voxcpm_finetune_lora.yaml：',
      '  #      train_manifest: /root/autodl-tmp/voxcpm_data/train.jsonl',
      '  #      pretrained_path: /root/autodl-tmp/models/VoxCPM2',
      `  #      lora.r: ${loraR}    num_iters: ${steps}`,
      '  python scripts/train_voxcpm_finetune.py --config_path conf/voxcpm_v2/voxcpm_finetune_lora.yaml',
      '',
      '说明：本包与实测可用的 voxcpm_autodl_trainset.zip 结构一致：',
      '  audio/1.wav ... N.wav + train.jsonl + README_AutoDL.txt',
      'train.jsonl 使用相对路径 audio/N.wav，不需要改写路径。',
    ].join('\n')
    writeFileSync(readmePath, `${readme}\n`, 'utf8')
    let zipPath = ''
    const zip = `${dir}.zip`
    const helper = join(dirname(defaultScript), 'zip_dir.py')
    const py = pythonPath()
    if (py && isFile(py) && isFile(helper)) {
      const res = await runProcess(py, [helper, dir, zip], dirname(dir), 120_000)
      if (res.ok && isFile(zip)) zipPath = zip
    }
    if (!zipPath && process.platform === 'win32') {
      const command = `Compress-Archive -Path "${dir}\\*" -DestinationPath "${zip}" -Force`
      const res = await runProcess('powershell.exe', ['-NoProfile', '-Command', command], dirname(dir), 120_000)
      if (res.ok && isFile(zip)) zipPath = zip
    }
    return {
      ok: true,
      dir,
      trainPath,
      readmePath,
      zipPath,
      count: rows.length,
      seconds: totalSeconds,
    }
  }

  const deleteLogs = async (payload = {}) => {
    const meta = loadMeta(payload.sessionId) || currentMeta()
    if (!meta) throw new Error('找不到训练会话')
    try {
      if (meta.runLog && isFile(meta.runLog)) rmSync(meta.runLog, { force: true })
      if (meta.saveDir && isFile(join(meta.saveDir, 'train.log'))) rmSync(join(meta.saveDir, 'train.log'), { force: true })
      if (meta.sessionDir && isDir(join(meta.sessionDir, 'logs'))) rmSync(join(meta.sessionDir, 'logs'), { recursive: true, force: true })
      meta.logsDeletedAt = nowIso()
      saveMeta(meta)
    } catch (e) {
      throw new Error(`删除日志失败：${String(e?.message || e)}`)
    }
    return { ok: true, session: sessionView(meta) }
  }

  const openLog = async (payload = {}) => {
    const meta = loadMeta(payload.sessionId) || currentMeta()
    if (!meta) throw new Error('找不到训练会话')
    const file = payload.crash
      ? meta.crashLog && isFile(meta.crashLog)
        ? meta.crashLog
        : ''
      : meta.runLog && isFile(meta.runLog)
        ? meta.runLog
        : meta.saveDir && isFile(join(meta.saveDir, 'train.log'))
          ? join(meta.saveDir, 'train.log')
          : ''
    if (!file) throw new Error(payload.crash ? '崩溃日志不存在或已超过 3 天' : '日志文件不存在或已删除')
    if (process.platform === 'win32') {
      const escaped = file.replace(/'/g, "''")
      await runProcess('powershell.exe', ['-NoProfile', '-Command', `Start-Process -FilePath '${escaped}'`], dirname(file), 20_000)
    } else if (process.platform === 'darwin') {
      await runProcess('open', [file], dirname(file), 20_000)
    } else {
      await runProcess('xdg-open', [file], dirname(file), 20_000)
    }
    return { ok: true, path: file }
  }

  const cleanupCrashLogs = () => {
    const cutoff = Date.now() - 3 * 24 * 60 * 60 * 1000
    for (const meta of listMetas()) {
      const dir = join(meta.sessionDir, 'crash')
      if (!isDir(dir)) continue
      try {
        for (const name of readdirSync(dir)) {
          if (!/^crash-.*\.log$/i.test(name)) continue
          const file = join(dir, name)
          if (statSync(file).mtimeMs < cutoff) rmSync(file, { force: true })
        }
      } catch {
        /* ignore */
      }
      if (meta.crashLog && !isFile(meta.crashLog)) {
        meta.crashLog = ''
        saveMeta(meta)
      }
    }
  }

  const cleanupLogs = () => {
    cleanupCrashLogs()
    const days = clamp(trainCfg().logRetentionDays, 1, 365, 7)
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000
    for (const meta of listMetas()) {
      if (!meta.finishedAt || meta.logsDeletedAt) continue
      const finished = Date.parse(meta.finishedAt)
      if (!Number.isFinite(finished) || finished > cutoff) continue
      try {
        if (meta.runLog && isFile(meta.runLog)) rmSync(meta.runLog, { force: true })
        if (meta.saveDir && isFile(join(meta.saveDir, 'train.log'))) rmSync(join(meta.saveDir, 'train.log'), { force: true })
        if (meta.sessionDir && isDir(join(meta.sessionDir, 'logs'))) rmSync(join(meta.sessionDir, 'logs'), { recursive: true, force: true })
        meta.logsDeletedAt = nowIso()
        saveMeta(meta)
        log(`训练日志已按 7 天策略清理：${meta.id}`)
      } catch (e) {
        log(`清理训练日志失败：${meta.id} ${String(e?.message || e)}`)
      }
    }
  }

  const handleLog = (req, res, url) => {
    try {
      const meta = loadMeta(url.searchParams.get('sessionId')) || currentMeta()
      if (!meta) throw new Error('找不到训练会话')
      const file = meta.runLog && isFile(meta.runLog) ? meta.runLog : join(meta.saveDir || '', 'train.log')
      if (!isFile(file)) throw new Error('训练日志已过期或不存在（默认保存 7 天）')
      const body = readFileSync(file)
      if (url.searchParams.get('download') === '1') {
        res.writeHead(200, {
          'content-type': 'text/plain; charset=utf-8',
          'content-disposition': `attachment; filename="voice-lab-main-train-${meta.id}.log"`,
          'content-length': body.length,
        })
        res.end(body)
        return
      }
      sendJson(res, 200, { ok: true, lines: readTail(file, 500) })
    } catch (e) {
      sendJson(res, 404, { ok: false, error: String(e?.message || e) })
    }
  }

  const handleAction = async (action, payload = {}) => {
    switch (action) {
      case 'train.state':
        return { ok: true, train: state() }
      case 'train.draft.current': {
        const draft = ensureDraft(payload.presetId)
        return { ok: true, draft: draftView(draft) }
      }
      case 'train.draft.new': {
        const draft = newDraft()
        return { ok: true, draft: draftView(draft) }
      }
      case 'train.draft.update': {
        const draft = loadDraft(payload.draftId) || ensureDraft(payload.presetId)
        if (Array.isArray(payload.items)) {
          for (const update of payload.items) {
            const item = draft.items.find((x) => x.id === update.id)
            if (item) item.text = String(update.text || '').slice(0, 2000)
          }
        }
        if (payload.texts && typeof payload.texts === 'object') {
          for (const [id, text] of Object.entries(payload.texts)) {
            const item = draft.items.find((x) => x.id === id)
            if (item) item.text = String(text || '').slice(0, 2000)
          }
        }
        saveDraft(draft)
        currentDraftId = draft.id
        return { ok: true, draft: draftView(draft) }
      }
      case 'train.draft.remove': {
        const draft = loadDraft(payload.draftId) || ensureDraft(payload.presetId)
        const item = draft.items.find((x) => x.id === String(payload.itemId || ''))
        if (!item) throw new Error('找不到这个音频')
        for (const file of [item.original, item.path]) {
          try {
            if (file && isFile(file)) rmSync(file, { force: true })
          } catch {
            /* ignore */
          }
        }
        draft.items = draft.items.filter((x) => x.id !== item.id)
        draft.items.forEach((x, index) => {
          x.index = index + 1
        })
        saveDraft(draft)
        return { ok: true, draft: draftView(draft) }
      }
      case 'train.draft.removeMany': {
        const draft = loadDraft(payload.draftId) || ensureDraft(payload.presetId)
        const ids = Array.isArray(payload.itemIds) ? [...new Set(payload.itemIds.map(String))] : []
        if (!ids.length) throw new Error('没有选中音频')
        const removeSet = new Set(ids)
        for (const item of draft.items) {
          if (!removeSet.has(item.id)) continue
          for (const file of [item.original, item.path]) {
            try {
              if (file && isFile(file)) rmSync(file, { force: true })
            } catch {
              /* ignore */
            }
          }
        }
        draft.items = draft.items.filter((item) => !removeSet.has(item.id))
        draft.items.forEach((item, index) => {
          item.index = index + 1
        })
        saveDraft(draft)
        return { ok: true, draft: draftView(draft), removed: ids.length }
      }
      case 'train.draft.reorder': {
        const draft = loadDraft(payload.draftId) || ensureDraft(payload.presetId)
        const ids = Array.isArray(payload.itemIds) ? payload.itemIds.map(String) : []
        const byId = new Map(draft.items.map((item) => [item.id, item]))
        if (
          ids.length !== draft.items.length ||
          new Set(ids).size !== ids.length ||
          ids.some((id) => !byId.has(id))
        ) {
          throw new Error('顺序不完整，请刷新后重试')
        }
        draft.items = ids.map((id) => byId.get(id))
        draft.items.forEach((item, index) => {
          item.index = index + 1
        })
        saveDraft(draft)
        return { ok: true, draft: draftView(draft) }
      }
      case 'train.draft.jsonl': {
        const draft = loadDraft(payload.draftId) || ensureDraft(payload.presetId)
        const pathMode = payload.pathMode === 'normalized' ? 'normalized' : 'original'
        return {
          ok: true,
          pathMode,
          lines: draft.items.map((item) => {
            const audio = pathMode === 'normalized' ? item.path : item.original || item.path
            return JSON.stringify({ audio, text: String(item.text || '').trim() })
          }),
        }
      }
      case 'train.weights.init':
        return importWeights({ ...payload, keepDraft: true })
      case 'train.importWeights':
        return importWeights(payload)
      case 'train.weights.clear':
        return clearImportedWeights(payload)
      case 'train.mode':
        return setMode(payload)
      case 'train.start':
        return startSession(payload)
      case 'train.pause':
        return pauseSession()
      case 'train.resume':
        return resumeSession(payload)
      case 'train.stop':
        return stopSession()
      case 'train.session.select': {
        const meta = loadMeta(payload.sessionId)
        if (!meta) throw new Error('找不到训练会话')
        currentSessionId = meta.id
        return { ok: true, session: sessionView(meta) }
      }
      case 'train.checkpoint.delete':
        return deleteCheckpoint(payload)
      case 'train.preview':
        return previewCheckpoint(payload)
      case 'train.export':
        return exportPackage(payload)
      case 'train.log.delete':
        return deleteLogs(payload)
      case 'train.log.open':
        return openLog(payload)
      case 'train.logs.cleanup':
        cleanupLogs()
        return { ok: true, train: state() }
      default:
        throw new Error(`未知训练操作：${action}`)
    }
  }

  const stopAll = () => {
    if (cleanupTimer) clearInterval(cleanupTimer)
    if (!active) return
    try {
      active.stopRequested = true
      active.meta.status = 'interrupted'
      saveMeta(active.meta)
      active.child.kill()
    } catch {
      /* ignore */
    }
    if (active?.watcher) clearInterval(active.watcher)
    if (active?.extractor) clearInterval(active.extractor)
    active = null
  }

  setTimeout(() => {
    try {
      cleanupLogs()
    } catch {
      /* ignore */
    }
  }, 5000).unref?.()
  cleanupTimer = setInterval(() => {
    try {
      cleanupLogs()
    } catch {
      /* ignore */
    }
  }, 24 * 60 * 60 * 1000)
  cleanupTimer.unref?.()

  const createDraft = (payload = {}) => {
    const draft = newDraft()
    if (payload.name) draft.name = String(payload.name).slice(0, 80)
    saveDraft(draft)
    return draftView(draft)
  }

  const importPreset = async (payload = {}) => {
    const draft = newDraft()
    draft.name = String(payload.name || '从声线导入的多音频训练').slice(0, 80)
    draft.model = 'voxcpm'
    draft.sampleRate = clamp(payload.sampleRate, 8000, 48000, 16000)
    const sources = (Array.isArray(payload.items) ? payload.items : []).slice(0, 100)
    const dir = ensureDir(join(draftDir(draft.id), 'audio'))
    for (const [i, item] of sources.entries()) {
      const source = String(item.source || '')
      if (!source || !isFile(source)) continue
      const index = draft.items.length + 1
      const display = safeName(item.name || basename(source))
      const original = join(dir, `${String(index).padStart(3, '0')}_${display}`)
      copyFileSync(source, original)
      const stem = display.replace(/\.[^.]+$/, '') || 'audio'
      const wav = join(dir, `${String(index).padStart(3, '0')}_${stem}_${draft.sampleRate}.wav`)
      const stats = await normalizeAudio(original, wav, draft.sampleRate)
      draft.items.push({
        id: `a-${Date.now()}-${randomUUID().slice(0, 6)}`,
        index,
        name: display,
        original,
        path: wav,
        text: '',
        sourceSampleRate: stats.sourceSampleRate,
        sampleRate: draft.sampleRate,
        durationSec: stats.durationSec,
        size: statSync(original).size || 0,
        hash: '',
        at: nowIso(),
      })
    }
    if (!draft.items.length) throw new Error('这条声线没有可导入的音频')
    saveDraft(draft)
    currentDraftId = draft.id
    return draftView(draft)
  }

  return {
    state,
    handleAction,
    handleUpload,
    handleLog,
    cleanupLogs,
    stopAll,
    getSession: (id) => loadMeta(id),
    getDraft: (id) => loadDraft(id),
    importPreset,
    createDraft,
    resolveWeights: (path) => resolveWeightsSource(path),
    presetInfo,
    setMode,
    ensurePreset,
    migrateSessionsToSaves,
  }
}
