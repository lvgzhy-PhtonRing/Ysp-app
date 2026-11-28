import { describe, expect, it } from 'vitest'
import {
  captureTransferAllocationInputs,
  getPurchaseGroupTransferIds,
  getTransfersNeedingReallocation,
  groupPendingTransferItems,
} from './purchaseGrouping'

describe('purchase group transfer costs', () => {
  it('collects the original transfer from a removed line even when no kept line belongs to it', () => {
    const kept = { id: 'kept', purchaseDetails: { transferId: 'kept-transfer' } }
    const removed = { id: 'removed', purchaseDetails: { transferId: 'shared-transfer' } }
    const unchanged = { id: 'unchanged', purchaseDetails: { transferId: 'kept-transfer' } }
    const lines = [
      { id: 'kept', transferStatus: 'completed' },
      { id: 'unchanged', transferStatus: 'completed', transferId: 'kept-transfer' },
    ]
    const originals = new Map([kept, removed, unchanged].map((item) => [item.id, item]))
    expect([...getPurchaseGroupTransferIds(lines, originals, [removed])]).toEqual(['kept-transfer', 'shared-transfer'])
  })

  it('does not reallocate a transfer when only unrelated fields changed', () => {
    const item = {
      id: 'a',
      purchaseDetails: { transferId: 'T1', transferCoefficient: 2, originalPrice: 500, note: 'old' },
    }
    const snapshot = captureTransferAllocationInputs([item])
    const lines = [{ id: 'a', name: 'renamed', transferCoefficient: 2, originalPrice: 500 }]
    expect([...getTransfersNeedingReallocation(lines, snapshot, [])]).toEqual([])
  })

  it('reallocates a transfer when its packaging coefficient changed', () => {
    const item = { id: 'a', purchaseDetails: { transferId: 'T1', transferCoefficient: 2, originalPrice: 500 } }
    const snapshot = captureTransferAllocationInputs([item])
    const lines = [{ id: 'a', transferCoefficient: 3, originalPrice: 500 }]
    expect([...getTransfersNeedingReallocation(lines, snapshot, [])]).toEqual(['T1'])
  })

  it('reallocates a transfer when its original price changed', () => {
    const item = { id: 'a', purchaseDetails: { transferId: 'T1', transferCoefficient: 2, originalPrice: 500 } }
    const snapshot = captureTransferAllocationInputs([item])
    const lines = [{ id: 'a', transferCoefficient: 2, originalPrice: 800 }]
    expect([...getTransfersNeedingReallocation(lines, snapshot, [])]).toEqual(['T1'])
  })

  it('reallocates a transfer whose item was removed from the group', () => {
    const removed = { id: 'gone', purchaseDetails: { transferId: 'T2', transferCoefficient: 1, originalPrice: 10 } }
    expect([...getTransfersNeedingReallocation([], new Map(), [removed])]).toEqual(['T2'])
  })

  it('keeps detecting the change after the live item is overwritten by the edit', () => {
    const item = { id: 'a', purchaseDetails: { transferId: 'T1', transferCoefficient: 2, originalPrice: 500 } }
    const snapshot = captureTransferAllocationInputs([item])
    item.purchaseDetails.transferCoefficient = 3
    item.purchaseDetails.originalPrice = 800
    const lines = [{ id: 'a', transferCoefficient: 3, originalPrice: 800 }]
    expect([...getTransfersNeedingReallocation(lines, snapshot, [])]).toEqual(['T1'])
  })
})

describe('groupPendingTransferItems', () => {
  it('sums original prices per SID and clamps negative prices', () => {
    const items = [
      { id: '1', sid: 'JP-0001', purchaseDetails: { purchaseGroupId: 'G1', originalPrice: 500, transferCoefficient: 1 } },
      { id: '2', sid: 'JP-0001', purchaseDetails: { purchaseGroupId: 'G1', originalPrice: 300, transferCoefficient: 1 } },
      { id: '3', sid: 'JP-0002', purchaseDetails: { purchaseGroupId: 'G1', originalPrice: -20, transferCoefficient: 1 } },
    ]
    const [group] = groupPendingTransferItems(items, [])
    expect(group.rows.map((row) => [row.sid, row.originalPrice])).toEqual([
      ['JP-0001', 800],
      ['JP-0002', 0],
    ])
  })
})
