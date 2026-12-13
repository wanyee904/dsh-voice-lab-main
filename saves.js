/**
 * 声线存档（saves）数据层。
 *
 * 目录结构：
 *   <data>/saves/<声线名>/voice.json
 *   <data>/saves/<声线名>/emotion.json
 *   <data>/saves/<声线名>/engine/engine.json
 *   <data>/saves/<声线名>/train/train.json
 *   <data>/saves/<声线名>/train/sessions/<旧训练会话>/...
 *   <data>/history/history.json
 *   <data>/setting/setting.json
 *
 * 旧版 presets/ 与 train/ 不移动、不删除；迁移只复制需要的资产，
 * 旧数据仍是可回退的事实来源。
 */
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'

const SCHEMA = 1
const SAVE_ASSETS = ['ref.wav', 'ref.txt', 'speak.py', 'lora_config.json', 'lora_weights.safetensors']
const SAVE_NAME_MAX = 48

function ensureDir(dir) {
  try {
    mkdirSync(dir, { recursive: true })
    return true
  } catch {
    return false
  }
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJson(file, value) {
  ensureDir(dirname(file))
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function isFile(file) {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

function isDir(file) {
  try {
    return statSync(file).isDirectory()
  } catch {
    return false
  }
}

function nowIso() {
  return new Date().toISOString()
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

/** 只允许一个普通文件夹名，不允许路径穿越。 */
export function cleanSaveName(input, fallback = '未命名声线') {
  let name = String(input || '')
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
  if (!name) name = fallback
  if (name.length > SAVE_NAME_MAX) name = name.slice(0, SAVE_NAME_MAX).trim()
  if (!name || name === '.' || name === '..') name = fallback
  return name
}

function uniqueName(root, name) {
  const base = cleanSaveName(name)
  let candidate = base
  let index = 2
  while (existsSync(join(root, candidate))) {
    candidate = `${base} (${index})`
    index += 1
  }
  return candidate
}

function readMaybe(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

function firstQuotedPath(text) {
  const match = String(text || '').match(/"([^"]+\.exe)"/i)
  return match ? match[1] : ''
}

function parseCommand(command) {
  const template = String(command?.template || '')
  return {
    template,
    cwd: String(command?.cwd || ''),
    timeoutSec: Number(command?.timeoutSec) || 600,
    pythonPath: firstQuotedPath(template),
  }
}

function safePresetId(preset) {
  return /^[a-z0-9_-]{3,64}$/.test(String(preset?.id || '')) ? String(preset.id) : ''
}

function voiceFile(dir) {
  return join(dir, 'voice.json')
}
function engineFile(dir) {
  return join(dir, 'engine', 'engine.json')
}
function trainFile(dir) {
  return join(dir, 'train', 'train.json')
}
function emotionFile(dir) {
  return join(dir, 'emotion.json')
}

export function createSaves({ root, presetsDir, log = () => {}, settingsRef = () => ({}) }) {
  const rootPath = resolve(root)
  const savesDir = join(rootPath, 'saves')
  const historyDir = join(rootPath, 'history')
  const settingDir = join(rootPath, 'setting')
  const indexFile = join(savesDir, '_index.json')

  const pathsFor = (id) => {
    const name = cleanSaveName(id, '')
    if (!name || name !== id) return null
    const dir = join(savesDir, name)
    return {
      id: name,
      dir,
      voice: voiceFile(dir),
      engine: engineFile(dir),
      train: trainFile(dir),
      emotion: emotionFile(dir),
      sessions: join(dir, 'train', 'sessions'),
      versions: join(dir, 'train', 'versions'),
      audio: join(dir, 'train', 'audio'),
      logs: join(dir, 'train', 'logs'),
      exports: join(dir, 'train', 'exports'),
    }
  }

  const ensureLayout = () => {
    ensureDir(savesDir)
    ensureDir(historyDir)
    ensureDir(settingDir)
    ensureDir(join(historyDir, 'audio'))
    if (!isFile(join(historyDir, 'history.json'))) writeJson(join(historyDir, 'history.json'), { schema: SCHEMA, items: [], keep: 200 })
    if (!isFile(join(settingDir, 'setting.json'))) writeJson(join(settingDir, 'setting.json'), { schema: SCHEMA, historyKeep: 200 })
    if (!isFile(indexFile)) writeJson(indexFile, { schema: SCHEMA, migratedAt: '', saves: {} })
  }

  const readVoice = (p) => {
    const raw = readJson(p.voice, null)
    if (!raw || typeof raw !== 'object') return null
    const voice = {
      schema: SCHEMA,
      id: p.id,
      name: cleanSaveName(raw.name || p.id),
      presetId: safePresetId({ id: raw.presetId }),
      engine: ['voxcpm', 'command', 'moss', 'openai', 'httpjson'].includes(raw.engine) ? raw.engine : 'voxcpm',
      createdAt: raw.createdAt || nowIso(),
      updatedAt: raw.updatedAt || nowIso(),
      locked: raw.locked === true,
      note: String(raw.note || ''),
      emotion: String(raw.emotion || ''),
      ref: raw.ref && typeof raw.ref === 'object' ? raw.ref : null,
    }
    voice.engineConfig = readEngine(p, voice)
    voice.trainConfig = readTrain(p, voice)
    voice.emotion = readEmotion(p, voice)
    voice.path = p.dir
    voice.trainPath = join(p.dir, 'train')
    voice.enginePath = join(p.dir, 'engine')
    return voice
  }

  const readEngine = (p, voice) => {
    const raw = readJson(p.engine, null)
    const defaults = {
      engine: voice.engine,
      pythonPath: '',
      baseModel: '',
      weightsDir: '',
      cfgValue: 2,
      steps: 20,
      seed: 1234,
      normalize: false,
      command: { template: '', cwd: p.dir, timeoutSec: 600 },
    }
    if (!raw || typeof raw !== 'object') return defaults
    return {
      ...defaults,
      ...raw,
      engine: ['voxcpm', 'command', 'moss', 'openai', 'httpjson'].includes(raw.engine) ? raw.engine : voice.engine,
      cfgValue: Number.isFinite(Number(raw.cfgValue)) ? Number(raw.cfgValue) : defaults.cfgValue,
      steps: Number.isFinite(Number(raw.steps)) ? Number(raw.steps) : defaults.steps,
      seed: Number.isFinite(Number(raw.seed)) ? Number(raw.seed) : defaults.seed,
      normalize: raw.normalize === true,
      command: { ...defaults.command, ...(raw.command && typeof raw.command === 'object' ? raw.command : {}) },
    }
  }

  const readTrain = (p, voice) => {
    const raw = readJson(p.train, null)
    const base = {
      model: 'voxcpm',
      sampleRate: 16000,
      steps: 1000,
      loraR: 32,
      checkpointEverySteps: 100,
      checkpointEverySec: 300,
      pathMode: 'copy',
      smartProtection: true,
      targetPresetId: voice.presetId,
      sessions: [],
    }
    if (!raw || typeof raw !== 'object') return base
    return {
      ...base,
      ...raw,
      targetPresetId: raw.targetPresetId || voice.presetId,
      sessions: Array.isArray(raw.sessions) ? raw.sessions.map(String) : [],
    }
  }

  const readEmotion = (p, voice) => {
    const raw = readJson(p.emotion, null)
    const text = raw && typeof raw === 'object' ? String(raw.text || '') : ''
    return text || voice.emotion || ''
  }

  const writeVoice = (p, voice) => {
    const next = {
      schema: SCHEMA,
      id: p.id,
      name: voice.name,
      presetId: voice.presetId,
      engine: voice.engine,
      createdAt: voice.createdAt,
      updatedAt: nowIso(),
      locked: voice.locked === true,
      note: String(voice.note || ''),
      emotion: String(voice.emotion || ''),
      ref: voice.ref || null,
    }
    writeJson(p.voice, next)
    return next
  }

  const writeEngine = (p, voice, config) => {
    const current = readEngine(p, voice)
    const next = {
      ...current,
      ...(config && typeof config === 'object' ? config : {}),
      command: {
        ...(current.command || {}),
        ...(config?.command && typeof config.command === 'object' ? config.command : {}),
      },
    }
    next.engine = ['voxcpm', 'command', 'moss', 'openai', 'httpjson'].includes(next.engine) ? next.engine : voice.engine
    writeJson(p.engine, next)
    if (voice.presetId) {
      const presetPath = join(presetsDir, voice.presetId, 'preset.json')
      const preset = readJson(presetPath, null)
      if (preset && typeof preset === 'object') {
        preset.engine = next.engine
        if (next.engine === 'command') {
          preset.command = {
            template: String(next.command?.template || ''),
            cwd: String(next.command?.cwd || p.dir),
            timeoutSec: Number(next.command?.timeoutSec) || 600,
          }
        } else if (preset.command) {
          delete preset.command
        }
        preset.updatedAt = nowIso()
        writeJson(presetPath, preset)
      }
    }
    return next
  }

  const writeTrain = (p, voice, config) => {
    const current = readTrain(p, voice)
    const next = {
      ...current,
      ...(config && typeof config === 'object' ? config : {}),
      sessions: Array.isArray(config?.sessions) ? config.sessions.map(String) : current.sessions,
      targetPresetId: voice.presetId,
    }
    writeJson(p.train, next)
    return next
  }

  const setEmotion = (p, text) => {
    const value = String(text || '').trim().slice(0, 120)
    writeJson(p.emotion, { schema: SCHEMA, text: value, updatedAt: nowIso() })
    const voice = readVoice(p)
    if (voice) writeVoice(p, { ...voice, emotion: value })
    return value
  }

  const create = ({ name, presetId = '', engine = 'voxcpm', emotion = '' } = {}) => {
    ensureLayout()
    const id = uniqueName(savesDir, name || '未命名声线')
    const p = pathsFor(id)
    if (!p) throw new Error('声线名称不合法')
    ensureDir(p.dir)
    ensureDir(join(p.dir, 'engine'))
    ensureDir(join(p.dir, 'train'))
    ensureDir(p.sessions)
    ensureDir(p.versions)
    ensureDir(p.audio)
    ensureDir(p.logs)
    ensureDir(p.exports)
    const settings = settingsRef() || {}
    const voice = {
      schema: SCHEMA,
      id,
      name: id,
      presetId: safePresetId({ id: presetId }),
      engine: ['voxcpm', 'command', 'moss', 'openai', 'httpjson'].includes(engine) ? engine : 'voxcpm',
      createdAt: nowIso(),
      updatedAt: nowIso(),
      locked: false,
      note: '',
      emotion: '',
      ref: null,
    }
    writeVoice(p, voice)
    writeJson(p.engine, {
      engine: voice.engine,
      pythonPath: String(settings.voxcpm?.pythonPath || ''),
      baseModel: String(settings.voxcpm?.baseModel || ''),
      weightsDir: String(settings.voxcpm?.weightsDir || ''),
      cfgValue: Number(settings.voxcpm?.cfgValue) || 2,
      steps: Number(settings.voxcpm?.steps) || 20,
      seed: Number(settings.voxcpm?.seed) || 1234,
      normalize: settings.voxcpm?.normalize === true,
      command: { template: '', cwd: p.dir, timeoutSec: 600 },
    })
    writeJson(p.train, {
      model: 'voxcpm',
      sampleRate: 16000,
      steps: Number(settings.train?.steps) || 1000,
      loraR: Number(settings.train?.loraR) || 32,
      checkpointEverySteps: Number(settings.train?.checkpointEverySteps) || 100,
      checkpointEverySec: Number(settings.train?.checkpointEverySec) || 300,
      pathMode: String(settings.train?.pathMode || 'copy'),
      smartProtection: settings.train?.smartProtection !== false,
      targetPresetId: voice.presetId,
      sessions: [],
    })
    if (emotion) setEmotion(p, emotion)
    touchIndex(id, voice.presetId)
    return readVoice(p)
  }

  const list = () => {
    ensureLayout()
    let entries = []
    try {
      entries = readdirSync(savesDir, { withFileTypes: true })
    } catch {
      return []
    }
    const out = []
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === '_trash' || entry.name === '_index') continue
      const p = pathsFor(entry.name)
      if (!p) continue
      const voice = readVoice(p)
      if (voice) out.push(voice)
    }
    out.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    return out
  }

  const get = (id) => {
    const p = pathsFor(id)
    if (!p) return null
    return readVoice(p)
  }

  const touchIndex = (id, presetId) => {
    const index = readJson(indexFile, { schema: SCHEMA, saves: {} }) || { schema: SCHEMA, saves: {} }
    index.schema = SCHEMA
    index.saves = index.saves && typeof index.saves === 'object' ? index.saves : {}
    index.saves[id] = { presetId: presetId || '', updatedAt: nowIso() }
    writeJson(indexFile, index)
  }

  const copyAsset = (from, to) => {
    if (!isFile(from)) return false
    ensureDir(dirname(to))
    try {
      copyFileSync(from, to)
      return true
    } catch (e) {
      log(`复制声线资产失败 ${from} → ${to}: ${String(e?.message || e)}`)
      return false
    }
  }

  const copySessionMeta = (source, target) => {
    if (!isDir(source)) return false
    ensureDir(target)
    for (const name of ['meta.json', 'config.yaml', 'dataset.jsonl', 'run.log', 'crash.log']) {
      const from = join(source, name)
      if (isFile(from)) copyAsset(from, join(target, name))
    }
    const crashDir = join(source, 'crash')
    if (isDir(crashDir)) {
      ensureDir(join(target, 'crash'))
      for (const name of readdirSync(crashDir)) {
        if (!/^crash-.*\.log$/i.test(name)) continue
        const from = join(crashDir, name)
        if (isFile(from)) copyAsset(from, join(target, 'crash', name))
      }
    }
    return true
  }

  const migrate = () => {
    ensureLayout()
    const index = readJson(indexFile, { schema: SCHEMA, saves: {} }) || { schema: SCHEMA, saves: {} }
    const done = index.migratedAt ? new Set(Object.keys(index.saves || {})) : new Set()
    let changed = false
    let presetEntries = []
    try {
      presetEntries = readdirSync(presetsDir, { withFileTypes: true }).filter((e) => e.isDirectory())
    } catch {
      presetEntries = []
    }
    const settings = settingsRef() || {}
    for (const entry of presetEntries) {
      const presetDir = join(presetsDir, entry.name)
      const preset = readJson(join(presetDir, 'preset.json'), null)
      if (!preset || typeof preset !== 'object') continue
      const presetId = safePresetId(preset)
      if (!presetId) continue
      const existing = list().find((v) => v.presetId === presetId)
      if (existing) continue
      const name = uniqueName(savesDir, preset.name || entry.name)
      const p = pathsFor(name)
      if (!p) continue
      ensureDir(p.dir)
      ensureDir(join(p.dir, 'engine'))
      ensureDir(join(p.dir, 'train'))
      ensureDir(p.sessions)
      ensureDir(p.versions)
      ensureDir(p.audio)
      ensureDir(p.logs)
      ensureDir(p.exports)
      const isCommand = preset.engine === 'command' && preset.command
      const loadedSource = String(preset.loadedWeights?.source || '')
      const command = parseCommand(preset.command)
      const refFile = preset.reference?.file || 'ref.wav'
      if (isFile(join(presetDir, refFile))) copyAsset(join(presetDir, refFile), join(p.dir, 'ref.wav'))
      if (isFile(join(presetDir, 'ref.txt'))) copyAsset(join(presetDir, 'ref.txt'), join(p.dir, 'ref.txt'))
      if (isFile(join(presetDir, 'speak.py'))) copyAsset(join(presetDir, 'speak.py'), join(p.dir, 'engine', 'speak.py'))
      for (const asset of ['lora_config.json', 'lora_weights.safetensors']) {
        if (isFile(join(presetDir, asset))) copyAsset(join(presetDir, asset), join(p.dir, 'engine', asset))
      }
      for (const preview of preset.previews || []) {
        const file = String(preview?.file || '')
        if (!file) continue
        const from = join(presetDir, 'previews', file)
        if (isFile(from)) copyAsset(from, join(p.dir, 'engine', 'previews', file))
      }
      const voice = {
        schema: SCHEMA,
        id: name,
        name: cleanSaveName(preset.name || entry.name),
        presetId,
        engine: isCommand ? 'command' : 'voxcpm',
        createdAt: preset.createdAt || nowIso(),
        updatedAt: preset.updatedAt || nowIso(),
        locked: preset.locked === true,
        note: String(preset.note || ''),
        emotion: String(settings.ui?.emotionByPreset?.[presetId] || ''),
        ref: { file: 'ref.wav', text: isFile(join(p.dir, 'ref.txt')) ? 'ref.txt' : '' },
      }
      writeVoice(p, voice)
      const engineConfig = {
        engine: voice.engine,
        pythonPath: isCommand ? command.pythonPath || String(settings.voxcpm?.pythonPath || '') : String(settings.voxcpm?.pythonPath || ''),
        baseModel: String(settings.voxcpm?.baseModel || ''),
        weightsDir: isCommand ? loadedSource || p.dir : String(settings.voxcpm?.weightsDir || ''),
        cfgValue: Number(settings.voxcpm?.cfgValue) || 2,
        steps: Number(settings.voxcpm?.steps) || 20,
        seed: Number(settings.voxcpm?.seed) || 1234,
        normalize: settings.voxcpm?.normalize === true,
        command: isCommand
          ? {
              template: String(preset.command.template || '').replaceAll(presetDir, join(p.dir, 'engine')),
              cwd: String(preset.command.cwd || p.dir).replaceAll(presetDir, join(p.dir, 'engine')),
              timeoutSec: Number(preset.command.timeoutSec) || 600,
            }
          : { template: '', cwd: join(p.dir, 'engine'), timeoutSec: 600 },
      }
      writeJson(p.engine, engineConfig)
      writeJson(p.train, {
        model: 'voxcpm',
        sampleRate: 16000,
        steps: Number(settings.train?.steps) || 1000,
        loraR: Number(settings.train?.loraR) || 32,
        checkpointEverySteps: Number(settings.train?.checkpointEverySteps) || 100,
        checkpointEverySec: Number(settings.train?.checkpointEverySec) || 300,
        pathMode: String(settings.train?.pathMode || 'copy'),
        smartProtection: settings.train?.smartProtection !== false,
        targetPresetId: presetId,
        sessions: [],
      })
      if (voice.emotion) writeJson(p.emotion, { schema: SCHEMA, text: voice.emotion, updatedAt: nowIso() })
      copyAsset(join(presetDir, 'preset.json'), join(p.dir, 'train', 'legacy-preset.json'))
      index.saves[name] = { presetId, updatedAt: nowIso() }
      changed = true
      log(`saves：已迁移声线「${voice.name}」→ ${p.dir}`)
    }

    // 旧训练会话：按 targetPresetId/presetId 归到对应声线；找不到的放入 _未归档。
    const sessionsRoot = join(rootPath, 'train', 'sessions')
    let sessionEntries = []
    try {
      sessionEntries = readdirSync(sessionsRoot, { withFileTypes: true }).filter((e) => e.isDirectory())
    } catch {
      sessionEntries = []
    }
    if (sessionEntries.length) {
      const byPreset = new Map()
      for (const voice of list()) {
        if (voice.presetId) byPreset.set(voice.presetId, voice)
      }
      let orphan = null
      for (const entry of sessionEntries) {
        const meta = readJson(join(sessionsRoot, entry.name, 'meta.json'), null)
        if (!meta || typeof meta !== 'object') continue
        const target = String(meta.targetPresetId || meta.presetId || '')
        let voice = byPreset.get(target)
        if (!voice) {
          if (!orphan) orphan = list().find((v) => v.id === '_未归档') || create({ name: '_未归档', engine: 'voxcpm' })
          voice = orphan
        }
        if (!voice) continue
        const p = pathsFor(voice.id)
        if (!p) continue
        if (!voice.trainConfig.sessions.includes(entry.name)) {
          voice.trainConfig.sessions.push(entry.name)
          writeTrain(p, voice, { sessions: voice.trainConfig.sessions })
        }
        const targetDir = join(p.sessions, entry.name)
        if (!isDir(targetDir)) copySessionMeta(join(sessionsRoot, entry.name), targetDir)
        changed = true
      }
    }
    if (changed || !index.migratedAt) {
      index.migratedAt = nowIso()
      writeJson(indexFile, index)
    }
    return list()
  }

  const setSetting = (patch = {}) => {
    ensureLayout()
    const file = join(settingDir, 'setting.json')
    const current = readJson(file, { schema: SCHEMA }) || { schema: SCHEMA }
    const next = { ...current, ...patch, schema: SCHEMA, updatedAt: nowIso() }
    writeJson(file, next)
    return next
  }

  const updateEmotion = (id, text) => {
    const p = pathsFor(id)
    if (!p) throw new Error('声线不存在')
    const voice = readVoice(p)
    if (!voice) throw new Error('声线不存在')
    return setEmotion(p, text)
  }

  const updateEngine = (id, config) => {
    const p = pathsFor(id)
    if (!p) throw new Error('声线不存在')
    const voice = readVoice(p)
    if (!voice) throw new Error('声线不存在')
    const next = writeEngine(p, voice, config || {})
    touchIndex(id, voice.presetId)
    return { voice: readVoice(p), engine: next }
  }

  const updateTrain = (id, config) => {
    const p = pathsFor(id)
    if (!p) throw new Error('声线不存在')
    const voice = readVoice(p)
    if (!voice) throw new Error('声线不存在')
    const next = writeTrain(p, voice, config || {})
    touchIndex(id, voice.presetId)
    return { voice: readVoice(p), train: next }
  }

  /**
   * 把全局训练会话镜像到对应声线的 train/sessions。
   * 训练仍由 train.js 在全局目录里执行；这里复制归档，保证用户能在
   * saves/<声线>/train 下看到自己的训练记录与权重。
   */
  const syncTraining = (sessionsRoot) => {
    const root = resolve(String(sessionsRoot || ''))
    if (!root || !isDir(root)) return []
    const byPreset = new Map()
    for (const voice of list()) {
      if (voice.presetId) byPreset.set(String(voice.presetId), voice)
    }
    const copied = []
    for (const name of readdirSync(root)) {
      if (name.startsWith('.') || name.startsWith('_')) continue
      const src = join(root, name)
      if (!isDir(src)) continue
      const meta = readJson(join(src, 'meta.json'), null)
      if (!meta?.presetId) continue
      const voice = byPreset.get(String(meta.presetId))
      const p = voice ? pathsFor(voice.id) : null
      if (!p) continue
      const dst = join(p.sessions, name)
      const markerFile = join(dst, '.mirror.json')
      const marker = readJson(markerFile, null)
      const alreadyFull = isDir(join(dst, 'save')) || isFile(join(dst, 'dataset.jsonl'))
      if (alreadyFull && !marker) continue
      const sourceUpdatedAt = String(meta.updatedAt || '')
      if (marker?.complete === true && marker.sourceUpdatedAt === sourceUpdatedAt) continue
      try {
        cpSync(src, dst, { recursive: true, force: true })
        writeJson(markerFile, {
          sourceUpdatedAt,
          complete: true,
          copiedAt: nowIso(),
        })
        const train = readTrain(p, voice)
        if (!train.sessions.includes(name)) {
          train.sessions.push(name)
          writeTrain(p, voice, train)
        }
        copied.push({ id: voice.id, sessionId: name })
      } catch (e) {
        log(`同步训练会话 ${name} 到「${voice.id}」失败：${e?.message || e}`)
      }
    }
    return copied
  }

  const remove = (id) => {
    const p = pathsFor(id)
    if (!p) throw new Error('声线不存在')
    const dir = p.dir
    ensureDir(join(rootPath, 'saves', '_trash'))
    renameSync(dir, join(rootPath, 'saves', '_trash', `${id}-${Date.now()}`))
    const index = readJson(indexFile, { schema: SCHEMA, saves: {} }) || { schema: SCHEMA, saves: {} }
    if (index.saves) delete index.saves[id]
    writeJson(indexFile, index)
    return true
  }

  const view = (voice) => {
    const out = clone(voice)
    if (out.engineConfig) {
      const wd = String(out.engineConfig.weightsDir || '').trim()
      const globalWd = String(settingsRef()?.voxcpm?.weightsDir || '').trim()
      out.engineConfig.hasWeights = Boolean(
        (wd &&
          wd !== globalWd &&
          (isFile(join(wd, 'lora_weights.safetensors')) || isFile(join(wd, 'lora_config.json')))) ||
          isFile(join(out.path, 'engine', 'lora_weights.safetensors')),
      )
      out.engineConfig.hasScript = isFile(join(out.path, 'engine', 'speak.py'))
      out.engineConfig.hasRef = isFile(join(out.path, 'ref.wav'))
    }
    out.sessionCount = Array.isArray(out.trainConfig?.sessions) ? out.trainConfig.sessions.length : 0
    return out
  }

  const listView = () => list().map(view)

  return {
    root: savesDir,
    historyDir,
    settingDir,
    schema: SCHEMA,
    ensure: ensureLayout,
    list,
    listView,
    get,
    view,
    create,
    remove,
    migrate,
    setSetting,
    updateEmotion,
    updateEngine,
    updateTrain,
    syncTraining,
    pathsFor,
    copySessionMeta,
  }
}
