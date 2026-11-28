// 转运费在商品生命周期各阶段的联动验证：
// 同一转运单里的商品可能同时处于「待入库 / 库存 / 已售 / 已下架」，或在编辑、删除、回滚后改变阶段。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { loadData, state as store } from '../../data/store'
import { reconstructAtTime } from '../../data/logReplay'
import { deleteItem } from '../inventory/useInventory'
import { rollbackSale, submitSell } from '../sales/useSales'
import {
  allocateTransferFees,
  batchMoveToInventory,
  captureGroupEditSnapshot,
  collectPaytonDeltas,
  deletePurchaseItem,
  editTransferFees,
  getTransferItemsForRecord,
  submitTransfer,
} from './usePurchase'

const PAYTON = { pocketBalance: 0, investBalance: 1000, loans: [], accountTransfers: [] }

function purchaseItem(id, { price, pre, owner = 'papa' }) {
  return {
    id,
    name: id,
    sid: id,
    status: 'purchase',
    owner,
    cost: pre,
    purchaseDetails: {
      preTransferCost: pre,
      transferCoefficient: 1,
      originalPrice: price,
      transferStatus: 'pending',
    },
  }
}

function sumBy(items, pick) {
  return items.reduce((sum, item) => sum + Number(pick(item) || 0), 0)
}

/** 三件商品：原价 1000/2000/6000，在途 100/200/300，包装系数均为 1 */
function setupMixedTransfer() {
  loadData({
    items: [
      purchaseItem('a', { price: 1000, pre: 100 }),
      purchaseItem('b', { price: 2000, pre: 200 }),
      purchaseItem('c', { price: 6000, pre: 300 }),
    ],
    ownerRegistry: { papa: {}, payton: { ...PAYTON } },
  })
  const record = submitTransfer(
    { transferBatch: 'T1', logisticsRMB: 90, customsDutyRMB: 900 },
    ['a', 'b', 'c'],
  )
  const id = (key) => store.items.find((item) => item.id === key)
  return { record, a: id('a'), b: id('b'), c: id('c') }
}

/** 复刻「编辑转运费」：先改记录金额，再按新金额重分 */
function editTransferAmounts(record, logisticsRMB, customsDutyRMB) {
  record.logisticsRMB = logisticsRMB
  record.customsDutyRMB = customsDutyRMB
  record.totalRMB = logisticsRMB + customsDutyRMB
  allocateTransferFees(getTransferItemsForRecord(record, store.items), record)
}

function expectFeeTotalsMatchRecord(record) {
  const items = getTransferItemsForRecord(record, store.items)
  expect(sumBy(items, (item) => item.purchaseDetails.transferLogisticsCost)).toBeCloseTo(record.logisticsRMB, 6)
  expect(sumBy(items, (item) => item.purchaseDetails.customsDutyCost)).toBeCloseTo(record.customsDutyRMB, 6)
  items.forEach((item) => {
    expect(item.cost).toBeCloseTo(
      Number(item.purchaseDetails.preTransferCost) + Number(item.purchaseDetails.transferCost),
      6,
    )
  })
}

describe('transfer fee allocation across item lifecycle', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
      clear: vi.fn(),
    })
  })

  it('keeps one basis for pending, in-stock and sold items in the same transfer', () => {
    const { record, a, b, c } = setupMixedTransfer()
    batchMoveToInventory(['b', 'c'], {
      b: { owner: 'payton', isLongTerm: false },
      c: { owner: 'papa', isLongTerm: false },
    })
    submitSell('c', { price: 1000, express: 10, feeRate: 0.01, deduction: 0, date: '2026-11-20' })

    expect(a.status).toBe('purchase')
    expect(b.status).toBe('inventory')
    expect(c.status).toBe('sold')

    editTransferAmounts(record, 0, 900)

    expect(a.cost).toBeCloseTo(200, 6)
    expect(b.cost).toBeCloseTo(400, 6)
    expect(c.cost).toBeCloseTo(900, 6)
    expectFeeTotalsMatchRecord(record)
  })

  it('updates the sold profit and the Payton balance when the transfer fee is edited', () => {
    const { record, b, c } = setupMixedTransfer()
    batchMoveToInventory(['b', 'c'], {
      b: { owner: 'payton', isLongTerm: false },
      c: { owner: 'papa', isLongTerm: false },
    })
    submitSell('c', { price: 1000, express: 10, feeRate: 0.01, deduction: 0, date: '2026-11-20' })
    expect(c.saleDetails.profit).toBeCloseTo(50, 6)
    expect(store.ownerRegistry.payton.investBalance).toBeCloseTo(570, 6)

    editTransferAmounts(record, 0, 900)

    expect(c.saleDetails.profit).toBeCloseTo(80, 6)
    expect(store.ownerRegistry.payton.investBalance).toBeCloseTo(600, 6)
    expect(b.cost).toBeCloseTo(400, 6)
  })

  it('makes the remaining items absorb the share of a deleted pending item', () => {
    const { record, b, c } = setupMixedTransfer()
    batchMoveToInventory(['b', 'c'], {
      b: { owner: 'payton', isLongTerm: false },
      c: { owner: 'papa', isLongTerm: false },
    })
    submitSell('c', { price: 1000, express: 10, feeRate: 0.01, deduction: 0, date: '2026-11-20' })

    deletePurchaseItem('a')

    expect(b.cost).toBeCloseTo(470, 6)
    expect(c.cost).toBeCloseTo(1020, 6)
    expect(c.saleDetails.profit).toBeCloseTo(-40, 6)
    expect(store.ownerRegistry.payton.investBalance).toBeCloseTo(530, 6)
    expectFeeTotalsMatchRecord(record)
  })

  it('still shares the transfer fee with an item sent back to purchase after storing', () => {
    const { record, b } = setupMixedTransfer()
    batchMoveToInventory(['b'], { b: { owner: 'papa', isLongTerm: false } })
    b.status = 'purchase'
    b.purchaseDetails.transferStatus = 'completed'

    editTransferAmounts(record, 0, 900)

    expect(b.cost).toBeCloseTo(400, 6)
    expectFeeTotalsMatchRecord(record)
  })

  it('keeps a legacy transfer total intact when only totalRMB exists', () => {
    loadData({
      items: [
        purchaseItem('x', { price: 0, pre: 100 }),
        purchaseItem('y', { price: 0, pre: 200 }),
      ],
      transfers: [{ transferId: 'T1', totalRMB: 60 }],
    })
    store.items.forEach((item) => {
      item.purchaseDetails.transferId = 'T1'
      item.purchaseDetails.transferStatus = 'completed'
    })
    const record = store.transfers[0]

    allocateTransferFees(store.items, record)

    expect(record.logisticsRMB).toBeUndefined()
    expect(store.items[0].purchaseDetails.transferLogisticsCost).toBeCloseTo(30, 6)
    expect(store.items[0].purchaseDetails.customsDutyCost).toBe(0)
    expect(store.items[1].cost).toBeCloseTo(230, 6)
  })

  it('charges no duty to an item without an original price while the rest still carry the total', () => {
    loadData({
      items: [
        purchaseItem('free', { price: 0, pre: 50 }),
        purchaseItem('paid', { price: 100, pre: 50 }),
      ],
      ownerRegistry: { papa: {}, payton: { ...PAYTON } },
    })
    const record = submitTransfer(
      { transferBatch: 'T2', logisticsRMB: 20, customsDutyRMB: 50 },
      ['free', 'paid'],
    )

    expect(store.items[0].purchaseDetails).toMatchObject({
      transferLogisticsCost: 10,
      customsDutyCost: 0,
    })
    expect(store.items[1].purchaseDetails).toMatchObject({
      transferLogisticsCost: 10,
      customsDutyCost: 50,
    })
    expectFeeTotalsMatchRecord(record)
  })

  it('restores items, balances and the transfer record when a group edit is rolled back', () => {
    const { record } = setupMixedTransfer()
    batchMoveToInventory(['b'], { b: { owner: 'payton', isLongTerm: false } })
    const rows = [...store.items]
    const before = Object.fromEntries(rows.map((item) => [item.id, item.cost]))
    const snapshot = captureGroupEditSnapshot(rows)

    // 模拟 applyLineToItem：改包装系数与官网原价后重分
    rows[0].purchaseDetails.transferCoefficient = 3
    rows[0].purchaseDetails.originalPrice = 3000
    allocateTransferFees(rows, record)
    const paytonDeltas = collectPaytonDeltas(snapshot.costBefore, rows)
    expect(paytonDeltas.invest).not.toBe(0)
    expect(store.ownerRegistry.payton.investBalance).not.toBeCloseTo(570, 6)

    const log = {
      id: 'log-group-edit',
      type: 'purchase_group_edit',
      time: '2026-11-20T10:00:00.000Z',
      detail: {
        purchaseGroupId: 'G1',
        changes: {},
        itemSnapshots: snapshot.itemSnapshots,
        paytonDeltas,
        removedTransfers: [],
      },
    }

    const replayed = reconstructAtTime(store, [log], '2026-11-19T00:00:00.000Z').state

    expect(Object.fromEntries(replayed.items.map((item) => [item.id, item.cost]))).toEqual(before)
    expect(replayed.ownerRegistry.payton.investBalance).toBeCloseTo(570, 6)
    expect(replayed.transfers.some((item) => item.transferId === record.transferId)).toBe(true)
  })

  it('removes the transfer record once its last item is deleted', () => {
    const { record } = setupMixedTransfer()

    deletePurchaseItem('a')
    deletePurchaseItem('b')
    deletePurchaseItem('c')

    expect(store.transfers.some((item) => item.transferId === record.transferId)).toBe(false)
  })

  it('brings the transfer record back when the last delete is rolled back', () => {
    const { record } = setupMixedTransfer()
    deletePurchaseItem('a')
    deletePurchaseItem('b')
    deletePurchaseItem('c')
    const deleteLog = store.operationLogs[0]

    const replayed = reconstructAtTime(store, [deleteLog], '2026-11-01T00:00:00.000Z').state

    expect(replayed.transfers.some((item) => item.transferId === record.transferId)).toBe(true)
  })

  it('removes the transfer record when an in-stock item was the last one', () => {
    const { record, c } = setupMixedTransfer()
    batchMoveToInventory(['c'], { c: { owner: 'papa', isLongTerm: false } })
    deletePurchaseItem('a')
    deletePurchaseItem('b')

    deleteItem('c', { reason: 'loss' })

    expect(store.transfers.some((item) => item.transferId === record.transferId)).toBe(false)
  })

  it('reallocates after a sale rollback without losing the transfer fee', () => {
    const { record, c } = setupMixedTransfer()
    batchMoveToInventory(['c'], { c: { owner: 'papa', isLongTerm: false } })
    submitSell('c', { price: 1000, express: 10, feeRate: 0.01, deduction: 0, date: '2026-11-20' })
    rollbackSale('c')
    expect(c.status).toBe('inventory')

    editTransferAmounts(record, 0, 900)

    expect(c.cost).toBeCloseTo(900, 6)
    expectFeeTotalsMatchRecord(record)
  })

  it('restores every item allocation when a transfer fee edit is rolled back', () => {
    const { record } = setupMixedTransfer()
    batchMoveToInventory(['b'], { b: { owner: 'payton', isLongTerm: false } })
    const related = getTransferItemsForRecord(record, store.items)
    const before = related.map((item) => [item.id, item.cost])
    expect(store.ownerRegistry.payton.investBalance).toBeCloseTo(570, 6)

    const payload = editTransferFees(record, { logisticsRMB: 0, customsDutyRMB: 1800 }, related)
    expect(record.customsDutyRMB).toBe(1800)
    expect(related[0].cost).toBeCloseTo(300, 6)
    expect(store.ownerRegistry.payton.investBalance).toBeCloseTo(400, 6)

    const log = {
      id: 'log-1',
      type: 'purchase_transfer_edit',
      time: '2026-11-20T10:00:00.000Z',
      detail: {
        transferId: record.transferId,
        totalRMB: 1800,
        changes: {
          转运物流: { before: 90, after: 0 },
          海关关税: { before: 900, after: 1800 },
        },
        ...payload,
      },
    }

    const replayed = reconstructAtTime(store, [log], '2026-11-19T00:00:00.000Z').state
    const restored = getTransferItemsForRecord(replayed.transfers[0], replayed.items)

    expect(replayed.transfers[0].customsDutyRMB).toBe(900)
    expect(Object.fromEntries(restored.map((item) => [item.id, item.cost]))).toEqual(
      Object.fromEntries(before),
    )
    expect(replayed.ownerRegistry.payton.investBalance).toBeCloseTo(570, 6)
  })

  it('reallocates the remaining items when an in-stock item is deleted from inventory', () => {
    const { record, b } = setupMixedTransfer()
    batchMoveToInventory(['a', 'b'], {
      a: { owner: 'papa', isLongTerm: false },
      b: { owner: 'payton', isLongTerm: false },
    })
    expect(b.cost).toBeCloseTo(430, 6)
    expect(store.ownerRegistry.payton.investBalance).toBeCloseTo(570, 6)

    deleteItem('a', { reason: 'mistake' })

    expect(b.cost).toBeCloseTo(470, 6)
    expect(store.ownerRegistry.payton.investBalance).toBeCloseTo(530, 6)
    expectFeeTotalsMatchRecord(record)
  })

  it('restores every item allocation when a purchase delete is rolled back', () => {
    const { record } = setupMixedTransfer()
    const before = getTransferItemsForRecord(record, store.items).map((item) => [item.id, item.cost])

    deletePurchaseItem('a')
    const deleteLog = store.operationLogs[0]
    expect(deleteLog.type).toBe('purchase_delete')

    const replayed = reconstructAtTime(store, [deleteLog], '2026-11-01T00:00:00.000Z').state
    const restored = getTransferItemsForRecord(replayed.transfers[0], replayed.items)

    expect(Object.fromEntries(restored.map((item) => [item.id, item.cost]))).toEqual(
      Object.fromEntries(before),
    )
  })

  it('restores every item allocation when an inventory delete is rolled back', () => {
    const { record, b } = setupMixedTransfer()
    batchMoveToInventory(['a', 'b'], {
      a: { owner: 'papa', isLongTerm: false },
      b: { owner: 'payton', isLongTerm: false },
    })
    const moveLog = store.operationLogs[0]

    deleteItem('a', { reason: 'mistake' })
    const deleteLog = store.operationLogs[0]
    expect(deleteLog.type).toBe('inventory_delete')

    const replayed = reconstructAtTime(store, [deleteLog], '2026-11-01T00:00:00.000Z').state
    const restored = replayed.items.find((item) => item.id === 'a')
    const kept = replayed.items.find((item) => item.id === 'b')

    expect(restored.cost).toBeCloseTo(230, 6)
    expect(kept.cost).toBeCloseTo(430, 6)
    expect(replayed.ownerRegistry.payton.investBalance).toBeCloseTo(570, 6)
    expect(moveLog.type).toBe('purchase_batch_to_inventory')
    expect(record.logisticsRMB).toBe(90)
  })
})
