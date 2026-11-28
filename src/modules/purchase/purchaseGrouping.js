export function getPurchaseGroupKey(item) {
  const purchaseDetails = item?.purchaseDetails || {}
  const purchaseGroupId = String(purchaseDetails.purchaseGroupId || '').trim()
  if (purchaseGroupId) return purchaseGroupId

  const date = purchaseDetails.date || ''
  const website = purchaseDetails.website || ''
  const paymentBatch = purchaseDetails.paymentBatch || ''
  return date || website || paymentBatch
    ? `${date}__${website}__${paymentBatch}`
    : `item_${item?.id}`
}

export function groupPendingTransferItems(items = [], selectedItemIds = []) {
  const selectedIds = new Set(selectedItemIds)
  const groups = []
  const groupsByKey = new Map()

  for (const item of items || []) {
    const purchaseDetails = item?.purchaseDetails || {}
    const purchaseGroupId = String(purchaseDetails.purchaseGroupId || '').trim()
    const identity = getPurchaseGroupKey(item)
    const groupKey = JSON.stringify([
      String(item?.category || ''),
      String(item?.batch || ''),
      identity,
    ])

    if (!groupsByKey.has(groupKey)) {
      const group = {
        key: groupKey,
        purchaseGroupId,
        purchaseDate: String(purchaseDetails.date || ''),
        batch: String(item?.batch || ''),
        rows: [],
        _rowsBySid: new Map(),
      }
      groupsByKey.set(groupKey, group)
      groups.push(group)
    }

    const group = groupsByKey.get(groupKey)
    const sid = String(item?.sid || '').trim()
    const rowKey = sid || `item_${item?.id}`
    if (!group._rowsBySid.has(rowKey)) {
      const row = {
        key: rowKey,
        sid: item?.sid || '',
        name: item?.name || '',
        category: item?.category || '',
        batch: item?.batch || '',
        itemIds: [],
        qty: 0,
        originalPrice: 0,
        preTransferCost: 0,
        transferCoefficient: 0,
        selected: false,
      }
      group._rowsBySid.set(rowKey, row)
      group.rows.push(row)
    }

    const row = group._rowsBySid.get(rowKey)
    row.itemIds.push(item?.id)
    row.qty += 1
    row.originalPrice += Math.max(0, Number(purchaseDetails.originalPrice || 0))
    row.preTransferCost += Number(purchaseDetails.preTransferCost || 0)
    row.transferCoefficient += Number(purchaseDetails.transferCoefficient || 1)
    if (selectedIds.has(item?.id)) row.selected = true
  }

  let legacyGroupNumber = 0
  return groups.map(({ _rowsBySid, ...group }) => ({
    ...group,
    legacyGroupNumber: group.purchaseGroupId ? null : ++legacyGroupNumber,
    itemCount: group.rows.reduce((count, row) => count + row.qty, 0),
  }))
}

export function getPurchaseGroupTransferIds(lines, originalById, removedRows) {
  const ids = new Set()
  for (const line of lines) {
    if (line.transferStatus !== 'completed') continue
    const id = line.transferId || originalById.get(line.id)?.purchaseDetails?.transferId
    if (id) ids.add(id)
  }
  for (const row of removedRows) {
    const id = row.purchaseDetails?.transferId
    if (id) ids.add(id)
  }
  return ids
}

/** 在编辑前抓取分摊依据快照：编辑会就地覆盖 purchaseDetails，事后比较会永远相等 */
export function captureTransferAllocationInputs(items = []) {
  return new Map((items || []).map((item) => [item?.id, {
    transferId: item?.purchaseDetails?.transferId || '',
    coefficient: Number(item?.purchaseDetails?.transferCoefficient || 1),
    originalPrice: Number(item?.purchaseDetails?.originalPrice || 0),
  }]))
}

/** 只有分摊依据（包装系数 / 官网原价）真的变化，或该转运单有商品被删除时，才需要重算分摊 */
export function getTransfersNeedingReallocation(lines, snapshot, removedRows) {
  const ids = new Set()
  for (const line of lines) {
    const before = line?.id ? snapshot?.get(line.id) : null
    if (!before?.transferId) continue
    const coefficientChanged = before.coefficient !== Number(line.transferCoefficient || 1)
    const originalPriceChanged = before.originalPrice !== Number(line.originalPrice || 0)
    if (coefficientChanged || originalPriceChanged) ids.add(before.transferId)
  }
  for (const row of removedRows) {
    const id = row.purchaseDetails?.transferId
    if (id) ids.add(id)
  }
  return ids
}
