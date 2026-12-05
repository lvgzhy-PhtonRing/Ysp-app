import { describe, expect, it } from 'vitest'
import { describeTransferBreakdown, getBatchReturnStats, searchItems } from './useHomeInsights'

describe('home insights owner-independent views', () => {
  it('keeps same-SID inventory search results separate across owners', () => {
    const items = [
      { sid: 'shared', owner: 'papa', status: 'inventory', name: 'Shared Car', cost: 10 },
      { sid: 'shared', owner: 'payton', status: 'inventory', name: 'Shared Car', cost: 10 },
    ]

    const results = searchItems(items, 'Shared Car')

    expect(results).toHaveLength(2)
    expect(results.map((item) => item.owner).sort()).toEqual(['papa', 'payton'])
  })

  it('attributes same-SID sales to each owner batch in global batch statistics', () => {
    const items = [
      { sid: 'shared', owner: 'papa', status: 'sold', category: '日淘', batch: '26a批', cost: 10, saleDetails: { date: '2026-10-01', price: 20 } },
      { sid: 'shared', owner: 'payton', status: 'sold', category: 'payton库存', batch: '2026年10月导入', cost: 12, saleDetails: { date: '2026-10-01', price: 18 } },
    ]

    const result = getBatchReturnStats(items)

    expect(result.find((row) => row.category === '日淘' && row.batch === '26a批').revenue).toBe(20)
    expect(result.find((row) => row.category === 'payton库存' && row.batch === '2026年10月导入').revenue).toBe(18)
    expect(result.find((row) => row.isSummary).revenue).toBe(38)
  })

  it('counts every sold item as net proceeds regardless of confirmation status', () => {
    const items = [
      { id: 'pending-plus', owner: 'papa', status: 'sold', category: '日淘', batch: '26a批', cost: 10, saleDetails: { price: 100, feeRate: 0.01, express: 8, deduction: 10, isConfirmed: false } },
      { id: 'confirmed-minus', owner: 'payton', status: 'sold', category: '日淘', batch: '26a批', cost: 10, saleDetails: { price: 50, feeRate: 0.02, express: 5, deduction: -4, isConfirmed: true } },
      { id: 'not-sold', owner: 'papa', status: 'inventory', category: '日淘', batch: '26a批', cost: 10, saleDetails: { price: 500, feeRate: 0.1, express: 10, deduction: 10, isConfirmed: true } },
    ]

    const result = getBatchReturnStats(items)

    expect(result.find((row) => row.category === '日淘' && row.batch === '26a批').revenue).toBe(129)
    expect(result.find((row) => row.isCategory && row.category === '日淘').revenue).toBe(129)
    expect(result.find((row) => row.isSummary).revenue).toBe(129)
  })

  it('sums remaining stock value from long-term, short-term and purchase items per batch', () => {
    const items = [
      { id: 'long', owner: 'papa', status: 'inventory', isLongTerm: true, category: '日淘', batch: '26a批', cost: 10 },
      { id: 'short', owner: 'payton', status: 'inventory', isLongTerm: false, category: '日淘', batch: '26a批', cost: 20 },
      { id: 'buying', owner: 'papa', status: 'purchase', category: '日淘', batch: '26a批', cost: 30 },
      { id: 'sold', owner: 'papa', status: 'sold', category: '日淘', batch: '26a批', cost: 40, saleDetails: { price: 60 } },
    ]

    const result = getBatchReturnStats(items)

    expect(result.find((row) => row.category === '日淘' && row.batch === '26a批').remainingStockValue).toBe(60)
    expect(result.find((row) => row.isCategory && row.category === '日淘').remainingStockValue).toBe(60)
    expect(result.find((row) => row.isSummary).remainingStockValue).toBe(60)
  })

  it('describes per-item transfer logistics and customs duty for any status', () => {
    expect(describeTransferBreakdown({ transferLogisticsCost: 21.44, customsDutyCost: 24.46, transferCost: 45.9 })).toEqual({
      hasTransfer: true,
      hasBreakdown: true,
      logistics: 21.44,
      duty: 24.46,
      total: 45.9,
    })
  })

  it('falls back to the lump sum when an old transfer was never split', () => {
    expect(describeTransferBreakdown({ transferCost: 60, transferBatch: 'T-old' })).toEqual({
      hasTransfer: true,
      hasBreakdown: false,
      logistics: null,
      duty: null,
      total: 60,
    })
  })

  it('reports no transfer for items that never entered a transfer batch', () => {
    expect(describeTransferBreakdown({ preTransferCost: 120 })).toEqual({
      hasTransfer: false,
      hasBreakdown: false,
      logistics: null,
      duty: null,
      total: 0,
    })
    expect(describeTransferBreakdown(undefined)).toMatchObject({ hasTransfer: false })
  })
})
