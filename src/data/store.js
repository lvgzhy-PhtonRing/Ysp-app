// 全局状态管理：承接应用主数据、导入导出、localStorage 持久化

import { reactive } from 'vue'

import { SLOT_KEYS, slotValue, normalizeRev, computeSlotPlan, buildMerged, revOf, hasUsableSlotValue, mergeSnapshots } from './cloudSlotPlan'

import { evictOldestAdoptBefore } from './adoptLog'
import { createDefaultOwnerRegistry, migratePayload } from './migrations'
import { normalizeTaxpayerProfiles, upsertTaxpayerProfile } from './taxpayerProfiles'
import { addCarArchiveToBackup } from './carHistoryArchive'
import { getUnconfirmedSalesTotal } from '../modules/sales/saleAccounting'

import {
  downloadJsonBackup,
  isBackupDue,
} from '../services/dataProtection'

const APP_VERSION = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0'
const CLOUD_SYNC_DEBOUNCE_MS = 800
const MAX_UNDO_STEPS = 20
const HISTORY_META_EXPIRE_MS = 3000
export const CLOUD_AUTO_SYNC_INTERVAL = 30000 // 30秒自动检测
var DELETE_MERGE_WINDOW_MS = 500
var DELETE_LOG_TYPES = { inventory_delete: true, purchase_delete: true }
var ALIGN_LOG_TYPES = { 'cloud_sync': true }
var _sessionStartAt = Date.now() // 会话开始时间，用于检测应用关闭再打开

// === 新增：云同步配置默认值 ===
const DEFAULT_CLOUD_SETTINGS = {
  supabaseUrl: '',
  supabaseAnonKey: '',
  stateId: 'main',
  enabled: false,
  publicRead: false,
}

const DEFAULT_CLOUD_SESSION = {
  accessToken: '',
  refreshToken: '',
  expiresAt: 0,
  tokenType: 'bearer',
  user: { id: '', email: '' },
}

const DEFAULT_CLOUD_STATUS = {
  syncing: false,
  connected: false,
  lastSyncAt: '',
  lastSyncError: '',
  lastCloudLoadAt: '',
  lastCloudLoadError: '',
  lastAutoSyncAt: 0, // 上一次自动同步时间戳
  cloudRev: {}, // 同步基线槽位版本：{ slot: number }，随 cloudStatus 持久化
}

// === 新增：启动时的云端数据比对阈值（毫秒）===
// 如果本地数据比云端新，则上传本地；云端新则比较内容后决定
const CLOUD_SYNC_COMPARE_THRESHOLD_MS = 30000 // 与 CLOUD_AUTO_SYNC_INTERVAL 对齐：刚同步过（30s 内）则不重复启动比对

// 操作日志：字段名→中文映射（编辑日志内联摘要用）
export const FIELD_LABEL_MAP = {
  name: '名称', brand: '品牌', cost: '成本', category: '大类', batch: '批次',
  amount: '金额', type: '类型', date: '日期', account: '账户', note: '备注',
  isDefect: '品相', isLongTerm: '长线',
  marketPrices: '市场价格',
  price: '售价', express: '运费', feeRate: '费率', deduction: '扣减',
  shop: '销售渠道',
  totalRMB: '总RMB', paymentBatch: '支付批次', paymentAccount: '支付账户',
  exchangeRate: '汇率', originalPrice: '日元原价', domesticShipping: '国内运费',
  transferCoefficient: '包装系数',
  item: '项目', counterparty: '对方',
  debt: '总负债', wechat: '微信余额', publicExp: '公摊支出',
  unconfirmed: '未确认款', fund: '备用金',
  website: '网站', discount: '折扣', fee: '手续费',
  transferBatch: '转运批次', inStockDate: '入库日期',
  // 云同步冲突差异用（与编辑日志共用同一映射）
  status: '状态', qty: '数量', sid: '编号',
  saleDetails: '销售信息', purchaseDetails: '采购信息',
  company: '转运公司', isRepaid: '已还款', repaid: '已还款',
}

// 状态值→中文映射（用于冲突差异展示）
const STATUS_VALUE_MAP = {
  // 商品状态
  inventory: '库存', purchase: '采购中', sold: '已出售', unlisted: '已下架',
  // 转运状态
  pending: '待转运', completed: '已转运',
  // 收支类型
  expense: '支出', income: '收入',
  // 借贷类型
  borrow: '借入', lend: '借出',
  // 贷款状态
  active: '未还清', repaid: '已还清',
}

// 值→人类可读文本映射
export function formatValueForDisplay(field, value) {
  if (value === null || value === undefined || value === '') return '无'
  // 状态字段映射
  if (field === 'status' || field === 'type') {
    return STATUS_VALUE_MAP[value] || value
  }
  // 数字格式
  if (typeof value === 'number') return Number(value).toFixed(0)
  // 布尔值
  if (typeof value === 'boolean') return value ? '是' : '否'
  // 字符串截断
  return String(value).slice(0, 20)
}

function fmtBrief(v) {
  if (v === null || v === undefined || v === '') return '-'
  if (typeof v === 'number') return '¥' + Number(v).toFixed(0)
  if (typeof v === 'boolean') return v ? '是' : '否'
  if (Array.isArray(v)) return v.length > 0 ? v.slice(0, 3).map(fmtBrief).join(',') + (v.length > 3 ? '...' : '') : '空'
  if (typeof v === 'object') {
    const keys = Object.keys(v)
    if (keys.length === 0) return '{}'
    return '{' + keys.slice(0, 3).join(',') + (keys.length > 3 ? '...' : '') + '}'
  }
  return String(v).slice(0, 20)
}

/**
 * 将 changes 对象转为可读摘要字符串
 * @param {object} changes — { fieldName: { before, after } }
 * @returns {string} 如 "名称, 成本:¥80→¥87"
 */
export function formatChangesSummary(changes) {
  if (!changes || typeof changes !== 'object') return ''
  var entries = Object.entries(changes)
  if (entries.length === 0) return ''
  var parts = entries.map(function (entry) {
    var key = entry[0]
    var val = entry[1]
    var label = FIELD_LABEL_MAP[key.split('.').pop()] || key.split('.').pop()
    if (val && typeof val === 'object' && 'changed' in val) {
      return label + '已变更'
    }
    if (val && typeof val === 'object' && 'before' in val && 'after' in val) {
      return label + ':' + fmtBrief(val.before) + '→' + fmtBrief(val.after)
    }
    return label
  })
  return parts.join(', ')
}

const DEFAULT_CALC = {
  debt: 0,
  wechat: 0,
  publicExp: 0,
  unconfirmed: 0,
  fund: 0,
  forwarderBalance: 0,
  watchBalance: 0,
}

const DEFAULT_RUSHCAR = {
  entries: [],
  forwarderInfos: [],
  mattelSiteInfos: [],
  paymentCards: [],
}

export function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function replaceArray(target, source) {
  target.splice(0, target.length, ...(Array.isArray(source) ? clone(source) : []))
}

function replaceObject(target, source) {
  Object.keys(target).forEach((key) => delete target[key])
  Object.assign(target, clone(source || {}))
}

function normalizeRushCarData(input = {}) {
  const data = input && typeof input === 'object' ? input : {}
  return {
    entries: Array.isArray(data.entries) ? clone(data.entries) : [],
    forwarderInfos: Array.isArray(data.forwarderInfos) ? clone(data.forwarderInfos) : [],
    mattelSiteInfos: Array.isArray(data.mattelSiteInfos) ? clone(data.mattelSiteInfos) : [],
    paymentCards: Array.isArray(data.paymentCards) ? clone(data.paymentCards) : [],
  }
}

// 批次名历史更名映射（键为旧名小写 → 新名）：加载时规范化，避免同一物理批次按新旧两个名字分裂
const BATCH_NAME_RENAMES = {
  苏州gtshow: '2026苏州',
}

function normalizeItemBatches(items = []) {
  if (!Array.isArray(items)) return []
  return items.map((item) => {
    const raw = item && typeof item.batch === 'string' ? item.batch.trim() : ''
    const next = raw ? BATCH_NAME_RENAMES[raw.toLowerCase()] : undefined
    return next ? { ...item, batch: next } : item
  })
}

export const state = reactive({
  // 字段名与持久化 JSON（localStorage / 云端 payload）对应映射后的 store 结构保持一致
  items: [],
  ownerRegistry: {},
  taxpayerProfiles: [],
  currentOwner: 'papa',
  calc: { ...DEFAULT_CALC },
  financeRecords: [],
  loanRecords: [],
  transfers: [],
  rushcar: clone(DEFAULT_RUSHCAR),
  version: APP_VERSION,
  cloudSettings: {
    ...DEFAULT_CLOUD_SETTINGS,
  },
  cloudSession: {
    ...DEFAULT_CLOUD_SESSION,
    user: {
      ...DEFAULT_CLOUD_SESSION.user,
    },
  },
  cloudStatus: {
    ...DEFAULT_CLOUD_STATUS,
  },
  undoStack: [],
  redoStack: [],
  operationLogs: [],
  autoBackup: {
    lastDate: '', // 最近一次自动备份日期（YYYY-MM-DD），一日一次
    lastNotice: '', // 最近一次生成备份的日期，App.vue 据此显示手动下载提示
  },
  snapshots: [],
  // === 新增：云同步相关辅助状态 ===
  // lastLocalModifiedAt: 在 loadFromLocalStorage 中从持久化数据恢复
})

const UI_STORAGE_KEY = 'ysp_ui'
let cloudSyncHandler = null
let cloudConflictHandler = null
let cloudSyncTimer = null
let suppressCloudSync = false
let suppressHistory = false
let lastPersistedData = null
let lastPersistedSerialized = ''
let lastPersistedCompareSerialized = ''
let hasPersistedSnapshot = false
let pendingHistoryMeta = null
let currentPayloadRev = {} // payload._rev 的本地真源（模块态，非响应式）
let lastPersistedSlot = {} // { slot: 上次持久化的槽位序列化串 }（脏检测基线）
// 本地数据最后修改时间（ISO 字符串），用于启动时与云端 updated_at 比较
let localLastModifiedAt = ''
let _cloudUnhealthyWarned = false
// syncing 重入锁开始时间：若锁持有时长超过阈值，视为请求挂起，强制释放避免同步永久瘫痪
const SYNC_LOCK_TIMEOUT_MS = 120000
let _syncingStartedAt = 0
let writePermissionChecker = null

export function registerWritePermissionChecker(checker) {
  writePermissionChecker = typeof checker === 'function' ? checker : null
}

function mayWrite() {
  return !writePermissionChecker || writePermissionChecker()
}

export function isCloudSyncUnhealthy() {
  const s = state.cloudSettings
  return Boolean(s.enabled && s.supabaseUrl && s.supabaseAnonKey) && !state.cloudStatus.connected
}

export function needsAutoSyncOnStart() {
  // 如果从未成功同步过云端，或者上次自动检测距今超过阈值，则返回 true
  const now = Date.now()
  const lastSync = state.cloudStatus.lastAutoSyncAt || 0
  return now - lastSync > CLOUD_SYNC_COMPARE_THRESHOLD_MS
}

export function resetCloudUnhealthyWarning() {
  _cloudUnhealthyWarned = false
}

function trimString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeCloudSettings(settings = {}) {
  const stateId = trimString(settings.stateId) || 'main'
  return {
    supabaseUrl: trimString(settings.supabaseUrl).replace(/\/+$/, ''),
    supabaseAnonKey: trimString(settings.supabaseAnonKey),
    stateId,
    enabled: Boolean(settings.enabled),
    publicRead: stateId !== 'main' && settings.publicRead !== false,
  }
}

function normalizeCloudSession(session = {}) {
  return {
    accessToken: trimString(session.accessToken),
    refreshToken: trimString(session.refreshToken),
    expiresAt: Number(session.expiresAt || 0) || 0,
    tokenType: trimString(session.tokenType) || 'bearer',
    user: {
      id: trimString(session.user?.id),
      email: trimString(session.user?.email),
    },
  }
}

function setCloudStatusPatch(patch = {}) {
  if (patch.syncing === true) _syncingStartedAt = Date.now()
  if (patch.syncing === false) _syncingStartedAt = 0
  Object.assign(state.cloudStatus, patch)
}

function clearCloudSyncTimer() {
  if (!cloudSyncTimer) return
  clearTimeout(cloudSyncTimer)
  cloudSyncTimer = null
}

// 移除元数据与自动生成快照，用于判断本地数据是否有真实业务变化。
// 快照可能在页面启动时自动补齐，不能因此把“本地数据修改时间”刷新为当前时间。
function stripMeta(data) {
  if (!data || typeof data !== 'object') return data
  const copy = { ...data }
  delete copy.updatedAt
  delete copy._rev
  delete copy.version
  delete copy.snapshots
  return copy
}

function setPersistedSnapshot(data) {
  const safeData = data && typeof data === 'object' ? clone(data) : exportData()
  lastPersistedData = safeData
  lastPersistedSerialized = JSON.stringify(safeData)
  lastPersistedCompareSerialized = JSON.stringify(stripMeta(safeData))
  lastPersistedSlot = {}
  for (const slot of SLOT_KEYS) {
    lastPersistedSlot[slot] = stableSerialize(slotValue(safeData, slot))
  }
  hasPersistedSnapshot = true
}

function clearPendingHistoryMeta() {
  pendingHistoryMeta = null
}

function trimHistoryStacks() {
  if (state.undoStack.length > MAX_UNDO_STEPS) {
    state.undoStack.splice(0, state.undoStack.length - MAX_UNDO_STEPS)
  }
  if (state.redoStack.length > MAX_UNDO_STEPS) {
    state.redoStack.splice(0, state.redoStack.length - MAX_UNDO_STEPS)
  }
}

function pushHistoryEntry(before, after) {
  const entry = {
    id: Date.now() + Math.floor(Math.random() * 1000),
    time: new Date().toISOString(),
    type: 'data_change',
    message: '数据变更',
    before: clone(before),
    after: clone(after),
  }

  state.undoStack.push(entry)
  state.redoStack.splice(0, state.redoStack.length)
  trimHistoryStacks()

  pendingHistoryMeta = {
    id: entry.id,
    expireAt: Date.now() + HISTORY_META_EXPIRE_MS,
  }
}

function attachHistoryMetaFromOperationLog(type, message) {
  if (!pendingHistoryMeta?.id) return
  if (Date.now() > Number(pendingHistoryMeta.expireAt || 0)) {
    clearPendingHistoryMeta()
    return
  }

  const entry = state.undoStack.find((x) => x.id === pendingHistoryMeta.id)
  if (!entry) {
    clearPendingHistoryMeta()
    return
  }

  entry.type = type || entry.type
  entry.message = message || entry.message
  clearPendingHistoryMeta()
}

function hasCloudSyncConfig() {
  return Boolean(
    trimString(state.cloudSettings.supabaseUrl) &&
      trimString(state.cloudSettings.supabaseAnonKey) &&
      trimString(state.cloudSettings.stateId),
  )
}

// computeSlotPlan 的判定口径必须与 computeConflictDiff / isContentEqual 一致：
// 批次更名等派生规范化之后的内容才算"相同"。若直接比对原始 payload，云端遗留的
// 旧批次名（苏州GTSHOW）与本地已规范化的新名（2026苏州）会被判为内容不同，
// 于是既进不了 align、又因 rev 未越基线落入"保守 conflict"，弹窗里就会出现
// 一个"0 处差异"的幽灵冲突槽位。_rev 不参与规范化，需原样带回供 revOf 使用。
function canonicalForPlan(payload) {
  const src = payload && typeof payload === 'object' ? payload : {}
  return {
    ...normalizePayloadForCompare(src),
    _rev: src._rev && typeof src._rev === 'object' ? src._rev : {},
  }
}

function localSyncRace() {
  const error = new Error('同步期间本页数据发生变化，正在重新核对')
  error.code = 'LOCAL_CHANGED_DURING_SYNC'
  return error
}

async function performSyncDecision({ reason = 'auto', force = false, silent = false, pull = false, keepalive = false, retryCount = 0 } = {}) {
  if (!mayWrite()) return null
  if (suppressCloudSync) return null
  if (!state.cloudSettings.enabled && !force) return null
  if (!hasCloudSyncConfig()) return null
  if (typeof cloudSyncHandler !== 'function') return null
  if (state.cloudStatus.syncing) {
    // 重入锁：正常情况直接跳过。但若锁已持有超过阈值（请求疑似永久挂起），
    // 强制释放后继续，避免同步系统从此瘫痪（手动同步会因此假成功、云端永不更新）。
    if (_syncingStartedAt && Date.now() - _syncingStartedAt > SYNC_LOCK_TIMEOUT_MS) {
      setCloudStatusPatch({ syncing: false })
    } else {
      return null
    }
  }

  setCloudStatusPatch({ syncing: true, lastSyncError: '' })
  try {
    // 1. 只读预检
    const beforePrecheck = exportData()
    const cloudResult = await cloudSyncHandler(beforePrecheck, { reason: 'pre-check' })
    if (!mayWrite()) throw new Error('本页已失去编辑权，请重新加载后核对数据')
    if (!isContentEqual(beforePrecheck, exportData()) || !hasRevEqual(beforePrecheck, exportData())) throw localSyncRace()
    const cloudPayload = cloudResult?.payload
    const cloudUpdatedAt = cloudResult?.updatedAt || ''

    // 2. 云端无行 → 上传本地初始化（含 _rev 印章），并在上传后建立槽位基线
    if (!cloudPayload && !cloudResult?.row) {
      const initialPayload = exportData()
      const result = await cloudSyncHandler(initialPayload, { reason, expectedRevision: null })
      if (!mayWrite()) throw new Error('本页已失去编辑权，请重新加载后核对数据')
      if (!isContentEqual(initialPayload, exportData())) throw localSyncRace()
      for (const slot of SLOT_KEYS) {
        state.cloudStatus.cloudRev[slot] = revOf(initialPayload, slot)
      }
      setCloudStatusPatch({ syncing: false, connected: true, lastSyncAt: result?.updatedAt || new Date().toISOString(), lastSyncError: '' })
      saveUiStateToLocalStorage()
      addOperationLog('cloud_sync', force ? '手动同步：云端无数据，已上传本地完成初始化' : '首次启动：无云端数据，本地数据保持不变', { reason })
      return result
    }

    // 3. 云端载荷损坏（无 items）→ 视为无数据（沿用 B1 边界）
    const hasUsableCloudPayload = cloudPayload && typeof cloudPayload === 'object' && !Array.isArray(cloudPayload) && Array.isArray(cloudPayload.items)
    if (!hasUsableCloudPayload) {
      setCloudStatusPatch({ syncing: false, connected: true, lastSyncAt: new Date().toISOString(), lastSyncError: '', lastAutoSyncAt: Date.now() })
      saveUiStateToLocalStorage()
      addOperationLog('cloud_sync', '首次启动：无云端数据，本地数据保持不变', { reason })
      return { updatedAt: new Date().toISOString(), row: null }
    }

    const localPayload = exportData()
    const ensureLocalUnchanged = () => {
      if (!mayWrite()) throw new Error('本页已失去编辑权，请重新加载后核对数据')
      if (!isContentEqual(localPayload, exportData())) throw localSyncRace()
    }
    const plan = computeSlotPlan(
      canonicalForPlan(localPayload),
      canonicalForPlan(cloudPayload),
      state.cloudStatus.cloudRev,
      stableSerialize
    )

    const adoptSlots = SLOT_KEYS.filter((s) => plan[s] === 'adopt-cloud')
    const conflictSlots = SLOT_KEYS.filter((s) => plan[s] === 'conflict')
    const uploadSlots = SLOT_KEYS.filter((s) => plan[s] === 'upload')

    // 4. silent：存在 adopt/conflict → 整轮跳过（不静默覆盖，也不上传导致顺带覆盖）
    if (silent && (adoptSlots.length > 0 || conflictSlots.length > 0)) {
      setCloudStatusPatch({ syncing: false, connected: true, lastSyncAt: cloudUpdatedAt || new Date().toISOString(), lastAutoSyncAt: Date.now(), lastSyncError: '' })
      addOperationLog('cloud_sync', '后台同步：与云端存在分歧槽位，暂不动作，等待定期检测提示', { reason, adoptSlots, conflictSlots })
      return { updatedAt: getLocalModifiedAt(), row: cloudPayload }
    }

    // 5. 全对齐 → 仅对齐时间戳
    // 时间戳本就一致 = 真·空操作（无用户操作、数据无变化），不落日志，
    // 否则定期检测每轮都刷一条"内容一致"，且该日志又会反过来触发下一轮同步。
    const alreadyAligned = !cloudUpdatedAt || getLocalModifiedAt() === cloudUpdatedAt
    if (adoptSlots.length === 0 && conflictSlots.length === 0 && uploadSlots.length === 0) {
      const aligned = buildMerged(localPayload, cloudPayload, plan)
      const revChanged = !hasRevEqual(aligned, localPayload)
      if (revChanged) {
        const applied = await applyCloudPayload(aligned, { trackHistory: false, sourceUpdatedAt: cloudUpdatedAt })
        if (!applied) throw new Error('修订号对齐失败，请重新加载页面后核对数据')
      } else {
        setLocalModifiedAt(cloudUpdatedAt)
      }
      if (!alreadyAligned && !revChanged) {
        saveToLocalStorage({ bumpTimestamp: false })
        addOperationLog('cloud_sync', force ? '手动同步：云端与本地一致，已对齐时间戳' : '内容一致，已对齐时间戳', { localModifiedAt: getLocalModifiedAt(), cloudUpdatedAt })
      }
      for (const slot of SLOT_KEYS) state.cloudStatus.cloudRev[slot] = revOf(cloudPayload, slot)
      setCloudStatusPatch({ syncing: false, connected: true, lastSyncAt: cloudUpdatedAt || new Date().toISOString(), lastAutoSyncAt: Date.now(), lastSyncError: '' })
      saveUiStateToLocalStorage()
      return { updatedAt: cloudUpdatedAt, row: cloudPayload }
    }

    // 6. 需用户决策的槽位（adopt-cloud / conflict；pull 模式额外并入 upload 槽，默认偏云端）
    const decisionSlots = pull
      ? SLOT_KEYS.filter((s) => plan[s] === 'adopt-cloud' || plan[s] === 'conflict' || plan[s] === 'upload')
      : [...adoptSlots, ...conflictSlots]
    let decisions = {}
    let copies = []
    if (decisionSlots.length > 0) {
      if (typeof cloudConflictHandler === 'function') {
        const userChoice = await cloudConflictHandler('slot-conflict', {
          plan, localPayload, cloudPayload, cloudUpdatedAt, localModifiedAt: getLocalModifiedAt(), decisionSlots,
        })
        if (!userChoice) {
          // 用户取消：本地不动、不上传、不覆盖云端任何槽位（与 silent 同级，整轮跳过）
          setCloudStatusPatch({ syncing: false, connected: true, lastSyncAt: cloudUpdatedAt || new Date().toISOString(), lastAutoSyncAt: Date.now(), lastSyncError: '' })
          saveUiStateToLocalStorage()
          addOperationLog('cloud_sync', '用户取消同步，保持本地数据', { adoptSlots, conflictSlots, reason })
          return { updatedAt: getLocalModifiedAt(), row: cloudPayload }
        }
        decisions = userChoice.decisions || {}
        copies = Array.isArray(userChoice.copies) ? userChoice.copies : []
      } else {
        decisions = {}
      }
    }
    ensureLocalUnchanged()
    if (pull) {
      // 拉取默认偏云端：upload 槽未显式决策时采纳云端
      for (const s of uploadSlots) if (!(s in decisions)) decisions[s] = 'cloud'
    }

    // 7. I1 逐槽守卫：采纳云端内容前校验 cloud 槽位存在且类型正确，缺失/错型 → 该槽回退本地
    for (const slot of SLOT_KEYS) {
      const wantsCloud = decisions[slot] === 'cloud' || (plan[slot] === 'adopt-cloud' && decisions[slot] !== 'local')
      if (!wantsCloud) continue
      if (!hasUsableSlotValue(cloudPayload, slot)) {
        decisions[slot] = 'local'
        addOperationLog('cloud_sync', '云端槽位损坏/缺失，已回退本地', { slot })
      }
    }

    // 8. 在内存中合并；云端写入成功前不改本地，以便版本抢写失败后安全重算。
    const merged = buildMerged(localPayload, cloudPayload, plan, decisions)
    const adoptToLocal = adoptSlots.some((s) => decisions[s] !== 'local') || (pull && uploadSlots.some((s) => decisions[s] === 'cloud'))
    const conflictToCloud = conflictSlots.some((s) => decisions[s] === 'cloud')
    const decisionSlotsToAdopt = SLOT_KEYS.filter((slot) =>
      decisions[slot] === 'cloud' || (plan[slot] === 'adopt-cloud' && decisions[slot] !== 'local'))

    // 9. 需上传（有本地获胜槽位，或云端缺 _rev 需印章一次性自愈；pull 已采纳云端的槽不重复上传）
    // 只要 merged 与云端内容或版本不一致就必须上传：若只看 uploadSlots 与 rev 是否相等，
    // "rev 相同但内容不同"的 conflict 槽被判为本地获胜后永远不会落到云端，
    // 下一轮会以同样的冲突再次弹窗（用户反复选本地也不生效，死循环）。
    let result = null
    const localWinUploadSlots = pull ? uploadSlots.filter((s) => decisions[s] !== 'cloud') : uploadSlots
    const mustUpload = localWinUploadSlots.length > 0
      || !hasRevEqual(merged, cloudPayload)
      || !isContentEqual(merged, cloudPayload)
    const canApply = await applyCloudPayload(merged, { validateOnly: true })
    if (!canApply) {
      addOperationLog('cloud_sync', '云端载荷损坏/缺失，已拒绝应用，保留本地', { adoptSlots, conflictSlots, cloudUpdatedAt })
      setCloudStatusPatch({ syncing: false, connected: false, lastSyncError: '云端数据不完整，已拒绝应用' })
      saveUiStateToLocalStorage()
      return { updatedAt: getLocalModifiedAt(), row: cloudPayload }
    }
    if (mustUpload) {
      ensureLocalUnchanged()
      result = await cloudSyncHandler(merged, { reason: 'sync', keepalive, expectedRevision: cloudResult?.revision })
    } else if (decisionSlotsToAdopt.length > 0) {
      const fresh = await cloudSyncHandler(localPayload, { reason: 'pre-check' })
      if (fresh?.revision !== cloudResult?.revision) {
        const error = new Error('云端数据已被其他设备更新，正在重新核对')
        error.code = 'CLOUD_REVISION_CONFLICT'
        throw error
      }
    }
    ensureLocalUnchanged()
    const applied = await applyCloudPayload(merged, {
      trackHistory: force,
      sourceUpdatedAt: result?.updatedAt || cloudUpdatedAt,
      decisionSlots: decisionSlotsToAdopt,
    })
    if (!applied) throw new Error('云端已写入，但本地应用失败；请重新加载页面后核对数据')
    if (adoptToLocal || conflictToCloud) setCloudLoadSuccess?.(cloudUpdatedAt)

    // 10. 更新基线 & 状态
    for (const slot of SLOT_KEYS) {
      state.cloudStatus.cloudRev[slot] = revOf(merged, slot)
    }
    setCloudStatusPatch({ syncing: false, connected: true, lastSyncAt: result?.updatedAt || cloudUpdatedAt || new Date().toISOString(), lastAutoSyncAt: Date.now(), lastSyncError: '' })
    saveUiStateToLocalStorage()
    addOperationLog('cloud_sync', '同步完成', { reason, adoptSlots, conflictSlots, uploadSlots, copies })
    return { updatedAt: result?.updatedAt || cloudUpdatedAt, row: cloudPayload }
  } catch (err) {
    if (err?.code === 'CLOUD_REVISION_CONFLICT' || err?.code === 'LOCAL_CHANGED_DURING_SYNC') {
      setCloudStatusPatch({ syncing: false, connected: true, lastSyncError: '' })
      if (retryCount < 2) {
        addOperationLog('cloud_sync', '云端在写入前被其他设备更新，已重新核对', { reason, retryCount })
        return performSyncDecision({ reason, force, silent, pull, keepalive, retryCount: retryCount + 1 })
      }
      err = new Error('云端持续被其他设备修改，本地数据已保留，请稍后重新同步')
    }
    setCloudStatusPatch({ syncing: false, connected: false, lastSyncError: err?.message || '云端同步失败' })
    saveUiStateToLocalStorage()
    throw err
  }
}

function hasRevEqual(a, b) {
  // 缺失 _rev（云端旧数据）按 null 处理：与显式 `{}` 不相等，触发一次印章上传自愈
  return stableSerialize(a?._rev ?? null) === stableSerialize(b?._rev ?? null)
}

function scheduleCloudSync() {
  if (!mayWrite()) return
  if (suppressCloudSync) return
  if (!state.cloudSettings.enabled) return
  if (!hasCloudSyncConfig()) return
  if (typeof cloudSyncHandler !== 'function') return

  clearCloudSyncTimer()
  cloudSyncTimer = setTimeout(() => {
    performSyncDecision({ reason: 'debounced', silent: true }).catch(() => {
      // ignore
    })
  }, CLOUD_SYNC_DEBOUNCE_MS)
}

export function loadData(jsonObject = {}) {
  const data = migratePayload(jsonObject)

  replaceArray(state.items, normalizeItemBatches(data.items))
  replaceObject(state.ownerRegistry, data.ownerRegistry)
  replaceArray(state.taxpayerProfiles, normalizeTaxpayerProfiles(data.taxpayerProfiles))
  // calc 字段：优先使用 JSON 中已存在值，仅在缺失时使用默认值
  const incomingCalc = data.calc && typeof data.calc === 'object' ? data.calc : {}
  const nextCalc = {
    debt:
      Object.prototype.hasOwnProperty.call(incomingCalc, 'debt')
        ? incomingCalc.debt
        : DEFAULT_CALC.debt,
    wechat:
      Object.prototype.hasOwnProperty.call(incomingCalc, 'wechat')
        ? incomingCalc.wechat
        : DEFAULT_CALC.wechat,
    publicExp:
      Object.prototype.hasOwnProperty.call(incomingCalc, 'publicExp')
        ? incomingCalc.publicExp
        : DEFAULT_CALC.publicExp,
    unconfirmed:
      Object.prototype.hasOwnProperty.call(incomingCalc, 'unconfirmed')
        ? incomingCalc.unconfirmed
        : DEFAULT_CALC.unconfirmed,
    fund:
      Object.prototype.hasOwnProperty.call(incomingCalc, 'fund')
        ? incomingCalc.fund
        : DEFAULT_CALC.fund,
    forwarderBalance:
      Object.prototype.hasOwnProperty.call(incomingCalc, 'forwarderBalance')
        ? incomingCalc.forwarderBalance
        : DEFAULT_CALC.forwarderBalance,
    watchBalance:
      Object.prototype.hasOwnProperty.call(incomingCalc, 'watchBalance')
        ? incomingCalc.watchBalance
        : DEFAULT_CALC.watchBalance,
  }
  replaceObject(state.calc, nextCalc)

  replaceArray(state.financeRecords, data.finance?.records)
  replaceArray(state.loanRecords, data.finance?.loans)

  replaceArray(state.transfers, data.transfers)

  replaceObject(state.rushcar, normalizeRushCarData(data.rushcar))

  // 侧边栏版本固定显示程序版本，不受导入 JSON 中 version 字段影响
  state.version = APP_VERSION

  // 恢复快照：snapshots 是单调历史记录，与现有记录按 date 合并（只增不减，不整份替换）
  state.snapshots = mergeSnapshots(state.snapshots, data.snapshots)

  // 恢复本地最后修改时间
  if (typeof data.updatedAt === 'string') {
    localLastModifiedAt = data.updatedAt
  }

  currentPayloadRev = normalizeRev(data._rev)
}

export function exportData() {
  return {
    items: clone(state.items),
    ownerRegistry: clone(state.ownerRegistry),
    taxpayerProfiles: clone(state.taxpayerProfiles),
    calc: clone(state.calc),
    finance: {
      records: clone(state.financeRecords),
      loans: clone(state.loanRecords),
    },
    transfers: clone(state.transfers),
    rushcar: normalizeRushCarData(state.rushcar),
    version: state.version,
    snapshots: state.snapshots ? clone(state.snapshots) : [],
    updatedAt: localLastModifiedAt,
    _rev: clone(currentPayloadRev),
  }
}

export function validateMainBackup(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      !Array.isArray(payload.items) ||
      payload.items.some((item) => !item || typeof item !== 'object' || Array.isArray(item) ||
        !(Number.isFinite(item.id) || (typeof item.id === 'string' && item.id.trim())))) {
    throw new Error('备份缺少有效的商品列表，请选择 PhotonRing 主账本备份')
  }
  const ids = new Set()
  for (const item of payload.items) {
    const id = String(item.id).trim()
    if (ids.has(id)) throw new Error(`备份含重复商品内部 ID（${id}），请修正备份后重试`)
    ids.add(id)
  }
  const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  const isRecordList = value => Array.isArray(value) && value.every(isObject)
  if (!isObject(payload.finance)) throw new Error('备份缺少有效的财务数据')
  if (!isRecordList(payload.finance.records)) throw new Error('备份缺少有效的公共收支列表')
  if (!isRecordList(payload.finance.loans)) throw new Error('备份缺少有效的借贷列表')
  if (!isObject(payload.calc)) throw new Error('备份缺少有效的支付宝计算器数据')
  if (!isRecordList(payload.transfers)) throw new Error('备份缺少有效的转运列表')
  if (!isObject(payload.rushcar) || Object.keys(DEFAULT_RUSHCAR).some(key => !Array.isArray(payload.rushcar[key]))) {
    throw new Error('备份缺少有效的美淘记录')
  }
  const [major, minor, patch] = String(payload.version || '').split('.').map(Number)
  if ((major >= 5 || Object.hasOwn(payload, 'ownerRegistry')) &&
      (!isObject(payload.ownerRegistry?.papa) || !isObject(payload.ownerRegistry?.payton))) {
    throw new Error('备份缺少有效的 Owner 资金数据')
  }
  if ((major > 5 || (major === 5 && (minor > 0 || patch >= 13)) || Object.hasOwn(payload, 'taxpayerProfiles')) &&
      !isRecordList(payload.taxpayerProfiles)) {
    throw new Error('备份缺少有效的纳税主体列表')
  }
  if (Object.hasOwn(payload, 'operationLogs') &&
      (!isRecordList(payload.operationLogs) ||
        payload.operationLogs.some(log => log.id == null || typeof log.type !== 'string' ||
          typeof log.message !== 'string' || !Number.isFinite(Date.parse(log.time))))) {
    throw new Error('备份中的操作日志格式无效')
  }
  return payload
}

export function importMainBackup(payload) {
  validateMainBackup(payload)
  if (!mayWrite()) return false
  const before = exportData()
  const beforeSlotBaseline = { ...lastPersistedSlot }
  const backupLogs = payload.operationLogs?.slice(0, MAX_OPERATION_LOGS).map(log => ({ ...log, fromBackup: true }))
  try {
    loadData(payload)
    if (saveToLocalStorage({ requirePersistence: true, backupLogs })) return true
  } catch (error) {
    restoreBeforeImport()
    throw error
  }
  restoreBeforeImport()
  return false

  function restoreBeforeImport() {
    loadData(before)
    state.snapshots = before.snapshots
    lastPersistedSlot = beforeSlotBaseline
  }
}

export function saveTaxpayerProfile(name, taxId) {
  if (!mayWrite()) return { saved: false, conflict: null }
  const result = upsertTaxpayerProfile(state.taxpayerProfiles, name, taxId)
  if (result.conflict) return { saved: false, conflict: result.conflict }
  if (stableSerialize(result.profiles) !== stableSerialize(state.taxpayerProfiles)) {
    replaceArray(state.taxpayerProfiles, result.profiles)
    saveToLocalStorage()
  }
  return { saved: true, conflict: null }
}

function todayDateStr() {
  const d = new Date()
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/**
 * 记录当日快照（每天最多一次），记录 8 个关键指标用于历史回溯。
 * 快照存储在 state.snapshots 中，随 exportData 持久化到 localStorage 和云同步。
 */
function takeDailySnapshot() {
  const today = todayDateStr()
  const papaItems = state.items.filter((item) => !item?.owner || item.owner === 'papa')
  const paytonItems = state.items.filter((item) => item?.owner === 'payton')
  const papaLoans = state.loanRecords.filter((loan) => !loan?.owner || loan.owner === 'papa')
  const loanBalance = papaLoans.reduce((s, l) => {
    if (l?.isRepaid || l?.repaid) return s
    return s + (l?.type === 'borrow' ? Number(l.amount || 0) : -Number(l.amount || 0))
  }, 0)

  // 公共支出净额：支出 - 收入（与首页/财务页「公共支出」口径一致）
  const papaRecords = state.financeRecords.filter((record) => !record?.owner || record.owner === 'papa')
  const financeExpense = papaRecords
    .filter(r => r?.type === 'expense')
    .reduce((s, r) => s + Number(r?.amount || 0), 0)
  const financeIncome = papaRecords
    .filter(r => r?.type === 'income')
    .reduce((s, r) => s + Number(r?.amount || 0), 0)
  const publicExpense = financeExpense - financeIncome

  const soldItems = papaItems.filter(i => i?.status === 'sold')
  const inventoryItems = papaItems.filter(i => i?.status === 'inventory')
  const purchaseItems = papaItems.filter(i => i?.status === 'purchase')
  const paytonLoans = state.ownerRegistry.payton?.loans || []
  const loanRemaining = paytonLoans.reduce((sum, loan) => sum + (loan?.status === 'active' ? Number(loan.remaining || 0) : 0), 0)
  const carItems = paytonItems.filter((item) => item?.status === 'inventory')
  const carValue = carItems.reduce((sum, item) => sum + Number(item?.cost || 0), 0)
  const unconfirmedTotal = getUnconfirmedSalesTotal(state.items)
  const paytonFund = Number(state.ownerRegistry.payton?.pocketBalance || 0) + Number(state.ownerRegistry.payton?.investBalance || 0) - loanRemaining

  const snapshot = {
    date: today,
    createdAt: new Date().toISOString(),
    calc: { ...state.calc, unconfirmed: unconfirmedTotal },
    finance: { loanBalance, publicExpense },
    profit: {
      // 净实盈利润：已售利润 - 公共支出净额
      totalActualProfit: soldItems.reduce((s, i) => s + Number(i?.saleDetails?.profit || 0), 0) - publicExpense,
    },
    inventory: {
      value: inventoryItems.reduce((s, i) => s + Number(i?.cost || 0), 0),
      count: inventoryItems.length,
    },
    purchase: {
      totalCost: purchaseItems.reduce((s, i) => s + Number(i?.cost || 0), 0),
      count: purchaseItems.length,
    },
    payton: {
      carValue,
      carCount: carItems.length,
      pocketBalance: Number(state.ownerRegistry.payton?.pocketBalance || 0),
      investBalance: Number(state.ownerRegistry.payton?.investBalance || 0),
      loanRemaining,
      fund: paytonFund,
      soldProfit: paytonItems.filter((item) => item?.status === 'sold').reduce((sum, item) => sum + Number(item?.saleDetails?.profit || 0), 0),
    },
    merged: {
      inventoryValue: inventoryItems.reduce((sum, item) => sum + Number(item?.cost || 0), 0),
      carValue,
      alipayBalance: Number(state.calc.debt || 0) + loanBalance + soldItems.reduce((sum, item) => sum + Number(item?.saleDetails?.profit || 0), 0) - publicExpense - inventoryItems.reduce((sum, item) => sum + Number(item?.cost || 0), 0) - unconfirmedTotal + paytonFund - purchaseItems.reduce((sum, item) => sum + Number(item?.cost || 0), 0),
    },
  }

  const todayIndex = state.snapshots.findIndex((entry) => entry?.date === today)
  if (todayIndex >= 0) {
    const existing = state.snapshots[todayIndex]
    const previous = { ...existing }; delete previous.createdAt
    const next = { ...snapshot }; delete next.createdAt
    if (stableSerialize(previous) !== stableSerialize(next)) {
      snapshot.createdAt = existing.createdAt || snapshot.createdAt
      state.snapshots.splice(todayIndex, 1, snapshot)
    }
  } else state.snapshots.push(snapshot)

  const reconcile = state.ownerRegistry.payton?.snapshotReconcile
  if (reconcile?.date && reconcile.pendingSaleSid && paytonItems.some((item) => item.sid === reconcile.pendingSaleSid && item.status === 'sold')) {
    const target = state.snapshots.find((entry) => entry?.date === reconcile.date)
    if (target) {
      target.payton = clone(snapshot.payton)
      target.merged = clone(snapshot.merged)
      state.ownerRegistry.payton.snapshotReconcile = null
    }
  }
}

/**
 * 每日自动备份：今日首次保存时下载一份完整数据（含操作日志）到 Downloads。
 * 仅在页面可见时触发（后台静默兜底上传不触发，避免被浏览器拦截）。
 * 自动下载可能被浏览器静默拦截，lastNotice 记录本次生成，供界面显示手动下载入口兜底。
 */
function maybeAutoBackup() {
  if (typeof document === 'undefined') return
  if (document.visibilityState && document.visibilityState !== 'visible') return
  const today = todayDateStr()
  if (!isBackupDue(today, state.autoBackup.lastDate)) return

  const payload = { ...exportData(), operationLogs: [...state.operationLogs] }
  downloadJsonBackup(addCarArchiveToBackup(payload), `PhotonRing数据_${today}.json`)

  state.autoBackup.lastDate = today
  state.autoBackup.lastNotice = today
  saveUiStateToLocalStorage()
  addOperationLog('app_auto_backup', `已生成每日备份 PhotonRing数据_${today}.json`, { date: today })
}

// === localStorage 配额保护 ===
// 配额是整个 origin 共享的，写满之后 setItem 会抛 QuotaExceededError。
// ysp_data（主数据）和 ysp_ui（含 500 条操作日志）必须能落盘，否则用户操作
// 会因未捕获异常中断、内存里的改动在下次刷新时丢失。策略：先写，失败再腾空间，
// 腾完重试——优先牺牲采纳前快照（体积最大的冗余来源），最后砍 ysp_ui 那份重复日志。
const UI_LOGS_TRIM_KEEP = 100
const MAX_OPERATION_LOGS = 500
const MAX_EVICT_ATTEMPTS = 64

function setItemQuiet(key, value) {
  try {
    localStorage.setItem(key, value)
    return true
  } catch (_) {
    return false
  }
}

function buildUiPayload(maxLogs = state.operationLogs.length) {
  return {
    cloudSettings: { ...state.cloudSettings },
    cloudSession: {
      ...state.cloudSession,
      user: { ...state.cloudSession.user },
    },
    cloudStatus: { ...state.cloudStatus },
    operationLogs: [...state.operationLogs].slice(0, maxLogs),
    autoBackup: { ...state.autoBackup },
    currentOwner: state.currentOwner,
  }
}

function persistImportedData(serialized, backupLogs) {
  if (!backupLogs) return setItemQuiet('ysp_data', serialized)

  // 先核对历史日志能落盘。主账本写入失败时恢复原来的界面存储。
  const oldUi = localStorage.getItem(UI_STORAGE_KEY)
  if (!setItemQuiet(UI_STORAGE_KEY, JSON.stringify({ ...buildUiPayload(), operationLogs: backupLogs }))) {
    throw new Error('空间不足，无法恢复备份中的操作日志，当前账本已保留')
  }
  if (!setItemQuiet('ysp_data', serialized)) {
    if (oldUi === null) localStorage.removeItem(UI_STORAGE_KEY)
    else localStorage.setItem(UI_STORAGE_KEY, oldUi)
    return false
  }
  replaceArray(state.operationLogs, backupLogs)
  return true
}

function persistData(serialized) {
  if (setItemQuiet('ysp_data', serialized)) return true

  let evicted = true
  for (let i = 0; i < MAX_EVICT_ATTEMPTS && evicted; i++) {
    if (setItemQuiet('ysp_data', serialized)) return true
    evicted = evictOldestAdoptBefore()
  }

  if (!setItemQuiet('ysp_data', serialized)) {
    setItemQuiet(UI_STORAGE_KEY, JSON.stringify(buildUiPayload(UI_LOGS_TRIM_KEEP)))
  }
  if (setItemQuiet('ysp_data', serialized)) return true

  console.error('[store] localStorage 配额已满，主数据未能落盘；内存数据保留，下次保存会重试', serialized.length)
  return false
}

export function saveToLocalStorage(options = {}) {
  if (!mayWrite()) return false
  const bumpTimestamp = options.bumpTimestamp !== false
  takeDailySnapshot()
  let currentData = exportData()
  const compareSerialized = JSON.stringify(stripMeta(currentData))
  const hasDataChange = hasPersistedSnapshot && compareSerialized !== lastPersistedCompareSerialized

  if (bumpTimestamp && hasDataChange) {
    bumpSlotRevs(currentData)
    localLastModifiedAt = new Date().toISOString()
    currentData = exportData()
  } else if (hasDataChange) {
    // 纯时间戳对齐/外部应用：不 bump rev，但刷新槽位基线防止脏误判
    refreshSlotBaseline(currentData)
  }
  const serialized = JSON.stringify(currentData)
  // 导入需先落盘，失败时由调用方恢复内存，避免生成撤销记录或同步未保存的数据。
  if (options.requirePersistence && !persistImportedData(serialized, options.backupLogs)) return false

  if (hasDataChange && !suppressHistory) {
    pushHistoryEntry(lastPersistedData, currentData)
  } else {
    clearPendingHistoryMeta()
  }

  const persisted = options.requirePersistence || persistData(serialized)
  if (persisted) {
    setPersistedSnapshot(currentData)
  }
  // 落盘失败时不更新基线：hasDataChange 保持 true，下一次保存会重试而不是静默丢弃
  // 仅在有真实内容变更时调度云同步；纯时间戳对齐/无变化时不再触发，避免同步死循环
  if (hasDataChange) scheduleCloudSync()
  try {
    maybeAutoBackup()
  } catch (error) {
    if (!options.requirePersistence) throw error
    console.warn('[store] 导入已保存，每日备份生成失败', error?.message)
  }
  return persisted
}

function bumpSlotRevs(currentData) {
  const next = { ...(currentPayloadRev || {}) }
  let touched = false
  for (const slot of SLOT_KEYS) {
    const ser = stableSerialize(slotValue(currentData, slot))
    if (ser !== lastPersistedSlot[slot]) {
      next[slot] = { rev: (Number(next[slot]?.rev) || 0) + 1, at: new Date().toISOString() }
      lastPersistedSlot[slot] = ser
      touched = true
    }
  }
  if (touched) currentPayloadRev = next
}

function refreshSlotBaseline(currentData) {
  for (const slot of SLOT_KEYS) {
    lastPersistedSlot[slot] = stableSerialize(slotValue(currentData, slot))
  }
}

/** 读取本地数据最后修改时间（ISO 字符串，可能为空） */
export function getLocalModifiedAt() {
  return localLastModifiedAt
}

/** 显式设置本地数据最后修改时间（如云端拉取后对齐为云端时间） */
export function setLocalModifiedAt(t) {
  localLastModifiedAt = typeof t === 'string' ? t : ''
}

/**
 * 规范序列化：递归按键名排序，用于内容比对。
 * 规避 Supabase jsonb 重排对象键序导致的字符串比对不一致。
 * 输入为 JSON 安全值（经 clone/JSON 传输）；对 undefined 返回 'null' 兜底。
 */
export function stableSerialize(value) {
  if (value === undefined) return 'null'
  if (value === null) return 'null'
  if (Array.isArray(value)) {
    return '[' + value.map((item) => stableSerialize(item)).join(',') + ']'
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort()
    return '{' + keys.map((key) => JSON.stringify(key) + ':' + stableSerialize(value[key])).join(',') + '}'
  }
  return JSON.stringify(value)
}

/**
 * 产出「仅用户数据」的规范形态，供内容比对与冲突差异共用。
 * 有意排除 version / snapshots / updatedAt：快照与版本号为自动派生数据，不应触发冲突。
 */
function normalizePayloadForCompare(data) {
  const src = migratePayload(data)
  return {
    items: Array.isArray(src.items) ? normalizeItemBatches(src.items) : [],
    calc: { ...DEFAULT_CALC, ...(src.calc && typeof src.calc === 'object' && !Array.isArray(src.calc) ? src.calc : {}) },
    finance: {
      records: Array.isArray(src.finance?.records) ? src.finance.records : [],
      loans: Array.isArray(src.finance?.loans) ? src.finance.loans : [],
    },
    transfers: Array.isArray(src.transfers) ? src.transfers : [],
    rushcar: normalizeRushCarData(src.rushcar),
    ownerRegistry: src.ownerRegistry && typeof src.ownerRegistry === 'object' ? src.ownerRegistry : {},
    taxpayerProfiles: normalizeTaxpayerProfiles(src.taxpayerProfiles),
  }
}

/** 仅比对用户数据内容（忽略时间戳/快照/版本），true 表示两边内容一致 */
export function isContentEqual(a, b) {
  return stableSerialize(normalizePayloadForCompare(a)) === stableSerialize(normalizePayloadForCompare(b))
}

/**
 * 计算本地与云端 payload 的条目级差异。
 * @returns {{ entries: Array, total: number }}
 *  entries 元素形如 { key, collectionLabel, recordLabel, kind, summary }
 *  kind: 'modified'（两边不同，summary 为字段级摘要）| 'localOnly' | 'cloudOnly'
 */
const CONFLICT_MONEY_FIELDS = new Set([
  'cost', 'totalCost', 'price', 'profit', 'amount', 'debt', 'wechat', 'publicExp',
  'unconfirmed', 'fund', 'forwarderBalance', 'watchBalance', 'pocketBalance',
  'investBalance', 'remaining', 'monthlyAllowance', 'transferCost', 'preTransferCost',
  'totalRMB', 'transferRMB', 'express', 'deduction', 'fee',
])

const CONFLICT_FIELD_LABELS = {
  papa: 'Papa', payton: 'Payton',
  pocketBalance: '零钱余额', investBalance: '投资余额', remaining: '贷款剩余',
  forwarderBalance: '转运公司余额', watchBalance: '皮蛋手表账户余额',
  monthlyAllowance: '每月零花钱', profit: '销售利润', owner: 'Owner',
  loans: '贷款', accountTransfers: '账户互转', timestamp: '记录时间',
  isConfirmed: '到账状态', entryDate: '入账日期', feeRate: '平台费率',
  transferStatus: '转运状态', transferCost: '转运费', preTransferCost: '转运前成本',
  websiteAccount: '网站账号', purchaseGroupId: '购买组编号', transferId: '转运编号',
  transferRMB: '转运金额', transferAccount: '转运账户', transferSelected: '转运选择',
  originalPrice: '原价（原币）', maxQty: '原可售数量', soldAt: '销售记录时间',
  beforeSaleState: '销售前状态', isLongTerm: '长线／自留标记',
  stock: '库存数量', isManual: '手动入库', inventoryDetails: '入库信息',
  itemIds: '商品记录编号', unlistDetails: '下架信息', reason: '原因',
  lineKey: '商品行编号', shipping: '运费', holder: '持卡人', lines: '商品明细',
  cardId: '支付卡编号', browser: '浏览器', vpnNode: 'VPN 节点', totalUSD: '总金额（美元）',
  username: '用户名', cardLabel: '支付卡名称', createdAt: '创建时间', updatedAt: '更新时间',
  recipient: '收件人', cardRemark: '支付卡备注', consumeUSD: '消费金额（美元）',
  networkEnv: '网络环境', refundTime: '退款时间', recipientId: '收件人编号',
  purchaseDate: '购买日期', refundStatus: '退款状态', shopQuickPay: 'Shop 快捷支付',
  chargeDiffUSD: '扣款差额（美元）', failureReason: '失败原因', purchaseDevice: '购买设备',
  purchaseStatus: '购买状态', sourceGroupKey: '来源购买组编号', virtualMachine: '虚拟机',
  actualChargeUSD: '实际扣款（美元）', forwarderAccount: '转运账号', forwarderCompany: '转运公司',
  sourceWebsiteRaw: '来源网站', accountSyncStatus: '账号同步状态', failureNotifiedAt: '失败通知时间',
  syncedWebsiteAccount: '已同步网站账号', saleDate: '销售日期', totalPrice: '总售价',
  totalProfit: '总利润', purchaseGroupIds: '购买组编号', loginUsername: '登录账号',
  passwordPrefix: '密码前缀', companyName: '公司名称', recipientName: '收件人姓名',
  domesticReceiver: '国内收件人', bank: '银行', label: '名称', remark: '备注',
  tailNo: '卡号尾号', cardType: '卡片类型', identifier: '标识', forwarderIds: '转运公司编号',
  mattelDisplayName: '美泰显示名称',
}

function formatConflictValue(field, value) {
  if (value === null || value === undefined || value === '') return '无'
  if (field === 'owner') return { papa: 'Papa', payton: 'Payton' }[value] || String(value)
  if (field === 'isConfirmed' && typeof value === 'boolean') return value ? '已确认' : '未确认'
  if (field === 'isDefect' && typeof value === 'boolean') return value ? '残次品' : '正常'
  if (field === 'transferSelected' && typeof value === 'boolean') return value ? '已选择' : '未选择'
  if (field === 'transferStatus') return { pending: '待转运', completed: '已转运' }[value] || String(value)
  if (field === 'purchaseStatus') return { success: '成功', failed: '失败' }[value] || String(value)
  if (field === 'accountSyncStatus') return { ok: '一致', mismatch: '不一致', ignored: '已忽略' }[value] || String(value)
  if (field === 'feeRate' && Number.isFinite(Number(value))) return `${Number((Number(value) * 100).toFixed(6))}%`
  if (['totalUSD', 'consumeUSD', 'actualChargeUSD', 'chargeDiffUSD'].includes(field) && Number.isFinite(Number(value))) return `$${Number(value).toFixed(2)}`
  if (field === 'soldAt' && Number.isFinite(Number(value)) && Number(value) > 0) return new Date(Number(value)).toLocaleString()
  if (CONFLICT_MONEY_FIELDS.has(field) && (typeof value === 'number' || (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())))) {
    const amount = Number(value)
    return `${amount < 0 ? '-' : ''}¥${Math.abs(amount).toFixed(2)}`
  }
  if (typeof value === 'number') {
    return String(value)
  }
  if (typeof value === 'boolean') return value ? '是' : '否'
  if (field === 'status' || field === 'type') return STATUS_VALUE_MAP[value] || String(value)
  return String(value)
}

function conflictFieldLabel(path, includePath = false) {
  const parts = path.split('.')
  if (parts[0] === 'marketPrices' && parts.at(-1) === 'price') {
    return Number(parts[1]) > 0 ? `市场价格（历史第 ${Number(parts[1]) + 1} 条）` : '市场价格'
  }
  const label = (part) => /^\d+$/.test(part) ? `第 ${Number(part) + 1} 条` : CONFLICT_FIELD_LABELS[part] || FIELD_LABEL_MAP[part] || part
  if (parts.includes('beforeSaleState')) return `销售前 · ${label(parts.at(-1))}`
  return (includePath ? parts : parts.slice(-1)).map(label).join(' · ')
}

function pushConflictChange(entries, key, collectionLabel, recordLabel, field, change, includePath = false) {
  const fieldKey = field.split('.').pop()
  const cloudValue = formatConflictValue(fieldKey, change.before)
  const localValue = formatConflictValue(fieldKey, change.after)
  const numericMoney = (value) => (typeof value === 'number' || (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())))
  const delta = CONFLICT_MONEY_FIELDS.has(fieldKey) && numericMoney(change.before) && numericMoney(change.after)
    ? Number(change.after) - Number(change.before)
    : null
  const deltaLabel = delta === null ? '' : `${delta >= 0 ? '+' : '-'}¥${Math.abs(delta).toFixed(2)}`
  const fieldName = conflictFieldLabel(field, includePath)
  entries.push({ key, collectionLabel, recordLabel, fieldName, kind: 'modified', cloudValue, localValue, deltaLabel, summary: `${fieldName}:${cloudValue}→${localValue}` })
}

export function computeConflictDiff(localPayload, cloudPayload, { includeObjectSlots = false } = {}) {
  const entries = []
  const local = normalizePayloadForCompare(localPayload)
  const cloud = normalizePayloadForCompare(cloudPayload)

  // 各集合 → { 中文标签, 取本地, 取云端, 记录身份字段, 标签补充字段 }
  const collections = [
    { label: '商品', localList: local.items, cloudList: cloud.items, nameField: 'name', altField: 'sid', showField: 'sid' },
    { label: '收支记录', localList: local.finance.records, cloudList: cloud.finance.records, nameField: 'item', altField: 'type', showField: null },
    { label: '借贷记录', localList: local.finance.loans, cloudList: cloud.finance.loans, nameField: 'name', altField: 'type', showField: null },
    { label: '转运记录', localList: local.transfers, cloudList: cloud.transfers, nameField: 'name', altField: null, showField: null },
    { label: '美淘记录', localList: local.rushcar.entries, cloudList: cloud.rushcar.entries, nameField: 'name', altField: null, showField: null },
    { label: '转运公司', localList: local.rushcar.forwarderInfos, cloudList: cloud.rushcar.forwarderInfos, nameField: 'name', altField: null, showField: null },
    { label: '美泰站点', localList: local.rushcar.mattelSiteInfos, cloudList: cloud.rushcar.mattelSiteInfos, nameField: 'name', altField: null, showField: null },
    { label: '支付卡', localList: local.rushcar.paymentCards, cloudList: cloud.rushcar.paymentCards, nameField: 'name', altField: null, showField: null },
  ]

  for (const col of collections) {
    const localMap = new Map()
    col.localList.forEach((r, i) => localMap.set(recordKey(r, col, i), r))
    const cloudMap = new Map()
    col.cloudList.forEach((r, i) => cloudMap.set(recordKey(r, col, i), r))

    for (const id of new Set([...localMap.keys(), ...cloudMap.keys()])) {
      const l = localMap.get(id)
      const c = cloudMap.get(id)
      const label = recordLabel(l || c, col)
      if (l && c) {
        if (stableSerialize(l) === stableSerialize(c)) continue
        // 字段级差异，每条记录每个变更字段一条 entry
        const changes = diffRecordFields(c, l)
        for (const [field, change] of Object.entries(changes)) {
          pushConflictChange(entries, `${col.label}:${id}:${field}`, col.label, label, field, change)
        }
      } else if (l) {
        entries.push({ key: `${col.label}:${id}`, collectionLabel: col.label, recordLabel: label, fieldName: null, kind: 'localOnly', cloudValue: '无', localValue: formatConflictValue('name', l[col.nameField]), deltaLabel: '', summary: '' })
      } else {
        entries.push({ key: `${col.label}:${id}`, collectionLabel: col.label, recordLabel: label, fieldName: null, kind: 'cloudOnly', cloudValue: formatConflictValue('name', c[col.nameField]), localValue: '无', deltaLabel: '', summary: '' })
      }
    }
  }

  if (includeObjectSlots) {
    for (const [collectionLabel, localObject, cloudObject] of [
      ['财务结算', local.calc, cloud.calc], ['Owner 资金', local.ownerRegistry, cloud.ownerRegistry],
    ]) {
      for (const [field, change] of Object.entries(diffRecordFields(cloudObject, localObject))) {
        pushConflictChange(entries, `${collectionLabel}:${field}`, collectionLabel, collectionLabel, field, change, collectionLabel === 'Owner 资金')
      }
    }
  }

  return { entries, total: entries.length }
}

function recordKey(record, col, index) {
  if (record && record.id !== undefined) return String(record.id)
  if (record && col.altField && record[col.altField] !== undefined) return `${col.altField}:${record[col.altField]}`
  // 无 id/altField 的记录：用集合内序号兜底，避免同内容重复记录被 Map 合并而遗漏差异（M3）
  return `idx:${index ?? '?'}`
}

function recordLabel(record, col) {
  if (!record) return '未知记录'
  const name = record[col.nameField]
  const base = typeof name === 'string' && name ? name : `#${record.id ?? '?'}`
  if (col.showField && record[col.showField] !== undefined) {
    return `${base} (${record[col.showField]})`
  }
  return base
}

/**
 * 计算两条记录顶层的字段级差异。
 * 标量差异记为 { before: 云端值, after: 本地值 }；嵌套对象/数组差异记为 { changed: true }（不做深层展开）。
 * 返回 { field: { before, after } | { changed } }，可直接交给 formatChangesSummary。
 */
function diffRecordFields(cloudRecord, localRecord, prefix = '') {
  const changes = {}
  const keys = new Set([...Object.keys(cloudRecord || {}), ...Object.keys(localRecord || {})])
  for (const key of keys) {
    if (key === 'id') continue
    const a = cloudRecord && cloudRecord[key]
    const b = localRecord && localRecord[key]
    if (stableSerialize(a) === stableSerialize(b)) continue
    const label = prefix ? `${prefix}.${key}` : key
    const isObj = (x) => x !== null && typeof x === 'object'
    if (isObj(a) || isObj(b)) {
      Object.assign(changes, diffRecordFields(a, b, label))
    } else {
      changes[label] = { before: a, after: b }
    }
  }
  return changes
}

// 应用云端载荷回调：由 App.vue 注入（带 8 集合守卫与撤销语义的实现）
let cloudApplyHandler = null

export function registerCloudApplyHandler(handler) {
  cloudApplyHandler = typeof handler === 'function' ? handler : null
}

/**
 * 应用云端载荷到本地 store。
 * 优先走注入的实现（守卫 + 撤销语义）；未注入时退化为原行为。
 * @returns {boolean} false 表示云端载荷损坏/缺失被拒
 */
async function applyCloudPayload(payload, options = {}) {
  if (typeof cloudApplyHandler === 'function') {
    return cloudApplyHandler(payload, options)
  }
  if (options.validateOnly) return true
  loadData(payload)
  if (options.sourceUpdatedAt) setLocalModifiedAt(options.sourceUpdatedAt)
  saveToLocalStorage({ bumpTimestamp: false })
  return true
}

export function registerCloudSyncHandler(handler) {
  cloudSyncHandler = typeof handler === 'function' ? handler : null
}

/**
 * 注册冲突决策 UI 回调（模态框）。
 * 由 App.vue 注册，performSyncDecision 在需要用户决策时调用。
 * 回调签名: async (type, data) => { decisions, copies } | null
 * type: 'slot-conflict'（本地与云端都修改过且内容不同的槽位）
 * data: { plan, localPayload, cloudPayload, cloudUpdatedAt, localModifiedAt }
 * 返回 null 表示用户取消，整轮跳过：本地不动、不上传、不覆盖云端任何槽位。
 */
export function registerCloudConflictHandler(handler) {
  cloudConflictHandler = typeof handler === 'function' ? handler : null
}

export function setCloudSyncSuppressed(flag) {
  suppressCloudSync = Boolean(flag)
}

export function setHistorySuppressed(flag) {
  suppressHistory = Boolean(flag)
}

export async function syncToCloudNow() {
  clearCloudSyncTimer()
  return performSyncDecision({ reason: 'manual', force: true })
}

/** 非强制同步：走完整冲突检测流程（pre-check → 比对 → 冲突决策） */
export async function runCloudSyncCheck() {
  clearCloudSyncTimer()
  return performSyncDecision({ reason: 'periodic-check' })
}

/** 启动时同步（供 App.vue loadCloudOnStartup 调用） */
export async function runStartupSync() {
  clearCloudSyncTimer()
  return performSyncDecision({ reason: 'startup' })
}

/** 页面切走静默兜底同步：silent 模式，有分歧槽位则整轮跳过（不盲写） */
export async function hiddenSync() {
  clearCloudSyncTimer()
  return performSyncDecision({ reason: 'hidden-sync', silent: true })
}

/** 关闭前 keepalive 兜底同步：silent 模式 + keepalive 透传（不盲写） */
export async function unloadSync() {
  clearCloudSyncTimer()
  return performSyncDecision({ reason: 'unload-sync', silent: true, keepalive: true })
}

/** 拉取云端：pull 模式，upload 槽也并入决策、默认偏云端（拉取 = 从云端优先采纳） */
export async function runPullSync() {
  clearCloudSyncTimer()
  return performSyncDecision({ reason: 'pull', pull: true })
}

export function undoLastChange() {
  if (state.undoStack.length === 0) return null

  const entry = state.undoStack.pop()
  state.redoStack.push(entry)
  trimHistoryStacks()

  const previousSuppress = suppressHistory
  suppressHistory = true
  try {
    loadData(entry.before)
    saveToLocalStorage()
  } finally {
    suppressHistory = previousSuppress
  }

  clearPendingHistoryMeta()
  return {
    id: entry.id,
    type: entry.type,
    message: entry.message,
    time: entry.time,
  }
}

export function redoLastChange() {
  if (state.redoStack.length === 0) return null

  const entry = state.redoStack.pop()
  state.undoStack.push(entry)
  trimHistoryStacks()

  const previousSuppress = suppressHistory
  suppressHistory = true
  try {
    loadData(entry.after)
    saveToLocalStorage()
  } finally {
    suppressHistory = previousSuppress
  }

  clearPendingHistoryMeta()
  return {
    id: entry.id,
    type: entry.type,
    message: entry.message,
    time: entry.time,
  }
}

export function clearUndoRedoHistory() {
  state.undoStack.splice(0, state.undoStack.length)
  state.redoStack.splice(0, state.redoStack.length)
  clearPendingHistoryMeta()
}

export function setCloudSettings(settings = {}) {
  Object.assign(state.cloudSettings, normalizeCloudSettings(settings))
  saveUiStateToLocalStorage()
}

export function setCloudSession(session = {}) {
  Object.assign(state.cloudSession, normalizeCloudSession(session))
  saveUiStateToLocalStorage()
}

export function clearCloudSession() {
  Object.assign(state.cloudSession, normalizeCloudSession(DEFAULT_CLOUD_SESSION))
  saveUiStateToLocalStorage()
}

export function setCloudLoadSuccess(at = '') {
  setCloudStatusPatch({
    connected: true,
    lastCloudLoadAt: at || new Date().toISOString(),
    lastCloudLoadError: '',
  })
  saveUiStateToLocalStorage()
}

export function setCloudLoadError(message = '') {
  setCloudStatusPatch({
    connected: false,
    lastCloudLoadError: message || '云端加载失败',
  })
  saveUiStateToLocalStorage()
}

/** 登录成功后标记云端已连接，并清除历史拉取错误提示 */
export function markCloudConnected() {
  setCloudStatusPatch({
    connected: true,
    lastCloudLoadError: '',
  })
  saveUiStateToLocalStorage()
}

export function addOperationLog(type, message, detail) {
  if (detail === undefined) detail = {}
  if (/^(inventory|purchase|sales|finance|market_price)_/.test(type) && !detail.owner) {
    detail = { ...detail, owner: state.currentOwner || 'papa' }
  }

  // 删除聚合：同一SID在 500ms 内连续删除 → 合并为 1 条日志
  if (DELETE_LOG_TYPES[type] && state.operationLogs.length > 0) {
    var last = state.operationLogs[0]
    var timeGap = Date.now() - new Date(last.time).getTime()
    if (
      last.type === type &&
      last.detail && last.detail.sid === detail.sid &&
      timeGap < DELETE_MERGE_WINDOW_MS
    ) {
      var prevCount = last.detail.deletedCount || 1
      var newCount = prevCount + 1
      var prevNames = Array.isArray(last.detail.deletedNames) ? last.detail.deletedNames : [last.detail.name || '']
      var prevIds = Array.isArray(last.detail.deletedItemIds) ? last.detail.deletedItemIds : [last.detail.itemId]
      // 完整商品对象随合并一起累加（回溯时用于还原被删除的商品）
      var prevItems = Array.isArray(last.detail.deletedItems) ? last.detail.deletedItems : (last.detail.item ? [last.detail.item] : [])
      var newItems = Array.isArray(detail.deletedItems) ? detail.deletedItems : []
      // 分摊快照按「新在前」串联：回放按时间倒序应用，最早快照最终生效
      var prevAllocations = Array.isArray(last.detail.itemAllocations) ? last.detail.itemAllocations : []
      var newAllocations = Array.isArray(detail.itemAllocations) ? detail.itemAllocations : []
      var prevDeltas = last.detail.paytonDeltas || {}
      var newDeltas = detail.paytonDeltas || {}
      var prevTransfers = Array.isArray(last.detail.removedTransfers) ? last.detail.removedTransfers : []
      var newTransfers = Array.isArray(detail.removedTransfers) ? detail.removedTransfers : []

      last.detail = Object.assign({}, last.detail, {
        deletedCount: newCount,
        deletedItemIds: prevIds.concat([detail.itemId || detail.sid]),
        deletedNames: prevNames.concat([detail.name || '']),
        deletedItems: prevItems.concat(newItems),
        itemAllocations: newAllocations.concat(prevAllocations),
        paytonDeltas: {
          pocket: Number(prevDeltas.pocket || 0) + Number(newDeltas.pocket || 0),
          invest: Number(prevDeltas.invest || 0) + Number(newDeltas.invest || 0),
        },
        removedTransfers: newTransfers.concat(prevTransfers),
      })
      last.message = '删除商品: ' + (detail.name || '') + ' x' + newCount
      last.time = new Date().toISOString()
      last.id = Date.now() + Math.floor(Math.random() * 1000)
      saveUiStateToLocalStorage()
      return
    }
  }

  // 对齐时间戳聚合：同一会话内连续的对齐日志合并为 1 条
  // 边界：用户操作日志、应用关闭再打开（会话时间检测）
  if (ALIGN_LOG_TYPES[type] && /对齐时间戳|内容一致/.test(message) && state.operationLogs.length > 0) {
    var last = state.operationLogs[0]
    var lastTime = new Date(last.time).getTime()
    if (
      ALIGN_LOG_TYPES[last.type] &&
      /对齐时间戳|内容一致/.test(last.message) &&
      lastTime >= _sessionStartAt // 只合并当前会话内的日志
    ) {
      var prevCount = last.detail?.alignCount || 1
      last.detail = Object.assign({}, last.detail, { alignCount: prevCount + 1 })
      last.message = last.message.replace(/ x\d+$/, '') + ' x' + (prevCount + 1)
      last.time = new Date().toISOString()
      saveUiStateToLocalStorage()
      return
    }
  }

  attachHistoryMetaFromOperationLog(type, message)

  state.operationLogs.unshift({
    id: Date.now() + Math.floor(Math.random() * 1000),
    time: new Date().toISOString(),
    type,
    message,
    detail,
  })

  if (state.operationLogs.length > MAX_OPERATION_LOGS) {
    // 恢复本身及其自动备份留一条审计记录，避免刚导入就挤掉备份尾部。
    const firstNonAudit = state.operationLogs.findIndex(log =>
      log.fromBackup || (log.type !== 'app_import' && log.type !== 'app_auto_backup'))
    const extra = state.operationLogs[firstNonAudit]?.fromBackup ? Math.min(firstNonAudit, 2) : 0
    state.operationLogs.splice(MAX_OPERATION_LOGS + extra)
  }

  saveUiStateToLocalStorage()

  if (!_cloudUnhealthyWarned && isCloudSyncUnhealthy()) {
    _cloudUnhealthyWarned = true
    setTimeout(() => {
      alert('⚠️ 云端同步未连接，操作仅保存在本地浏览器中。\n更换设备或清除浏览器缓存后数据将丢失，请尽快登录云端账号同步。')
    }, 100)
  }
}

export function clearOperationLogs() {
  state.operationLogs.splice(0, state.operationLogs.length)
  saveUiStateToLocalStorage()
}

/**
 * 获取尚未同步到云端的操作清单（操作时间晚于最近一次成功同步/云端拉取的较晚者）。
 * 用于在"云端未连接"时向用户展示本地未同步的具体改动。
 *
 * 只统计真实改动数据的操作。纯记账日志（同步结果、备份、导出、登录、云端配置）
 * 本身不代表数据变化，若计入"未同步操作"，同步自身写下的日志就会被判为未同步
 * → 定期检测每 30 秒再触发一次同步、再写一条日志 → 用户无操作、数据无变化时
 * 操作日志仍持续刷出同步消息（自触发循环）。
 */
const NON_MUTATING_LOG_TYPES = {
  cloud_sync: true,
  cloud_pull: true,
  cloud_adopt_before: true,
  cloud_settings: true,
  cloud_signin: true,
  cloud_signout: true,
  app_auto_backup: true,
  app_export: true,
}

export function getUnsyncedOperations() {
  const syncTs = state.cloudStatus.lastSyncAt ? new Date(state.cloudStatus.lastSyncAt).getTime() : 0
  const loadTs = state.cloudStatus.lastCloudLoadAt ? new Date(state.cloudStatus.lastCloudLoadAt).getTime() : 0
  const threshold = Math.max(syncTs, loadTs) || 0
  return state.operationLogs.filter((log) => {
    if (log.fromBackup || NON_MUTATING_LOG_TYPES[log.type]) return false
    const t = new Date(log.time).getTime()
    return Number.isFinite(t) && t > threshold
  })
}

/**
 * 回溯指定时间点的 calc 字段值
 * @param {string} field - calc 字段名 (debt|wechat|publicExp|unconfirmed|fund)
 * @param {string|Date} targetDate - 目标时间点
 * @returns {number} 该字段在目标时间点的值
 *
 * 原理：从当前值出发，逆序回放 targetDate 之后的 calc_update 日志，
 * 将每次 after 替换成 before，最终得到 targetDate 时的值。
 *
 * 限制：仅对 calc_update 类型生效；旧日志（home_calc 类型）不含 before，
 * 会被跳过，新旧日志混合使用正常。
 */
export function reconstructCalcField(field, targetDate) {
  const target = new Date(targetDate).getTime()
  if (isNaN(target)) throw new Error('Invalid targetDate')

  let value = state.calc[field]

  const logs = state.operationLogs
    .filter(l => !l.fromBackup && l.type === 'calc_update' && l.detail?.field === field)
    .filter(l => new Date(l.time).getTime() > target)
    .sort((a, b) => new Date(b.time).getTime() - new Date(a.time).getTime())

  for (const log of logs) {
    if (log.detail.before !== undefined) {
      value = log.detail.before
    }
  }

  return value
}

/**
 * 获取离目标日期最近的每日快照
 * @param {string} targetDate - 日期 "2026-06-02"
 * @returns {object|null} 快照对象，若无则返回 null
 */
export function getSnapshotByDate(targetDate) {
  const snapshots = state.snapshots || []
  const exact = snapshots.find(s => s.date === targetDate)
  if (exact) return exact

  // 模糊匹配：找最近的（不超过 targetDate ± 7天）
  const target = new Date(targetDate).getTime()
  let closest = null
  let minDiff = Infinity
  for (const s of snapshots) {
    const diff = Math.abs(new Date(s.date).getTime() - target)
    if (diff < minDiff) {
      minDiff = diff
      closest = s
    }
  }
  return minDiff <= 7 * 86400000 ? closest : null
}

export function saveUiStateToLocalStorage() {
  if (!mayWrite()) return false
  setItemQuiet(UI_STORAGE_KEY, JSON.stringify(buildUiPayload()))
}

export function loadUiStateFromLocalStorage() {
  const raw = localStorage.getItem(UI_STORAGE_KEY)
  if (!raw) return

  const parsed = JSON.parse(raw)

  if (parsed?.currentOwner === 'papa' || parsed?.currentOwner === 'payton') state.currentOwner = parsed.currentOwner

  if (parsed?.cloudSettings && typeof parsed.cloudSettings === 'object') {
    Object.assign(state.cloudSettings, normalizeCloudSettings(parsed.cloudSettings))
  }

  if (parsed?.cloudSession && typeof parsed.cloudSession === 'object') {
    Object.assign(state.cloudSession, normalizeCloudSession(parsed.cloudSession))
  }

  if (parsed?.cloudStatus && typeof parsed.cloudStatus === 'object') {
    Object.assign(state.cloudStatus, {
      ...DEFAULT_CLOUD_STATUS,
      ...parsed.cloudStatus,
      syncing: false, // 启动阶段不存在进行中的同步；上次会话遗留的卡死锁在此直接释放
    })
  }

  if (Array.isArray(parsed?.operationLogs)) {
    replaceArray(state.operationLogs, parsed.operationLogs)
  }

  if (parsed?.autoBackup && typeof parsed.autoBackup === 'object') {
    Object.assign(state.autoBackup, {
      lastDate: typeof parsed.autoBackup.lastDate === 'string' ? parsed.autoBackup.lastDate : '',
      lastNotice: typeof parsed.autoBackup.lastNotice === 'string' ? parsed.autoBackup.lastNotice : '',
    })
  }
}

export function loadFromLocalStorage() {
  _sessionStartAt = Date.now() // 标记新会话开始
  const raw = localStorage.getItem('ysp_data')
  if (!raw) {
    const defaults = createDefaultOwnerRegistry()
    if (!state.ownerRegistry.papa) state.ownerRegistry.papa = defaults.papa
    if (!state.ownerRegistry.payton) state.ownerRegistry.payton = defaults.payton
    hasPersistedSnapshot = false
    lastPersistedData = null
    lastPersistedSerialized = ''
    lastPersistedCompareSerialized = ''
    localLastModifiedAt = ''
    return
  }

  const parsed = JSON.parse(raw)
  loadData(parsed)
  setPersistedSnapshot(exportData())
}
