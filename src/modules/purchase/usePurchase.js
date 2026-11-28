// 采购模块逻辑层（无 UI）

import { calcCustomsDutyCost, calcItemCost, calcProfit, calcTransferCost } from '../../utils/calc'
import { getBusinessDate } from '../../utils/businessDate'
import { createItemIdentity } from '../../utils/itemIdentity'
import { addOperationLog, clone, saveToLocalStorage, state as store } from '../../data/store'
import { adjustPaytonBalance, getPaytonAccountForItem } from '../payton-finance/usePaytonFinance'
import {
  generateSid,
  generatePaymentBatch,
  generateTransferNumber,
  generatePurchaseGroupId,
} from '../../utils/codeGenerator'

const DEFAULT_CATEGORY = '日淘'

function inferCategoryPrefix(category = DEFAULT_CATEGORY) {
  const value = String(category || '').trim()
  if (value.includes('美')) return 'US-'
  if (value.includes('国内') || value.includes('国')) return 'CN-'
  return 'JP-'
}

function collectTransferCodes() {
  const codes = []
  ;(store.transfers || []).forEach((record) => {
    if (record?.transferId) codes.push(record.transferId)
    if (record?.transferBatch) codes.push(record.transferBatch)
  })
  return codes
}

function collectPaymentBatches() {
  return store.items
    .map((item) => String(item?.purchaseDetails?.paymentBatch || '').trim())
    .filter(Boolean)
}

function collectPurchaseGroupIds() {
  return store.items
    .map((item) => String(item?.purchaseDetails?.purchaseGroupId || '').trim())
    .filter(Boolean)
}

function toNumber(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

export function normalizeTransferFeeBreakdown(data = {}) {
  const logisticsRMB = Math.max(0, toNumber(data.logisticsRMB, data.totalRMB == null ? 0 : toNumber(data.totalRMB)))
  const customsDutyRMB = Math.max(0, toNumber(data.customsDutyRMB, 0))
  return {
    logisticsRMB,
    customsDutyRMB,
    totalRMB: logisticsRMB + customsDutyRMB,
  }
}

export function splitTransferFee(data = {}, {
  coefficient = 0,
  totalCoefficients = 1,
  originalPrice = 0,
  totalOriginalPrice = 0,
} = {}) {
  const { logisticsRMB, customsDutyRMB } = normalizeTransferFeeBreakdown(data)
  const logisticsCost = calcTransferCost(logisticsRMB, coefficient, totalCoefficients)
  // 官网原价合计为 0 时（历史数据未填原价），关税退回按包装系数分摊，避免整笔关税丢失
  const hasPriceBasis = Number(totalOriginalPrice) > 0
  const customsDutyCost = hasPriceBasis
    ? calcCustomsDutyCost(customsDutyRMB, originalPrice, totalOriginalPrice)
    : calcTransferCost(customsDutyRMB, coefficient, totalCoefficients)
  return {
    logisticsCost,
    customsDutyCost,
    transferCost: logisticsCost + customsDutyCost,
  }
}

/** 统一分摊入口：物流按包装系数、关税按官网原价，逐件写回明细并同步成本 */
export function allocateTransferFees(items = [], record = {}) {
  const totalCoefficients = items.reduce(
    (sum, item) => sum + toNumber(item?.purchaseDetails?.transferCoefficient, 1),
    0,
  )
  const totalOriginalPrice = items.reduce(
    (sum, item) => sum + Math.max(0, toNumber(item?.purchaseDetails?.originalPrice, 0)),
    0,
  )

  items.forEach((item) => {
    if (!item.purchaseDetails) item.purchaseDetails = {}
    const coefficient = toNumber(item.purchaseDetails.transferCoefficient, 1)
    const originalPrice = Math.max(0, toNumber(item.purchaseDetails.originalPrice, 0))
    const preTransferCost = toNumber(item.purchaseDetails.preTransferCost, 0)
    const { logisticsCost, customsDutyCost, transferCost } = splitTransferFee(record, {
      coefficient,
      totalCoefficients: totalCoefficients || 1,
      originalPrice,
      totalOriginalPrice,
    })
    item.purchaseDetails.transferLogisticsCost = logisticsCost
    item.purchaseDetails.customsDutyCost = customsDutyCost
    item.purchaseDetails.transferCost = transferCost
    setPurchaseItemCost(item, calcItemCost(preTransferCost, transferCost))
  })

  return { totalCoefficients, totalOriginalPrice }
}

/** 分摊前快照，用于操作日志回滚时还原每件商品的分摊与成本 */
export function snapshotTransferAllocations(items = []) {
  return (items || []).map((item) => ({
    itemId: item?.id,
    cost: toNumber(item?.cost, 0),
    preTransferCost: toNumber(item?.purchaseDetails?.preTransferCost, 0),
    transferLogisticsCost: toNumber(item?.purchaseDetails?.transferLogisticsCost, 0),
    customsDutyCost: toNumber(item?.purchaseDetails?.customsDutyCost, 0),
    transferCost: toNumber(item?.purchaseDetails?.transferCost, 0),
  }))
}

/** 重分后 Payton 余额的实际变动（旧成本 - 新成本），按账户汇总 */
export function collectPaytonDeltas(allocations = [], items = []) {
  const deltas = { pocket: 0, invest: 0 }
  const byId = new Map((items || []).map((item) => [item?.id, item]))
  ;(allocations || []).forEach((entry) => {
    const item = byId.get(entry?.itemId)
    // 与 setPurchaseItemCost 一致：只有已进入库存/已售/已下架的商品才占用 Payton 余额
    const account = ['inventory', 'sold', 'unlisted'].includes(item?.status)
      ? getPaytonAccountForItem(item)
      : null
    if (!account) return
    deltas[account] += toNumber(entry?.cost, 0) - toNumber(item?.cost, 0)
  })
  return deltas
}

/** 编辑购买组前抓快照：整件商品完整字段 + 每件成本，供回滚还原 */
export function captureGroupEditSnapshot(items = []) {
  return {
    itemSnapshots: (items || []).map((item) => clone(item)),
    costBefore: (items || []).map((item) => ({ itemId: item?.id, cost: toNumber(item?.cost, 0) })),
  }
}

/** 编辑转运费：写回记录金额、重分到关联商品，并返回回滚所需的快照与余额变动 */export function editTransferFees(record, feeData = {}, relatedItems = []) {
  const itemAllocations = snapshotTransferAllocations(relatedItems)
  const fee = normalizeTransferFeeBreakdown(feeData)
  record.logisticsRMB = fee.logisticsRMB
  record.customsDutyRMB = fee.customsDutyRMB
  record.totalRMB = fee.totalRMB
  allocateTransferFees(relatedItems, record)
  return { itemAllocations, paytonDeltas: collectPaytonDeltas(itemAllocations, relatedItems) }
}

export function setPurchaseItemCost(item, cost) {
  const nextCost = toNumber(cost)
  const account = ['inventory', 'sold', 'unlisted'].includes(item.status) ? getPaytonAccountForItem(item) : null
  const balanceDelta = toNumber(item.cost) - nextCost
  if (account && balanceDelta) adjustPaytonBalance(account, balanceDelta)
  item.cost = nextCost
  if (item.status === 'sold' && item.saleDetails) {
    const sale = item.saleDetails
    sale.profit = calcProfit(sale.price || 0, sale.express || 0, sale.feeRate || 0, sale.deduction || 0, nextCost)
  }
  return nextCost
}

export function editPurchaseItemCost(item, cost) {
  const nextCost = setPurchaseItemCost(item, cost)
  item.purchaseDetails = item.purchaseDetails || {}
  item.purchaseDetails.preTransferCost = nextCost - toNumber(item.purchaseDetails.transferCost)
  item.purchaseDetails.manualPreTransferCost = item.purchaseDetails.preTransferCost
  return nextCost
}

export function resolveEditedPreTransferCost(item, calculatedCost, nextDetails, forceReprice = false) {
  const previous = item.purchaseDetails || {}
  const priceFields = ['originalPrice', 'domesticShipping', 'fee']
  return !forceReprice && priceFields.every((field) => toNumber(previous[field]) === toNumber(nextDetails[field]))
    ? toNumber(previous.manualPreTransferCost ?? previous.preTransferCost, calculatedCost)
    : calculatedCost
}

export function getTransferItemsForRecord(record, items = store.items) {
  const ids = new Set(Array.isArray(record?.itemIds) ? record.itemIds : [])
  return items.filter((item) => (record?.transferId && item?.purchaseDetails?.transferId === record.transferId) || (
    ids.has(item.id) && !item?.purchaseDetails?.transferId
  ))
}

export function getPurchaseGroupItems(items, category, view = 'purchase') {
  return items.filter((item) => item?.category === category && (
    view === 'all'
      ? item.purchaseDetails && ['purchase', 'inventory', 'sold', 'unlisted'].includes(item.status)
      : item.status === 'purchase'
  ))
}

export function purchaseGroupNeedsFullReprice(items, lines, category, totalRMB) {
  if (items.some((item) => item.category !== category)) return true
  if (category === '国内') return false
  if (toNumber(totalRMB) !== toNumber(items[0]?.purchaseDetails?.totalRMB)) return true
  const originalById = new Map(items.map((item) => [item.id, item.purchaseDetails || {}]))
  if (items.length !== lines.length || lines.some((line) => !originalById.has(line.id))) return true
  return lines.some((line) => ['originalPrice', 'domesticShipping', 'fee'].some(
    (field) => toNumber(originalById.get(line.id)[field]) !== toNumber(line[field]),
  ))
}

export function getDomesticPurchaseTotal(lines) {
  return lines.reduce((sum, line) => sum + (toNumber(line.originalPrice) || toNumber(line.preTransferCost)), 0)
}

function generateNextSid(category) {
  const existing = store.items.map((item) => item?.sid).filter(Boolean)
  const prefix = inferCategoryPrefix(category)
  return generateSid(existing, { prefix, width: 4 })
}

function generateUniquePaymentBatch({ category, batch, paymentAccount }) {
  const existing = collectPaymentBatches()
  return generatePaymentBatch(existing, {
    categoryHint: category || DEFAULT_CATEGORY,
    batchHint: batch,
    account: paymentAccount,
    width: 2,
  })
}

function generateUniqueTransferId(transferData = {}, selectedItems = []) {
  const categoryHint = transferData.category || selectedItems[0]?.category || DEFAULT_CATEGORY
  const batchHint = transferData.batch || selectedItems[0]?.batch
  const account = transferData?.paymentAccount || selectedItems[0]?.purchaseDetails?.paymentAccount
  const existing = store.transfers.map((t) => t?.transferId).filter(Boolean)
  return generateTransferNumber(existing, { categoryHint, batchHint, account, width: 2 })
}

function generateUniqueTransferBatch(transferData = {}, selectedItems = []) {
  const categoryHint = transferData.category || selectedItems[0]?.category || DEFAULT_CATEGORY
  const batchHint = transferData.batch || selectedItems[0]?.batch
  const account = transferData?.paymentAccount || selectedItems[0]?.purchaseDetails?.paymentAccount
  const existing = store.transfers.map((t) => t?.transferBatch).filter(Boolean)
  return generateTransferNumber(existing, { categoryHint, batchHint, account, width: 2 })
}

function generateUniquePurchaseGroupId({ category, batch }) {
  const existing = collectPurchaseGroupIds()
  return generatePurchaseGroupId(existing, {
    categoryHint: category || DEFAULT_CATEGORY,
    batchHint: batch,
    width: 4,
  })
}

export function generatePurchaseGroupMetadata({ category, batch, paymentAccount } = {}) {
  return {
    purchaseGroupId: generateUniquePurchaseGroupId({ category, batch }),
    paymentBatch: generateUniquePaymentBatch({ category, batch, paymentAccount }),
  }
}

/** 转运单已无任何商品时移除该记录，避免留下没有关联商品的孤儿记录 */
export function removeEmptyTransferRecord(transferId) {
  if (!transferId) return null
  const idx = store.transfers.findIndex((record) => record?.transferId === transferId)
  if (idx < 0) return null
  const [record] = store.transfers.splice(idx, 1)
  return clone(record)
}

export function recalcTransferItemsByTransferId(transferId) {
  if (!transferId) return null

  const transfer = store.transfers.find((t) => t?.transferId === transferId)
  if (!transfer) return null

  const sameTransferItems = store.items.filter(
    (item) => item?.purchaseDetails?.transferId === transferId,
  )

  if (sameTransferItems.length === 0) return removeEmptyTransferRecord(transferId)

  allocateTransferFees(sameTransferItems, transfer)
  return null
}

function todayDate() {
  return getBusinessDate()
}

function markInStockDate(item, date = todayDate()) {
  if (!item) return
  const existing = String(item?.inventoryDetails?.inStockDate || '').trim()
  if (existing) return
  item.inventoryDetails = {
    ...(item.inventoryDetails || {}),
    inStockDate: date,
  }
}

export function addPurchaseItem(itemData = {}, options = {}) {
  const purchaseDetails = {
    ...(itemData.purchaseDetails || {}),
  }

  const preTransferCost = toNumber(purchaseDetails.preTransferCost, 0)
  const requestedSid = typeof itemData.sid === 'string' ? itemData.sid.trim() : ''

  const item = {
    ...itemData,
    owner: itemData.owner || 'papa',
    ...createItemIdentity(store.items),
    sid:
      requestedSid && !/^temp-/i.test(requestedSid)
        ? requestedSid
        : generateNextSid(itemData.category || purchaseDetails.categoryHint || DEFAULT_CATEGORY),
    status: 'purchase',
    cost: preTransferCost,
    purchaseDetails: {
      transferStatus: 'pending',
      transferCoefficient: 1,
      transferLogisticsCost: 0,
      customsDutyCost: 0,
      transferCost: 0,
      ...purchaseDetails,
      preTransferCost,
    },
  }

  store.items.push(item)
  if (!options?.skipLog) {
    addOperationLog('purchase_add', `新增采购: ${item.name}`, {
      itemId: item.id,
      purchaseGroupId: item.purchaseDetails?.purchaseGroupId,
      name: item.name,
      sid: item.sid,
      qty: 1,
      category: item.category,
      batch: item.batch,
      cost: item.cost,
    })
  }
  return item
}

export function submitTransfer(transferData = {}, selectedItemIds = []) {
  const selectedSet = new Set(selectedItemIds)
  const selectedItems = store.items.filter((item) => selectedSet.has(item.id))
  if (selectedItems.length === 0) return null

  // 转运结算前逐件记录（回溯时用于还原转运前的成本）
  const itemCosts = selectedItems.map((item) => ({ itemId: item.id, sid: item.sid, name: item.name, costBefore: item.cost }))

  const transferId =
    transferData.transferId || generateUniqueTransferId(transferData, selectedItems) || transferData.transferBatch
  const transferBatch =
    String(transferData.transferBatch || '').trim() ||
    generateUniqueTransferBatch(transferData, selectedItems)

  const transferFee = normalizeTransferFeeBreakdown(transferData)
  const transferRecord = {
    ...transferData,
    ...transferFee,
    transferId,
    transferBatch,
    itemIds: selectedItems.map((item) => item.id),
  }
  store.transfers.push(transferRecord)

  selectedItems.forEach((item) => {
    item.purchaseDetails = {
      ...(item.purchaseDetails || {}),
      transferId,
      transferBatch: transferRecord.transferBatch,
      transferStatus: 'completed',
    }
  })
  allocateTransferFees(selectedItems, transferRecord)

  saveToLocalStorage()
  itemCosts.forEach((entry) => {
    const item = store.items.find((x) => x.id === entry.itemId)
    entry.costAfter = item ? item.cost : entry.costBefore
  })
  addOperationLog('purchase_transfer', `提交转运: ${transferRecord.transferBatch || transferId}`, {
    transferId,
    transferBatch: transferRecord.transferBatch,
    count: selectedItems.length,
    totalRMB: transferRecord.totalRMB,
    itemIds: selectedItems.map((i) => i.id),
    itemCosts,
  })
  return transferRecord
}

export function moveToInventory(itemId, assignmentOptions = {}) {
  const item = store.items.find((x) => x.id === itemId)
  if (!item) return false
  const inStockDate = todayDate()

  const transferId = item?.purchaseDetails?.transferId
  if (transferId) {
    let movedCount = 0
    store.items.forEach((x) => {
      if (x?.purchaseDetails?.transferId === transferId && x.status === 'purchase') {
        const assignment = assignmentOptions[x.id] || (x.id === itemId ? assignmentOptions : {})
        x.owner = assignment?.owner || 'papa'
        if (typeof assignment?.isLongTerm === 'boolean') x.isLongTerm = assignment.isLongTerm
        if (x.owner === 'payton') adjustPaytonBalance(getPaytonAccountForItem(x), -toNumber(x.cost))
        x.status = 'inventory'
        markInStockDate(x, inStockDate)
        movedCount += 1
      }
    })
    saveToLocalStorage()
    addOperationLog('purchase_to_inventory', `同转运批次整组入库: ${item.name}`, {
      itemId: item.id,
      name: item.name,
      sid: item.sid,
      transferId,
      inStockDate,
      count: movedCount,
      before: { status: 'purchase' },
      after: { status: 'inventory' },
    })
    return true
  }

  markInStockDate(item, inStockDate)
  const assignment = assignmentOptions[item.id] || assignmentOptions
  item.owner = assignment.owner || 'papa'
  if (typeof assignment.isLongTerm === 'boolean') item.isLongTerm = assignment.isLongTerm
  if (item.owner === 'payton') adjustPaytonBalance(getPaytonAccountForItem(item), -toNumber(item.cost))
  item.status = 'inventory'
  saveToLocalStorage()
  addOperationLog('purchase_to_inventory', `移入库存: ${item.name}`, {
    itemId: item.id,
    name: item.name,
    sid: item.sid,
    inStockDate,
    before: { status: 'purchase' },
    after: { status: 'inventory' },
  })
  return true
}

export function batchMoveToInventory(itemIds = [], ownerAssignments = {}) {
  const idSet = new Set(itemIds)
  const inStockDate = todayDate()
  let movedCount = 0
  const movedNames = []
  const movedItemIds = []

  store.items.forEach((item) => {
    if (idSet.has(item.id) && item?.status === 'purchase') {
      const assignment = ownerAssignments[item.id] || {}
      movedNames.push(item.name)
      movedItemIds.push(item.id)
      item.owner = assignment.owner || 'papa'
      if (typeof assignment.isLongTerm === 'boolean') item.isLongTerm = assignment.isLongTerm
      if (item.owner === 'payton') adjustPaytonBalance(getPaytonAccountForItem(item), -toNumber(item.cost))
      item.status = 'inventory'
      markInStockDate(item, inStockDate)
      movedCount += 1
    }
  })

  saveToLocalStorage()
  addOperationLog('purchase_batch_to_inventory', `批量移入库存`, {
    count: movedCount,
    inStockDate,
    itemNames: movedNames,
    itemIds: movedItemIds,
    before: { status: 'purchase' },
    after: { status: 'inventory' },
  })
}

export function deletePurchaseItem(itemId) {
  const idx = store.items.findIndex((x) => x.id === itemId)
  if (idx < 0) return false

  const target = store.items[idx]
  const transferId = target?.purchaseDetails?.transferId
  const groupId = String(target?.purchaseDetails?.purchaseGroupId || '').trim()
  const groupCostBefore = groupId ? computeGroupCost(groupId) : null
  const affectedItems = transferId
    ? store.items.filter((x) => x.id !== itemId && x?.purchaseDetails?.transferId === transferId)
    : []
  const itemAllocations = snapshotTransferAllocations(affectedItems)

  store.items.splice(idx, 1)

  const paytonDeltas = { pocket: 0, invest: 0 }
  let removedTransfers = []
  if (transferId) {
    const removed = recalcTransferItemsByTransferId(transferId)
    if (removed) removedTransfers = [removed]
    Object.assign(paytonDeltas, collectPaytonDeltas(itemAllocations, affectedItems))
  }

  saveToLocalStorage()
  const groupCostAfter = groupId ? computeGroupCost(groupId) : null
  addOperationLog('purchase_delete', '删除采购商品: ' + (target ? target.name : itemId), {
    name: target ? target.name : '',
    sid: target ? target.sid : '',
    transferId: transferId,
    itemId: itemId,
    purchaseGroupId: groupId,
    // 完整商品快照：回溯时用于还原被删除的采购商品
    deletedItems: target ? [clone(target)] : [],
    // 重分前的分摊快照：回溯时用于还原同转运单其他商品
    itemAllocations,
    paytonDeltas,
    // 因商品删空而移除的转运记录：回溯时用于恢复
    removedTransfers,
    ...(groupId ? { groupPriceBefore: groupCostBefore, groupPriceAfter: groupCostAfter } : {}),
  })
  return true
}

/** 计算指定购买组的总成本（组价联动，供日志记录删除影响） */
function computeGroupCost(groupId) {
  return store.items
    .filter((i) => String(i?.purchaseDetails?.purchaseGroupId || '').trim() === String(groupId).trim())
    .reduce((s, i) => s + Number(i?.cost || 0), 0)
}

export function usePurchase() {
  return {
    addPurchaseItem,
    submitTransfer,
    moveToInventory,
    batchMoveToInventory,
    deletePurchaseItem,
    generatePurchaseGroupMetadata,
  }
}
