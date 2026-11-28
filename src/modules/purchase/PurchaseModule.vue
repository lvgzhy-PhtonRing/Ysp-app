<script setup>
import { computed, onMounted, reactive, ref, watch } from 'vue'
import {
  addPurchaseItem,
  batchMoveToInventory,
  deletePurchaseItem,
  moveToInventory,
  submitTransfer,
  generatePurchaseGroupMetadata,
  setPurchaseItemCost,
  editPurchaseItemCost,
  resolveEditedPreTransferCost,
  getTransferItemsForRecord,
  getPurchaseGroupItems,
  purchaseGroupNeedsFullReprice,
  getDomesticPurchaseTotal,
  normalizeTransferFeeBreakdown,
  allocateTransferFees,
  editTransferFees,
  captureGroupEditSnapshot,
  collectPaytonDeltas,
  removeEmptyTransferRecord,
} from './usePurchase'
import { calcItemCost, calcPreTransferCost } from '../../utils/calc'
import { getBusinessDate } from '../../utils/businessDate'
import { comparePurchaseItemsDesc, getItemCreationOrder } from '../../utils/itemIdentity'
import { addOperationLog, clone, formatChangesSummary, saveToLocalStorage, state as store } from '../../data/store'
import { CATEGORY_BATCHES } from './purchaseOptions'
import { captureTransferAllocationInputs, getPurchaseGroupKey, getPurchaseGroupTransferIds, getTransfersNeedingReallocation, groupPendingTransferItems } from './purchaseGrouping'
import {
  createInventoryAssignmentRows,
  setInventoryAssignmentOwner,
  setInventoryAssignmentLongTerm,
  summarizeInventoryAssignments,
} from './inventoryAssignment'

const BRANDS = ['Hotwheels', 'MINIGT', 'TLV', 'Kyosho', 'Tomica', 'Matchbox', 'AR BOX', 'KingModel', 'Mortal', '其它']
const PURCHASE_TABS = ['日淘', '美淘', '国内']

const collapsedGroups = reactive({})
const collapsedPurchaseGroups = reactive({})
const expandedTransfers = reactive({})
const selectedItemIds = ref([])
const purchaseViewCategory = ref('日淘')
const purchaseGroupView = ref('purchase')
const purchaseGroupKeyword = ref('')
const transferCategoryBatch = ref('')
const purchaseCollapseStorageKey = 'ysp_ui_purchase_collapse'
const purchaseGroupCollapseStorageKey = 'ysp_ui_purchase_group_collapse'
const purchaseTransferExpandStorageKey = 'ysp_ui_purchase_transfer_expand'

const showAddModal = ref(false)
const showTransferModal = ref(false)
const showEditModal = ref(false)
const showEditGroupModal = ref(false)
const showTransferListModal = ref(false)
const showEditTransferModal = ref(false)
const showInventoryAssignmentModal = ref(false)
const pendingInventoryItems = ref([])
const pendingInventoryAssignments = ref([])
const pendingInventoryScope = ref('')
const pendingInventoryAction = ref(null)
const isSubmittingAdd = ref(false)
const isSubmittingTransfer = ref(false)
const isSubmittingEditTransfer = ref(false)
const isSubmittingEditGroup = ref(false)
const transferListCategory = ref('日淘')
const transferGroupExpanded = reactive({ 日淘: false, 美淘: false })

const editTransferForm = reactive({
  transferId: '',
  date: '',
  logisticsRMB: 0,
  customsDutyRMB: 0,
  paymentAccount: '支付宝',
  itemIds: [],
  company: '',
})

const editForm = reactive({
  id: null,
  name: '',
  brand: '其它',
  cost: 0,
})

const editGroupForm = reactive({
  groupKey: '',
  groupScope: '',
  purchaseGroupId: '',
  paymentBatch: '',
  category: '日淘',
  batch: '',
  date: '',
  paymentAccount: '支付宝',
  discount: '',
  website: '',
  websiteAccount: '',
  note: '',
  totalRMB: 0,
  items: [],
})

const editGroupItemsBySid = reactive([])
let editGroupTempLineSeed = 0

function getNextEditGroupTempKey() {
  editGroupTempLineSeed += 1
  return `temp-${Date.now()}-${editGroupTempLineSeed}`
}

const isDomesticEditGroup = computed(() => editGroupForm.category === '国内')
const pendingInventorySummary = computed(() => summarizeInventoryAssignments(
  pendingInventoryItems.value,
  pendingInventoryAssignments.value,
))
const editGroupPriceUnit = computed(() => {
  if (editGroupForm.category === '日淘') return 'JPY'
  if (editGroupForm.category === '美淘') return 'USD'
  return 'RMB'
})
const editGroupCalculatedTotalRMB = computed(() => {
  if (isDomesticEditGroup.value) {
    return getDomesticPurchaseTotal(editGroupForm.items || [])
  }
  return Number(editGroupForm.totalRMB || 0)
})

function createGroupedLine(items) {
  const representative = items[0]
  const { brand, name, originalPrice, domesticShipping, fee, transferCoefficient, transferStatus } = representative
  const inventoryQty = items.filter((line) => ['inventory', 'sold', 'unlisted'].includes(line?.status)).length
  return {
    sid: representative.sid,
    brand,
    name,
    originalPrice,
    domesticShipping,
    fee,
    transferCoefficient,
    transferStatus,
    qty: items.length,
    inventoryQty,
    items,
    id: representative.id || representative.sid || getNextEditGroupTempKey(),
  }
}

function isInEditingPurchaseGroup(item) {
  const groupScope = String(editGroupForm.groupScope || '').trim()
  if (groupScope) return getPurchaseGroupKey(item) === groupScope

  const groupId = String(editGroupForm.purchaseGroupId || '').trim()
  const key = getPurchaseGroupKey(item)
  if (groupId) return key === groupId
  return key === String(editGroupForm.groupKey || '')
}

const addForm = reactive({
  category: '日淘',
  batch: '预订',
  date: getBusinessDate(),
  paymentAccount: '支付宝',
  discount: '',
  website: '',
  websiteAccount: '',
  note: '',
  totalRMB: 0,
  items: [],
})

const TRANSFER_COMPANIES = ['鼎丰转运', '顺丰集运', '星中转运', '天翼转运']

const transferForm = reactive({
  transferBatch: '',
  date: getBusinessDate(),
  paymentAccount: '支付宝',
  logisticsRMB: 0,
  customsDutyRMB: 0,
  company: '',
})

const transferFormTotalRMB = computed(() => normalizeTransferFeeBreakdown(transferForm).totalRMB)
const editTransferFormTotalRMB = computed(() => normalizeTransferFeeBreakdown(editTransferForm).totalRMB)

const purchaseItems = computed(() => store.items.filter((i) => i?.status === 'purchase'))

const hasPurchaseItems = computed(() => purchaseItems.value.length > 0)

const purchaseCategoryStats = computed(() => {
  const categories = PURCHASE_TABS
  const map = {}
  categories.forEach((c) => {
    const categoryItems = purchaseItems.value.filter((i) => i?.category === c)
    map[c] = {
      count: categoryItems.length,
      amount: categoryItems.reduce((s, i) => s + Number(i?.cost || 0), 0),
      purchase: categoryItems.reduce((s, i) => s + (Number(i?.purchaseDetails?.preTransferCost) || 0), 0),
      transfer: categoryItems.reduce((s, i) => s + (Number(i?.purchaseDetails?.transferCost) || 0), 0),
      pendingCount: categoryItems.filter(
        (i) => (i?.purchaseDetails?.transferStatus || 'pending') === 'pending',
      ).length,
    }
  })
  return map
})

const purchaseItemsInView = computed(() => getPurchaseGroupItems(store.items, purchaseViewCategory.value, purchaseGroupView.value))

const stats = computed(() => {
  // 旧版口径：顶部汇总按各tab(默认日淘/美淘/国内)整体汇总，而非当前tab
  const topItems = purchaseItems.value.filter((i) => PURCHASE_TABS.includes(i?.category))
  const totalCount = topItems.length
  const totalAmount = topItems.reduce((sum, i) => sum + Number(i?.cost || 0), 0)
  const pendingCount = topItems.filter(
    (i) => (i?.purchaseDetails?.transferStatus || 'pending') === 'pending',
  ).length
  const completedCount = topItems.filter(
    (i) => i?.purchaseDetails?.transferStatus === 'completed',
  ).length

  return { totalCount, totalAmount, pendingCount, completedCount }
})

function mergeItemsBySid(items = [], splitByStatus = false) {
  const map = new Map()
  items.forEach((item) => {
    const key = splitByStatus ? `${item?.sid || ''}__${item?.status || ''}` : `${item?.sid || ''}`
    if (!map.has(key)) {
      map.set(key, { ...item, qty: 1, latestItem: item })
      return
    }
    const g = map.get(key)
    g.qty += 1
    if (comparePurchaseItemsDesc(item, g.latestItem) < 0) g.latestItem = item
  })
  return Array.from(map.values())
    .sort((a, b) => comparePurchaseItemsDesc(a.latestItem, b.latestItem))
    .map((item) => {
      const next = { ...item }
      delete next.latestItem
      return next
    })
}

const groupedByBatch = computed(() => {
  const map = new Map()

  purchaseItemsInView.value.forEach((item) => {
    const key = `${item.category || '未分类'}__${item.batch || '未分批'}`
    if (!map.has(key)) {
      map.set(key, {
        key,
        category: item.category || '未分类',
        batch: item.batch || '未分批',
        count: 0,
        totalAmount: 0,
        purchase: 0,
        transfer: 0,
        activeCount: 0,
        endedCount: 0,
        _purchaseGroupMap: new Map(),
      })
    }
    const batchGroup = map.get(key)
    batchGroup.count += 1
    batchGroup.totalAmount += Number(item.cost || 0)
    batchGroup.purchase += Number(item.purchaseDetails?.preTransferCost || 0)
    batchGroup.transfer += Number(item.purchaseDetails?.transferCost || 0)
    if (item.status === 'purchase') batchGroup.activeCount += 1
    else batchGroup.endedCount += 1

    const pgKey = getPurchaseGroupKey(item)

    if (!batchGroup._purchaseGroupMap.has(pgKey)) {
      batchGroup._purchaseGroupMap.set(pgKey, {
        key: pgKey,
        category: item.category || '未分类',
        batch: item.batch || '未分批',
        date: item.purchaseDetails?.date || '-',
        website: item.purchaseDetails?.website || '-',
        websiteAccount: item.purchaseDetails?.websiteAccount || '-',
        discount: item.purchaseDetails?.discount || '',
        exchangeRate: Number(item.purchaseDetails?.exchangeRate || 0),
        paymentBatch: item.purchaseDetails?.paymentBatch || '-',
        purchaseGroupId: item.purchaseDetails?.purchaseGroupId || '',
        note: item.purchaseDetails?.note || '',
        totalRMB: Number(item.purchaseDetails?.totalRMB || 0),
        items: [],
      })
    }

    const pg = batchGroup._purchaseGroupMap.get(pgKey)
    pg.items.push(item)
  })

  const batchOrder = CATEGORY_BATCHES[purchaseViewCategory.value] || []
  return Array.from(map.values())
    .map((batch) => {
      const purchaseGroups = Array.from(batch._purchaseGroupMap.values())
        .map((g) => ({
          ...g,
          activeCount: g.items.filter((item) => item.status === 'purchase').length,
          endedCount: g.items.filter((item) => item.status !== 'purchase').length,
          hasActiveItemsInBatch: batch.activeCount > 0,
          itemsBySid: mergeItemsBySid(g.items, purchaseGroupView.value === 'all'),
        }))
        .sort((a, b) => {
          const dateCmp = String(b.date || '').localeCompare(String(a.date || ''))
          if (dateCmp !== 0) return dateCmp

          const aLatestOrder = Math.max(...(a.items || []).map(getItemCreationOrder), 0)
          const bLatestOrder = Math.max(...(b.items || []).map(getItemCreationOrder), 0)
          if (bLatestOrder !== aLatestOrder) return bLatestOrder - aLatestOrder

          return String(b.key || '').localeCompare(String(a.key || ''))
        })

      return {
        ...batch,
        purchaseGroups,
      }
    })
    .sort((a, b) => {
      const oa = batchOrder.indexOf(a.batch)
      const ob = batchOrder.indexOf(b.batch)
      const x = oa >= 0 ? oa : 99
      const y = ob >= 0 ? ob : 99
      if (x !== y) return x - y
      return String(a.batch).localeCompare(String(b.batch), 'zh-CN')
    })
})
const displayedGroupedByBatch = computed(() => {
  const keyword = purchaseGroupKeyword.value.trim().toLocaleLowerCase()
  if (!keyword) return groupedByBatch.value
  return groupedByBatch.value.map((batch) => ({
    ...batch,
    purchaseGroups: batch.purchaseGroups.filter((group) =>
      [group.date, group.website, group.paymentBatch, group.key, ...group.items.flatMap((item) => [item.sid, item.name])]
        .some((value) => String(value || '').toLocaleLowerCase().includes(keyword)),
    ),
  })).filter((batch) => batch.purchaseGroups.length > 0)
})

const pendingTransferItems = computed(() =>
  purchaseItems.value.filter(
    (i) =>
      i?.category === purchaseViewCategory.value &&
      (i?.purchaseDetails?.transferStatus || 'pending') === 'pending',
  ),
)

const transferBatchOptions = computed(() =>
  Array.from(
    new Set(
      pendingTransferItems.value
        .map((i) => i?.batch)
        .filter(Boolean),
    ),
  ).sort((a, b) => {
    const order = CATEGORY_BATCHES[purchaseViewCategory.value] || []
    const ia = order.indexOf(a)
    const ib = order.indexOf(b)
    if (ia !== ib) return (ia >= 0 ? ia : 99) - (ib >= 0 ? ib : 99)
    return String(a).localeCompare(String(b), 'zh-CN')
  }),
)

const filteredTransferItems = computed(() => {
  if (!transferCategoryBatch.value) return pendingTransferItems.value
  return pendingTransferItems.value.filter((i) => i?.batch === transferCategoryBatch.value)
})

const groupedTransferItemsByPurchaseGroup = computed(() =>
  groupPendingTransferItems(filteredTransferItems.value, selectedItemIds.value),
)

const selectedTransferItemCount = computed(() => selectedItemIds.value.length)

const totalSelectedCoefficient = computed(() => {
  const selected = new Set(selectedItemIds.value)
  return filteredTransferItems.value.reduce((sum, item) => {
    if (!selected.has(item.id)) return sum
    return sum + Number(item.purchaseDetails?.transferCoefficient || 1)
  }, 0)
})

const totalSelectedOriginalPrice = computed(() => {
  const selected = new Set(selectedItemIds.value)
  return filteredTransferItems.value.reduce((sum, item) => {
    if (!selected.has(item.id)) return sum
    const price = Number(item.purchaseDetails?.originalPrice || 0)
    return sum + (Number.isFinite(price) ? Math.max(0, price) : 0)
  }, 0)
})

function normalizeBrand(brand) {
  return String(brand || '').trim().toLowerCase()
}

function createPurchaseLine(category = addForm.category) {
  return {
    name: '',
    brand: 'Hotwheels',
    qty: 1,
    transferCoefficient: 1,
    originalPrice: 0,
    domesticShipping: 0,
    fee: 0,
    price: 0,
  }
}

const calculatedTotalRMB = computed(() => {
  if (addForm.category !== '国内') return Number(addForm.totalRMB || 0)
  return (addForm.items || []).reduce(
    (s, it) => s + Number(it.price || 0) * Number(it.qty || 1),
    0,
  )
})

const totalItemsCount = computed(() =>
  (addForm.items || []).reduce((s, it) => s + Number(it.qty || 1), 0),
)

const calculatedRate = computed(() => {
  if (addForm.category !== '日淘' && addForm.category !== '美淘') return 0
  const foreign = (addForm.items || []).reduce(
    (s, it) =>
      s +
      (Number(it.originalPrice || 0) + Number(it.domesticShipping || 0) + Number(it.fee || 0)) *
        Number(it.qty || 1),
    0,
  )
  const total = Number(addForm.totalRMB || 0)
  return foreign > 0 ? total / foreign : 0
})

const discountsUsed = computed(() =>
  Array.from(
    new Set(
      store.items
        .map((i) => i?.purchaseDetails?.discount)
        .filter((v) => typeof v === 'string' && v.trim()),
    ),
  ),
)

const websitesUsed = computed(() =>
  Array.from(
    new Set(
      store.items
        .map((i) => i?.purchaseDetails?.website)
        .filter((v) => typeof v === 'string' && v.trim()),
    ),
  ),
)

const websiteAccountsUsed = computed(() =>
  Array.from(
    new Set(
      store.items
        .map((i) => i?.purchaseDetails?.websiteAccount)
        .filter((v) => typeof v === 'string' && v.trim()),
    ),
  ),
)

const itemNamesByBrand = computed(() => {
  const map = new Map()
  store.items.forEach((item) => {
    const name = String(item?.name || '').trim()
    const brandKey = normalizeBrand(item?.brand)
    if (!name || !brandKey) return
    if (!map.has(brandKey)) map.set(brandKey, new Set())
    map.get(brandKey).add(name)
  })
  return map
})

function getItemNamesByBrand(brand) {
  const key = normalizeBrand(brand)
  if (!key) return []
  return Array.from(itemNamesByBrand.value.get(key) || [])
}

const availableBatches = computed(() => {
  const fallback = CATEGORY_BATCHES[addForm.category] || []
  const fromData = Array.from(
    new Set(
      store.items
        .filter((i) => i?.category === addForm.category)
        .map((i) => i?.batch)
        .filter(Boolean),
    ),
  )
  return Array.from(new Set([...fallback, ...fromData]))
})

const editAvailableBatches = computed(() => {
  const fallback = CATEGORY_BATCHES[editGroupForm.category] || []
  const fromData = Array.from(
    new Set(
      store.items
        .filter((i) => i?.category === editGroupForm.category)
        .map((i) => i?.batch)
        .filter(Boolean),
    ),
  )

  // 始终保留当前值，避免历史批次在下拉中“消失”
  const current = String(editGroupForm.batch || '').trim()
  return Array.from(new Set([...fallback, ...fromData, ...(current ? [current] : [])]))
})

watch(
  () => addForm.category,
  () => {
    addForm.batch = availableBatches.value[0] || ''
    addForm.items = [createPurchaseLine(addForm.category)]
  },
)

watch(
  () => editGroupForm.category,
  () => {
    const options = editAvailableBatches.value
    const current = String(editGroupForm.batch || '')
    if (!current || !options.includes(current)) {
      editGroupForm.batch = options[0] || ''
    }
  },
)

function fmtMoney(v) {
  return Number(v || 0).toFixed(2)
}

function fmtNum(v) {
  return Number(v || 0).toFixed(2)
}

function fmtShipping(v) {
  const amount = Number(v || 0)
  return amount.toFixed(2).endsWith('.00') ? amount.toFixed(0) : amount.toFixed(2)
}

function toggleGroup(key) {
  collapsedGroups[key] = !collapsedGroups[key]
}

function isBatchCollapsed(batch) {
  if (purchaseGroupKeyword.value.trim()) return false
  if (typeof collapsedGroups[batch.key] === 'boolean') return collapsedGroups[batch.key]
  return purchaseGroupView.value === 'all' && batch.activeCount === 0
}

function toggleBatchGroup(batch) {
  collapsedGroups[batch.key] = !isBatchCollapsed(batch)
}

function purchaseItemStatusText(status) {
  return ({ purchase: '采购中', inventory: '已入库', sold: '已售', unlisted: '已下架' })[status] || '已结束'
}

function purchaseGroupStatusText(group) {
  if (group.activeCount > 0 && group.endedCount > 0) return '部分结束'
  return group.activeCount > 0 ? '采购中' : '已结束'
}

function isPurchaseGroupCollapsed(group) {
  if (purchaseGroupKeyword.value.trim()) return false
  if (purchaseGroupView.value !== 'all') return false
  if (typeof collapsedPurchaseGroups[group.key] === 'boolean') return collapsedPurchaseGroups[group.key]
  return group.activeCount === 0 && group.hasActiveItemsInBatch
}

function togglePurchaseGroup(group) {
  collapsedPurchaseGroups[group.key] = !isPurchaseGroupCollapsed(group)
}

function expandAllPurchaseGroups() {
  groupedByBatch.value.forEach((g) => {
    collapsedGroups[g.key] = false
  })
}

function collapseAllPurchaseGroups() {
  groupedByBatch.value.forEach((g) => {
    collapsedGroups[g.key] = true
  })
}

function resetPurchaseViewState() {
  purchaseViewCategory.value = '日淘'
  transferCategoryBatch.value = ''
  Object.keys(collapsedGroups).forEach((k) => {
    delete collapsedGroups[k]
  })
  Object.keys(collapsedPurchaseGroups).forEach((k) => {
    delete collapsedPurchaseGroups[k]
  })
  Object.keys(expandedTransfers).forEach((k) => {
    delete expandedTransfers[k]
  })
  localStorage.removeItem(purchaseCollapseStorageKey)
  localStorage.removeItem(purchaseGroupCollapseStorageKey)
  localStorage.removeItem(purchaseTransferExpandStorageKey)
}

function toggleTransfer(transferId) {
  expandedTransfers[transferId] = !expandedTransfers[transferId]
}

function isSelected(id) {
  return selectedItemIds.value.includes(id)
}

function toggleSelect(id) {
  if (isSelected(id)) {
    selectedItemIds.value = selectedItemIds.value.filter((x) => x !== id)
  } else {
    selectedItemIds.value.push(id)
  }
}

function selectAllForTransfer() {
  const idSet = new Set(selectedItemIds.value)
  filteredTransferItems.value.forEach((i) => idSet.add(i.id))
  selectedItemIds.value = Array.from(idSet)
}

function deselectAllForTransfer() {
  const removeSet = new Set(filteredTransferItems.value.map((i) => i.id))
  selectedItemIds.value = selectedItemIds.value.filter((id) => !removeSet.has(id))
}

function toggleTransferSelectionBySid(group) {
  const shouldSelect = !group.selected
  if (shouldSelect) {
    const set = new Set(selectedItemIds.value)
    group.itemIds.forEach((id) => set.add(id))
    selectedItemIds.value = Array.from(set)
  } else {
    const removeSet = new Set(group.itemIds)
    selectedItemIds.value = selectedItemIds.value.filter((id) => !removeSet.has(id))
  }
}

function openAddModal() {
  addForm.category = purchaseViewCategory.value || '日淘'
  addForm.batch = availableBatches.value[0] || '预订'
  addForm.date = getBusinessDate()
  addForm.paymentAccount = '支付宝'
  addForm.discount = ''
  addForm.website = ''
  addForm.websiteAccount = ''
  addForm.totalRMB = 0
  addForm.items = [createPurchaseLine('日淘')]
  showAddModal.value = true
}

function addPurchaseLine() {
  addForm.items.push(createPurchaseLine(addForm.category))
}

function createEditGroupLine(item) {
  return {
    id: item.id,
    sid: item?.sid || '',
    status: item?.status || 'purchase',
    name: item.name || '',
    brand: item.brand || 'Hotwheels',
    originalPrice: Number(item?.purchaseDetails?.originalPrice || 0),
    domesticShipping: Number(item?.purchaseDetails?.domesticShipping || 0),
    fee: Number(item?.purchaseDetails?.fee || 0),
    transferCoefficient: Number(item?.purchaseDetails?.transferCoefficient || 1),
    _originalTransferCoefficient: Number(item?.purchaseDetails?.transferCoefficient || 1),
    preTransferCost: Number(item?.purchaseDetails?.preTransferCost || 0),
    transferStatus: item?.purchaseDetails?.transferStatus || 'pending',
    transferId: item?.purchaseDetails?.transferId || '',
  }
}

function addEditGroupLine() {
  editGroupForm.items.push({
    id: null,
    sid: getNextEditGroupTempKey(),
    status: 'purchase',
    name: '',
    brand: 'Hotwheels',
    originalPrice: 0,
    domesticShipping: 0,
    fee: 0,
    transferCoefficient: 1,
    _originalTransferCoefficient: 1,
    preTransferCost: 0,
    transferStatus: 'pending',
    transferId: '',
  })
  buildEditGroupItemsBySid()
}

function getEditGroupInventoryQtyBySid(sid) {
  const key = String(sid || '').trim()
  if (!key) return 0
  return (editGroupForm.items || []).filter(
    (line) => String(line?.sid || '').trim() === key && ['inventory', 'sold', 'unlisted'].includes(line?.status),
  ).length
}

function createDraftEditLineForSid(sid, template) {
  const key = String(sid || '').trim() || getNextEditGroupTempKey()
  const isDomestic = editGroupForm.category === '国内'
  const originalPrice = Number(template?.originalPrice || 0)
  const domesticShipping = isDomestic ? 0 : Number(template?.domesticShipping || 0)
  const fee = isDomestic ? 0 : Number(template?.fee || 0)
  const transferCoefficient = isDomestic ? 1 : Number(template?.transferCoefficient || 1)
  const preTransferCost = isDomestic
    ? originalPrice
    : calcPreTransferCost(originalPrice, Number(editGroupRate.value || 0), domesticShipping, fee)

  return {
    id: null,
    sid: key,
    status: 'purchase',
    name: String(template?.name || '').trim(),
    brand: template?.brand || 'Hotwheels',
    originalPrice,
    domesticShipping,
    fee,
    transferCoefficient,
    _originalTransferCoefficient: transferCoefficient,
    preTransferCost,
    transferStatus: 'pending',
    transferId: '',
  }
}

function adjustEditGroupQtyBySid(sid, targetQty, options = {}) {
  const key = String(sid || '').trim()
  if (!key) return

  const currentLines = (editGroupForm.items || []).filter((line) => String(line?.sid || '').trim() === key)
  if (currentLines.length === 0) return

  const inventoryQty = getEditGroupInventoryQtyBySid(key)
  const parsedTarget = Number(targetQty)
  const fallbackTarget = currentLines.length
  const safeTarget = Number.isFinite(parsedTarget) ? Math.floor(parsedTarget) : fallbackTarget
  const allowZero = options?.allowZero === true
  const minQty = allowZero && inventoryQty === 0 ? 0 : Math.max(1, inventoryQty)
  const nextQty = Math.max(minQty, safeTarget)

  if (nextQty === currentLines.length) return

  if (nextQty < currentLines.length) {
    let removeCount = currentLines.length - nextQty
    const nextLines = []
    ;(editGroupForm.items || []).forEach((line) => {
      const lineSid = String(line?.sid || '').trim()
      if (lineSid === key && line?.status === 'purchase' && removeCount > 0) {
        removeCount -= 1
        return
      }
      nextLines.push(line)
    })
    editGroupForm.items = nextLines
    if (removeCount > 0 && inventoryQty > 0) {
      alert(`该 SID 含 ${inventoryQty} 件已入库、已售或已下架商品，不能继续减少。`)
    }
  } else {
    const template =
      currentLines.find((line) => line?.status === 'purchase') ||
      currentLines.find((line) => line?.status === 'inventory') ||
      currentLines[0]
    const addCount = nextQty - currentLines.length
    for (let i = 0; i < addCount; i += 1) {
      editGroupForm.items.push(createDraftEditLineForSid(key, template))
    }
  }

  buildEditGroupItemsBySid()
}

function updateEditGroupQty(group, targetQty) {
  adjustEditGroupQtyBySid(group?.sid, targetQty)
}

function syncLineField(sourceLine, field) {
  const sid = String(sourceLine?.sid || '').trim()
  if (!sid) return
  if (!['name', 'brand', 'originalPrice', 'domesticShipping', 'fee', 'transferCoefficient'].includes(field)) return
  synchronizeSameSidLines(sourceLine, field)
  buildEditGroupItemsBySid()
}

function synchronizeSameSidLines(sourceLine, field = null, originalById = null, forceReprice = false) {
  const sid = String(sourceLine?.sid || '').trim()
  if (!sid) return
  editGroupForm.items.forEach((line) => {
    if (line === sourceLine) return
    if (String(line.sid || '').trim() !== sid) return

    if (field) {
      line[field] = sourceLine[field]
      if (['originalPrice', 'domesticShipping', 'fee'].includes(field)) {
        line.preTransferCost = sourceLine.preTransferCost
      }
      if (field === 'transferCoefficient') {
        line._originalTransferCoefficient = Number(sourceLine.transferCoefficient || 1)
      }
      return
    }

    if (!originalById || !line.id) return
    const target = originalById.get(line.id)
    if (!target) return
    applyLineToItem(sourceLine, target, forceReprice)
  })
}

function applyLineToItem(line, target, forceReprice = false) {
  if (!target) return
  const isDomestic = editGroupForm.category === '国内'
  const originalPrice = Number(line.originalPrice || 0)
  const domesticShipping = isDomestic ? 0 : Number(line.domesticShipping || 0)
  const fee = isDomestic ? 0 : Number(line.fee || 0)
  const transferCoefficient = isDomestic ? 1 : Number(line.transferCoefficient || 1)
  const exchangeRate = isDomestic ? 0 : Number(editGroupRate.value || 0)
  const calculatedCost =
    isDomestic
      ? originalPrice
      : calcPreTransferCost(originalPrice, exchangeRate, domesticShipping, fee)
  const preTransferCost = resolveEditedPreTransferCost(target, calculatedCost, {
    originalPrice, exchangeRate, domesticShipping, fee,
  }, forceReprice)
  const manualCostPreserved = target.purchaseDetails?.manualPreTransferCost !== undefined && preTransferCost !== calculatedCost

  target.name = line.name
  target.brand = line.brand
  target.category = editGroupForm.category
  target.batch = editGroupForm.batch
  target.purchaseDetails = {
    ...(target.purchaseDetails || {}),
    date: editGroupForm.date,
    paymentAccount: editGroupForm.paymentAccount,
    discount: editGroupForm.discount,
    website: editGroupForm.website,
    websiteAccount: editGroupForm.websiteAccount,
    note: editGroupForm.note,
    totalRMB: Number(editGroupCalculatedTotalRMB.value || 0),
    originalPrice,
    exchangeRate,
    domesticShipping,
    fee,
    preTransferCost,
    transferCoefficient,
  }
  if (!manualCostPreserved) delete target.purchaseDetails.manualPreTransferCost
  setPurchaseItemCost(target, target.purchaseDetails?.transferStatus === 'completed'
    ? calcItemCost(preTransferCost, Number(target.purchaseDetails?.transferCost || 0))
    : preTransferCost)
}

function buildEditGroupItemsBySid() {
  editGroupItemsBySid.length = 0
  const map = new Map()
  ;(editGroupForm.items || []).forEach((line) => {
    const sid = String(line.sid || '').trim()
    const key = sid || getNextEditGroupTempKey()
    if (!sid) line.sid = key
    if (!map.has(key)) map.set(key, [])
    map.get(key).push(line)
  })
  Array.from(map.values()).forEach((items) => {
    editGroupItemsBySid.push(createGroupedLine(items))
  })
}

function removeEditGroupSid(sid) {
  const key = String(sid || '').trim()
  if (!key) return
  adjustEditGroupQtyBySid(key, 0, { allowZero: true })
}

const editGroupRate = computed(() => {
  if (editGroupForm.category !== '日淘' && editGroupForm.category !== '美淘') return 0
  const foreignTotal = (editGroupForm.items || []).reduce(
    (sum, line) => sum + Number(line.originalPrice || 0) + Number(line.domesticShipping || 0) + Number(line.fee || 0),
    0,
  )
  return foreignTotal > 0 ? Number(editGroupForm.totalRMB || 0) / foreignTotal : 0
})

watch(
  () => [editGroupForm.totalRMB, editGroupForm.category, editGroupForm.items.map((x) => `${x.originalPrice}|${x.domesticShipping}|${x.fee}`).join(',')],
  () => {
    if (editGroupForm.category !== '日淘' && editGroupForm.category !== '美淘') return
    editGroupForm.items.forEach((line) => {
      line.preTransferCost = calcPreTransferCost(
        Number(line.originalPrice || 0),
        Number(editGroupRate.value || 0),
        Number(line.domesticShipping || 0),
        Number(line.fee || 0),
      )
    })
  },
)

function submitAdd() {
  if (isSubmittingAdd.value) return
  const validItems = (addForm.items || []).filter((it) => String(it.name || '').trim())
  if (validItems.length === 0) return

  const invalidCoefficient = validItems.find(
    (line) => Number(line.transferCoefficient || 1) <= 0 || Number(line.transferCoefficient || 1) > 10,
  )
  if (invalidCoefficient) return alert('包装系数需在 0~10 之间（含10）')

  isSubmittingAdd.value = true
  try {
    const { purchaseGroupId, paymentBatch } = generatePurchaseGroupMetadata({
      category: addForm.category,
      batch: addForm.batch,
      paymentAccount: addForm.paymentAccount,
    })

    if (!purchaseGroupId || !paymentBatch) {
      return alert('购买组号或付款批次生成失败，请重试')
    }

    const conflictCount = store.items.filter((item) => {
      const gid = String(item?.purchaseDetails?.purchaseGroupId || '').trim()
      const pb = String(item?.purchaseDetails?.paymentBatch || '').trim()
      return gid === String(purchaseGroupId).trim() && pb && pb !== String(paymentBatch).trim()
    }).length
    if (conflictCount > 0) {
      return alert('检测到购买组号与付款批次冲突，请重试提交（系统将重新分配组号）')
    }

    const totalRMB = Number(
      addForm.category === '国内' ? calculatedTotalRMB.value : addForm.totalRMB || 0,
    )

    const createdItems = []

    validItems.forEach((line) => {
      let sharedSid = ''
      const qty = Math.max(1, Number(line.qty || 1))
      for (let i = 0; i < qty; i += 1) {
        const preTransferCost =
          addForm.category === '国内'
            ? Number(line.price || 0)
            : calcPreTransferCost(
                Number(line.originalPrice || 0),
                Number(calculatedRate.value || 0),
                Number(line.domesticShipping || 0),
                Number(line.fee || 0),
              )

        const createdItem = addPurchaseItem({
          name: line.name,
          brand: line.brand || 'Hotwheels',
          sid: sharedSid || undefined,
          category: addForm.category,
          batch: addForm.batch,
          stock: 1,
          isManual: false,
          isDefect: false,
          isLongTerm: false,
          purchaseDetails: {
            date: addForm.date,
            paymentAccount: addForm.paymentAccount,
            discount: addForm.discount,
            website: addForm.website,
            websiteAccount: addForm.websiteAccount,
            note: addForm.note,
            paymentBatch,
            purchaseGroupId,
            totalRMB,
            originalPrice:
              addForm.category === '国内' ? Number(line.price || 0) : Number(line.originalPrice || 0),
            exchangeRate: Number(calculatedRate.value || 0),
            domesticShipping: Number(line.domesticShipping || 0),
            fee: Number(line.fee || 0),
            preTransferCost,
            transferStatus: addForm.category === '国内' ? 'completed' : 'pending',
            transferCoefficient: Number(line.transferCoefficient || 1),
            transferLogisticsCost: 0,
            customsDutyCost: 0,
            transferCost: 0,
            transferSelected: false,
          },
        }, { skipLog: true })

        if (createdItem) createdItems.push(createdItem)

        if (!sharedSid && createdItem?.sid) {
          sharedSid = createdItem.sid
        }
      }
    })

    const sidSummary = Array.from(
      createdItems.reduce((m, item) => {
        const sid = String(item?.sid || '').trim()
        if (!sid) return m
        if (!m.has(sid)) {
          var pd = item.purchaseDetails || {}
          m.set(sid, {
            sid: sid,
            name: item.name || '未命名商品',
            qty: 0,
            originalPrice: Number(pd.originalPrice || 0),
            cost: Number(item.cost || 0),
          })
        }
        m.get(sid).qty += 1
        return m
      }, new Map()).values(),
    )

    addOperationLog('purchase_add', `新增购买组: ${purchaseGroupId}（${createdItems.length}件/${sidSummary.length}个SID）`, {
      purchaseGroupId,
      paymentBatch,
      category: addForm.category,
      batch: addForm.batch,
      date: addForm.date,
      totalItems: createdItems.length,
      totalSids: sidSummary.length,
      itemIds: createdItems.map((i) => i.id),
      sidSummary,
    })

    saveToLocalStorage()
    showAddModal.value = false
  } finally {
    isSubmittingAdd.value = false
  }
}

function submitTransferBatch() {
  if (isSubmittingTransfer.value) return
  if (selectedItemIds.value.length === 0) return

  isSubmittingTransfer.value = true
  try {
    submitTransfer(
      {
        transferBatch: transferForm.transferBatch,
        date: transferForm.date,
        paymentAccount: transferForm.paymentAccount,
        logisticsRMB: Number(transferForm.logisticsRMB || 0),
        customsDutyRMB: Number(transferForm.customsDutyRMB || 0),
        totalRMB: transferFormTotalRMB.value,
      },
      selectedItemIds.value,
    )

    selectedItemIds.value = []
    showTransferModal.value = false
  } finally {
    isSubmittingTransfer.value = false
  }
}

function handleNewTransfer() {
  if (purchaseViewCategory.value === '国内') {
    alert('国内商品不需要转运，直接入库即可')
    return
  }
  transferForm.transferBatch = ''
  transferForm.date = getBusinessDate()
  transferForm.paymentAccount = '支付宝'
  transferForm.logisticsRMB = 0
  transferForm.customsDutyRMB = 0
  transferForm.company = ''
  transferCategoryBatch.value = transferBatchOptions.value[0] || ''
  selectedItemIds.value = filteredTransferItems.value.map((i) => i.id)
  showTransferModal.value = true
}

function moveSingle(itemId) {
  const item = store.items.find((x) => x.id === itemId)
  if (!item) return
  const transferId = item?.purchaseDetails?.transferId
  const movingItems = transferId
    ? store.items.filter((entry) => entry?.status === 'purchase' && entry?.purchaseDetails?.transferId === transferId)
    : [item]
  openInventoryAssignment(movingItems, { kind: 'single', itemId }, transferId
    ? `该商品属于转运批次，确认后会将该批次全部 ${movingItems.length} 件待入库商品一起入库。`
    : '本次只入库当前商品。')
}

function moveBatch() {
  if (selectedItemIds.value.length === 0) return
  const selectedItems = store.items.filter((item) => selectedItemIds.value.includes(item.id))
  openInventoryAssignment(selectedItems, { kind: 'batch', itemIds: selectedItems.map((item) => item.id), clearSelection: true }, '仅处理当前选中的商品。')
}

function removeItem(itemId) {
  deletePurchaseItem(itemId)
  selectedItemIds.value = selectedItemIds.value.filter((x) => x !== itemId)
}

function batchMovePurchaseGroup(group) {
  const items = (group?.items || []).filter((i) => i?.status === 'purchase')
  const ids = items.map((i) => i.id)
  if (ids.length === 0) return

  openInventoryAssignment(items, { kind: 'batch', itemIds: ids }, `购买组：${group?.paymentBatch || group?.batch || group?.key || '未命名'}，共 ${items.length} 件待入库商品。`)
}

function openInventoryAssignment(items, action, scope) {
  const pendingItems = (items || []).filter((item) => item?.status === 'purchase')
  if (pendingItems.length === 0) return
  pendingInventoryItems.value = pendingItems
  pendingInventoryAssignments.value = createInventoryAssignmentRows(pendingItems)
  pendingInventoryAction.value = action
  pendingInventoryScope.value = scope
  showInventoryAssignmentModal.value = true
}

function updatePendingOwner(target, owner) {
  pendingInventoryAssignments.value = setInventoryAssignmentOwner(pendingInventoryAssignments.value, target, owner)
}

function updatePendingPurpose(itemId, isLongTerm) {
  pendingInventoryAssignments.value = setInventoryAssignmentLongTerm(pendingInventoryAssignments.value, itemId, isLongTerm)
}

function pendingAssignmentFor(itemId) {
  return pendingInventoryAssignments.value.find((row) => row.itemId === itemId) || { owner: 'papa', isLongTerm: false }
}

function isPendingOwnerUniform(owner) {
  return pendingInventoryAssignments.value.length > 0 && pendingInventoryAssignments.value.every((row) => row.owner === owner)
}

function closeInventoryAssignment() {
  showInventoryAssignmentModal.value = false
  pendingInventoryItems.value = []
  pendingInventoryAssignments.value = []
  pendingInventoryAction.value = null
  pendingInventoryScope.value = ''
}

function confirmInventoryAssignment() {
  const action = pendingInventoryAction.value
  if (!action || pendingInventoryItems.value.length === 0) return
  const assignments = Object.fromEntries(pendingInventoryAssignments.value.map((row) => [row.itemId, {
    owner: row.owner,
    isLongTerm: row.isLongTerm,
  }]))

  if (action.kind === 'single') {
    moveToInventory(action.itemId, assignments)
    const movedIds = new Set(pendingInventoryItems.value.map((item) => item.id))
    selectedItemIds.value = selectedItemIds.value.filter((id) => !movedIds.has(id))
  } else {
    batchMoveToInventory(action.itemIds, assignments)
    const movedIds = new Set(action.itemIds)
    selectedItemIds.value = action.clearSelection
      ? []
      : selectedItemIds.value.filter((id) => !movedIds.has(id))
    if (action.record) action.record.isInventory = true
  }
  closeInventoryAssignment()
}

function deletePurchaseGroup(group) {
  const ids = (group?.items || []).map((i) => i.id)
  if (ids.length === 0) return
  if (!confirm(`确认删除该购买组（${ids.length}件）？`)) return
  ids.forEach((id) => deletePurchaseItem(id))
}

function openEditPurchaseGroup(group) {
  const sourceRows = (group?.items || []).filter((i) => ['purchase', 'inventory', 'sold', 'unlisted'].includes(i?.status))
  if (sourceRows.length === 0) return
  const first = sourceRows[0]
  const purchaseGroupId = first?.purchaseDetails?.purchaseGroupId || ''
  const paymentBatch = first?.purchaseDetails?.paymentBatch || ''
  const groupScope = getPurchaseGroupKey(first)

  const allGroupRows = store.items.filter((item) => getPurchaseGroupKey(item) === (groupScope || String(group?.key || '')))
  const rows = allGroupRows.filter((item) => ['purchase', 'inventory', 'sold', 'unlisted'].includes(item?.status))
  if (rows.length === 0) return
  editGroupForm.groupKey = group?.key || ''
  editGroupForm.groupScope = groupScope
  editGroupForm.purchaseGroupId = purchaseGroupId
  editGroupForm.paymentBatch = paymentBatch
  editGroupForm.category = first?.category || purchaseViewCategory.value
  editGroupForm.batch = first?.batch || ''
  editGroupForm.date = first?.purchaseDetails?.date || getBusinessDate()
  editGroupForm.paymentAccount = first?.purchaseDetails?.paymentAccount || '支付宝'
  editGroupForm.discount = first?.purchaseDetails?.discount || ''
  editGroupForm.website = first?.purchaseDetails?.website || ''
  editGroupForm.websiteAccount = first?.purchaseDetails?.websiteAccount || ''
  editGroupForm.note = first?.purchaseDetails?.note || ''
  editGroupForm.totalRMB = Number(first?.purchaseDetails?.totalRMB || 0)
  editGroupForm.items = rows.map((item) => createEditGroupLine(item))
  buildEditGroupItemsBySid()
  showEditGroupModal.value = true
}

function submitEditPurchaseGroup() {
  if (isSubmittingEditGroup.value) return
  const lines = (editGroupForm.items || []).filter((x) => String(x.name || '').trim())
  if (lines.length === 0) return alert('请至少保留一个商品')

  if (!isDomesticEditGroup.value) {
    const invalidCoefficient = lines.find(
      (line) => Number(line.transferCoefficient || 1) <= 0 || Number(line.transferCoefficient || 1) > 10,
    )
    if (invalidCoefficient) return alert('包装系数需在 0~10 之间（含10）')
  }

  isSubmittingEditGroup.value = true
  try {
    const allGroupRows = store.items.filter((item) => isInEditingPurchaseGroup(item))
    const editableRows = allGroupRows.filter(
      (item) => ['purchase', 'inventory', 'sold', 'unlisted'].includes(item?.status),
    )
    const paymentBatchSet = new Set(
      editableRows
        .map((item) => String(item?.purchaseDetails?.paymentBatch || '').trim())
        .filter(Boolean),
    )
    if (paymentBatchSet.size > 1) {
      return alert('该购买组存在多个付款批次，已自动阻止保存。请按付款批次拆分后再编辑。')
    }

    const purchaseRows = editableRows.filter((item) => item?.status === 'purchase')
    const originalById = new Map(editableRows.map((r) => [r.id, r]))
    const repriceAll = purchaseGroupNeedsFullReprice(editableRows, lines, editGroupForm.category, editGroupForm.totalRMB)
    if (repriceAll && lines.some((line) => {
      const previous = originalById.get(line.id)?.purchaseDetails
      return previous && Number(previous.preTransferCost || 0) > 0 && !Number(line.originalPrice || 0)
    })) return alert('本组有商品缺少原始采购价；请先补全原价，再修改会重算全组成本的金额。')

    let coefficientChanged = false
    lines.forEach((line) => {
      if (line.id && line._originalTransferCoefficient !== Number(line.transferCoefficient || 1)) {
        coefficientChanged = true
      }
    })
    if (coefficientChanged) {
      const hasTransferred = lines.some((line) => line.transferStatus === 'completed')
      if (hasTransferred && !confirm('你修改了包装系数，会影响已转运商品的转运费分摊，是否继续？')) {
        return
      }
    }

    const retainedIds = new Set(lines.map((line) => line.id))
    const removedPurchaseRows = purchaseRows.filter((row) => !retainedIds.has(row.id))
    const nextTransferIdSet = getPurchaseGroupTransferIds(lines, originalById, removedPurchaseRows)
    // 必须在 applyLineToItem 覆盖 purchaseDetails 之前抓快照
    const allocationSnapshot = captureTransferAllocationInputs(editableRows)
    const reallocTransferIdSet = getTransfersNeedingReallocation(lines, allocationSnapshot, removedPurchaseRows)

    // 计算字段变更明细（每个商品的变化以 before/after 分组）
    const groupEditChanges = {}
    const changedItemIds = []
    lines.forEach((line) => {
      const src = line.id ? originalById.get(line.id) : null
      if (!src) return
      const pd = src.purchaseDetails || {}
      const label = `${line.sid || line.name}`
      const before = {}
      const after = {}
      const isDomesticCtx = editGroupForm.category === '国内'

      if (src.name !== line.name) { before.名称 = src.name; after.名称 = line.name }
      if (src.brand !== line.brand) { before.品牌 = src.brand; after.品牌 = line.brand }
      if (src.category !== editGroupForm.category) { before.大类 = src.category; after.大类 = editGroupForm.category }
      if (src.batch !== editGroupForm.batch) { before.批次 = src.batch; after.批次 = editGroupForm.batch }
      if (pd.date !== editGroupForm.date) { before.日期 = pd.date; after.日期 = editGroupForm.date }
      if (pd.paymentAccount !== editGroupForm.paymentAccount) { before.支付账户 = pd.paymentAccount; after.支付账户 = editGroupForm.paymentAccount }
      if (pd.discount !== editGroupForm.discount) { before.折扣 = pd.discount; after.折扣 = editGroupForm.discount }
      if (pd.website !== editGroupForm.website) { before.网站 = pd.website; after.网站 = editGroupForm.website }
      if (pd.websiteAccount !== editGroupForm.websiteAccount) { before.网站账号 = pd.websiteAccount; after.网站账号 = editGroupForm.websiteAccount }
      if (pd.note !== editGroupForm.note) { before.备注 = pd.note; after.备注 = editGroupForm.note }
      if (Number(pd.originalPrice || 0) !== Number(line.originalPrice || 0)) { before.原价 = pd.originalPrice; after.原价 = line.originalPrice }
      if (!isDomesticCtx && Number(pd.exchangeRate || 0) !== Number(editGroupRate.value || 0)) { before.汇率 = pd.exchangeRate; after.汇率 = editGroupRate.value }
      if (!isDomesticCtx && Number(pd.domesticShipping || 0) !== Number(line.domesticShipping || 0)) { before.国内运费 = pd.domesticShipping; after.国内运费 = line.domesticShipping }
      if (!isDomesticCtx && Number(pd.fee || 0) !== Number(line.fee || 0)) { before.手续费 = pd.fee; after.手续费 = line.fee }
      if (!isDomesticCtx && Number(pd.transferCoefficient || 1) !== Number(line.transferCoefficient || 1)) { before.包装系数 = pd.transferCoefficient; after.包装系数 = line.transferCoefficient }

      if (Object.keys(before).length > 0) {
        groupEditChanges[label] = { before, after }
        if (line.id) changedItemIds.push(line.id)
      }
    })

    // 回滚快照：字段有变化的商品 + 同转运单里会被重分的其它商品（仍早于任何写入）
    const affectedIds = new Set(changedItemIds)
    store.items.forEach((item) => {
      const transferId = item?.purchaseDetails?.transferId
      if (transferId && reallocTransferIdSet.has(transferId)) affectedIds.add(item.id)
    })
    const groupEditItems = store.items.filter((item) => affectedIds.has(item.id))
    const groupEditSnapshot = captureGroupEditSnapshot(groupEditItems)

    const removedRows = []
    removedPurchaseRows.forEach((row) => {
      const idx = store.items.indexOf(row)
      if (idx < 0) return
      removedRows.push({
        itemId: row.id,
        name: row.name,
        sid: row.sid,
        groupId: String(row.purchaseDetails?.purchaseGroupId || '').trim(),
        deletedItems: [clone(row)],
      })
      store.items.splice(idx, 1)
    })

    const generatedSidByDraftKey = new Map()
    lines.forEach((line) => {
      const src = line.id ? originalById.get(line.id) : null
      if (src) {
        applyLineToItem(line, src, repriceAll)
        synchronizeSameSidLines(line, null, originalById, repriceAll)
      } else {
        const draftKey = String(line.sid || '').trim()
        const isDraftSid = /^temp-/i.test(draftKey)
        const createdItem = addPurchaseItem({
          sid: isDraftSid ? generatedSidByDraftKey.get(draftKey) : draftKey,
          name: line.name,
          brand: line.brand,
          category: editGroupForm.category,
          batch: editGroupForm.batch,
          stock: 1,
          isManual: false,
          isDefect: false,
          isLongTerm: false,
          purchaseDetails: {
            date: editGroupForm.date,
            paymentAccount: editGroupForm.paymentAccount,
            discount: editGroupForm.discount,
            website: editGroupForm.website,
            websiteAccount: editGroupForm.websiteAccount,
            note: editGroupForm.note,
            paymentBatch: purchaseRows[0]?.purchaseDetails?.paymentBatch || editableRows[0]?.purchaseDetails?.paymentBatch || '-',
            purchaseGroupId: editGroupForm.purchaseGroupId,
            totalRMB: Number(editGroupCalculatedTotalRMB.value || 0),
            originalPrice: Number(line.originalPrice || 0),
            exchangeRate: Number(editGroupRate.value || 0),
            domesticShipping: Number(line.domesticShipping || 0),
            fee: Number(line.fee || 0),
            preTransferCost: editGroupForm.category === '国内'
              ? Number(line.originalPrice || 0)
              : calcPreTransferCost(
                  Number(line.originalPrice || 0),
                  Number(editGroupRate.value || 0),
                  Number(line.domesticShipping || 0),
                  Number(line.fee || 0),
                ),
            transferStatus: editGroupForm.category === '国内' ? 'completed' : 'pending',
            transferCoefficient: Number(line.transferCoefficient || 1),
            transferLogisticsCost: 0,
            customsDutyCost: 0,
            transferCost: 0,
            transferSelected: false,
          },
        })
        if (isDraftSid && createdItem?.sid && !generatedSidByDraftKey.has(draftKey)) {
          generatedSidByDraftKey.set(draftKey, createdItem.sid)
        }
      }
    })

    const removedTransfers = []
    nextTransferIdSet.forEach((transferId) => {
      if (!reallocTransferIdSet.has(transferId)) return
      const relatedItems = store.items.filter(
        (item) =>
          item?.purchaseDetails?.transferId === transferId &&
          item?.purchaseDetails?.transferStatus === 'completed',
      )
      if (relatedItems.length === 0) {
        const stillReferenced = store.items.some((item) => item?.purchaseDetails?.transferId === transferId)
        if (!stillReferenced) {
          const removed = removeEmptyTransferRecord(transferId)
          if (removed) removedTransfers.push(removed)
        }
        return
      }
      const transferRecord = store.transfers.find((t) => t?.transferId === transferId)
      if (!transferRecord) return
      allocateTransferFees(relatedItems, transferRecord)
    })

    if (isDomesticEditGroup.value) {
      editGroupForm.totalRMB = editGroupCalculatedTotalRMB.value
    }

    saveToLocalStorage()
    var changedItemCount = Object.keys(groupEditChanges).length
    addOperationLog('purchase_group_edit', '编辑购买组: ' + editGroupForm.purchaseGroupId + (changedItemCount > 0 ? ' ← ' + changedItemCount + '个商品变更' : ''), {
      category: editGroupForm.category,
      batch: editGroupForm.batch,
      purchaseGroupId: editGroupForm.purchaseGroupId,
      count: lines.length,
      changes: groupEditChanges,
      itemIds: changedItemIds,
      itemNames: lines.map((l) => l.name).filter(Boolean),
      transferIds: [...nextTransferIdSet],
      // 回滚快照：商品完整字段、Payton 余额变动、被删空的转运记录
      itemSnapshots: groupEditSnapshot.itemSnapshots,
      paytonDeltas: collectPaytonDeltas(groupEditSnapshot.costBefore, groupEditItems),
      removedTransfers,
    })
    removedRows.forEach((r) => {
      addOperationLog('purchase_delete', '编辑购买组时删除商品: ' + (r.name || r.sid), {
        itemId: r.itemId,
        name: r.name,
        sid: r.sid,
        purchaseGroupId: r.groupId,
        source: 'purchase_group_edit',
        deletedItems: r.deletedItems,
      })
    })
    showEditGroupModal.value = false
  } finally {
    isSubmittingEditGroup.value = false
  }
}

const pendingTransferCount = computed(() =>
  purchaseItems.value.filter(
    (i) =>
      PURCHASE_TABS.includes(i?.category) &&
      (i?.purchaseDetails?.transferStatus || 'pending') === 'pending',
  ).length,
)

const groupedTransferRecords = computed(() => {
  const records = [...(store.transfers || [])].sort(
    (a, b) => new Date(b?.date || 0).getTime() - new Date(a?.date || 0).getTime(),
  )

  const groups = { 日淘: [], 美淘: [] }
  records.forEach((record) => {
    const related = getTransferItems(record)
    const category = related[0]?.category || record?.category || '日淘'
    if (!groups[category]) return
    const batch = related[0]?.batch || record?.batch || '-'
    groups[category].push({
      ...record,
      category,
      batch,
      isInventory: related.length > 0 && related.every((i) => i?.status !== 'purchase'),
    })
  })
  return groups
})

const transferMonthGroups = computed(() => {
  const result = { 日淘: {}, 美淘: {} }
  ;['日淘', '美淘'].forEach((cat) => {
    const list = groupedTransferRecords.value[cat] || []
    const history = list.slice(10)
    history.forEach((record) => {
      const month = (record?.date || '').slice(0, 7) || '未记录月份'
      if (!result[cat][month]) result[cat][month] = []
      result[cat][month].push(record)
    })
  })
  return result
})

const transferItemDetails = computed(() => {
  const idSet = new Set(editTransferForm.itemIds || [])
  const related = store.items.filter((i) => idSet.has(i.id))
  const map = new Map()
  related.forEach((item) => {
    const sid = item?.sid || String(item?.id)
    if (!map.has(sid)) {
      map.set(sid, { sid, name: item?.name || '', qty: 0 })
    }
    map.get(sid).qty += 1
  })
  return Array.from(map.values())
})
const editTransferHasSold = computed(() => store.items.some((item) =>
  editTransferForm.itemIds.includes(item.id) && item.status === 'sold',
))

function editTransferRecord(record) {
  editTransferForm.transferId = record?.transferId || ''
  editTransferForm.date = record?.date || ''
  editTransferForm.logisticsRMB = Number(record?.logisticsRMB ?? record?.totalRMB ?? 0)
  editTransferForm.customsDutyRMB = Number(record?.customsDutyRMB ?? 0)
  editTransferForm.paymentAccount = record?.paymentAccount || '支付宝'
  editTransferForm.itemIds = getTransferItems(record).map((item) => item.id)
  editTransferForm.company = record?.company || ''
  showEditTransferModal.value = true
}

function submitEditTransfer() {
  if (isSubmittingEditTransfer.value) return
  const record = store.transfers.find((r) => r?.transferId === editTransferForm.transferId)
  if (!record) return

  const relatedItems = getTransferItems(record)
  if (relatedItems.length === 0) return alert('未找到关联商品，无法分摊转运费。')
  const invalidCoefficient = relatedItems.find(
    (item) => Number(item?.purchaseDetails?.transferCoefficient || 1) <= 0 || Number(item?.purchaseDetails?.transferCoefficient || 1) > 10,
  )
  if (invalidCoefficient) return alert('存在非法包装系数（需在 0~10 之间），请先编辑购买组修正')

  // 捕获修改前的原始值
  const beforeRecord = {
    date: record.date,
    totalRMB: record.totalRMB,
    logisticsRMB: record.logisticsRMB,
    customsDutyRMB: record.customsDutyRMB,
    paymentAccount: record.paymentAccount,
    company: record.company,
  }

  isSubmittingEditTransfer.value = true
  try {
    record.date = editTransferForm.date
    record.paymentAccount = editTransferForm.paymentAccount
    record.company = editTransferForm.company
    record.itemIds = relatedItems.map((item) => item.id)

    const allocationPayload = editTransferFees(record, editTransferForm, relatedItems)

    saveToLocalStorage()
    const changes = {}
    if (beforeRecord.date !== record.date) changes.日期 = { before: beforeRecord.date, after: record.date }
    if (Number(beforeRecord.totalRMB) !== record.totalRMB) changes.总费用RMB = { before: beforeRecord.totalRMB, after: record.totalRMB }
    if (Number(beforeRecord.logisticsRMB) !== record.logisticsRMB) changes.转运物流 = { before: beforeRecord.logisticsRMB, after: record.logisticsRMB }
    if (Number(beforeRecord.customsDutyRMB) !== record.customsDutyRMB) changes.海关关税 = { before: beforeRecord.customsDutyRMB, after: record.customsDutyRMB }
    if (beforeRecord.paymentAccount !== record.paymentAccount) changes.支付账户 = { before: beforeRecord.paymentAccount, after: record.paymentAccount }
    if (beforeRecord.company !== record.company) changes.转运公司 = { before: beforeRecord.company, after: record.company }
    var changesText = formatChangesSummary(changes)
    addOperationLog('purchase_transfer_edit', '编辑转运: ' + (record.transferBatch || record.transferId) + (changesText ? ' ← ' + changesText : ''), {
      transferId: record.transferId,
      totalRMB: record.totalRMB,
      changes: changes,
      // 回滚时用于还原每件商品的成本与分摊、Payton 余额
      ...allocationPayload,
    })
    showEditTransferModal.value = false
  } finally {
    isSubmittingEditTransfer.value = false
  }
}

function deleteTransferRecord(record) {
  if (!record) return
  if (getTransferItems(record).some((item) => item.status !== 'purchase')) {
    alert('该转运记录关联已入库、已售或已下架商品。请编辑转运费（可改为 0），保留原转运记录。')
    return
  }
  if (!confirm('确定删除此转运记录？商品将回归待转运状态。')) return

  const idSet = new Set(getTransferItems(record).map((item) => item.id))
  const affectedItems = []
  store.items.forEach((item) => {
    if (!idSet.has(item.id)) return
    affectedItems.push({
      itemId: item.id,
      sid: item.sid,
      name: item.name,
      cost: Number(item.cost || 0),
      transferId: item.purchaseDetails?.transferId,
      transferBatch: item.purchaseDetails?.transferBatch,
      transferStatus: item.purchaseDetails?.transferStatus,
      transferCost: Number(item.purchaseDetails?.transferCost || 0),
      transferLogisticsCost: Number(item.purchaseDetails?.transferLogisticsCost || 0),
      customsDutyCost: Number(item.purchaseDetails?.customsDutyCost || 0),
    })
    if (!item.purchaseDetails) item.purchaseDetails = {}
    item.purchaseDetails.transferStatus = 'pending'
    item.purchaseDetails.transferId = undefined
    item.purchaseDetails.transferBatch = undefined
    item.purchaseDetails.transferLogisticsCost = 0
    item.purchaseDetails.customsDutyCost = 0
    item.purchaseDetails.transferCost = 0
    setPurchaseItemCost(item, Number(item.purchaseDetails.preTransferCost || 0))
  })

  const idx = store.transfers.findIndex((r) => r?.transferId === record.transferId)
  if (idx >= 0) store.transfers.splice(idx, 1)

  saveToLocalStorage()
  addOperationLog('purchase_transfer_delete', `删除转运记录: ${record.transferBatch || record.transferId}`, {
    transferId: record.transferId,
    transferBatch: record.transferBatch,
    count: affectedItems.length,
    transfer: clone(record),
    affectedItems,
  })
}

function batchMoveToInventoryByRecord(record) {
  const items = getTransferItems(record).filter((i) => i?.status === 'purchase')
  if (items.length === 0) return
  openInventoryAssignment(
    items,
    { kind: 'batch', itemIds: items.map((item) => item.id), record },
    `转运记录：${record?.transferBatch || record?.transferId || '未命名'}，共 ${items.length} 件待入库商品。`,
  )
}

function openEdit(item) {
  editForm.id = item.id
  editForm.name = item.name
  editForm.brand = item.brand
  editForm.cost = Number(item.cost || 0)
  showEditModal.value = true
}

function submitEdit() {
  const item = store.items.find((x) => x.id === editForm.id)
  if (!item) return

  const before = {
    name: item.name,
    brand: item.brand,
    cost: Number(item.cost || 0),
  }
  const purchaseDetailsBefore = clone(item.purchaseDetails || {})

  item.name = editForm.name
  item.brand = editForm.brand
  editPurchaseItemCost(item, editForm.cost)

  const changes = {}
  ;['name', 'brand', 'cost'].forEach((field) => {
    if (before[field] !== item[field]) {
      changes[field] = {
        before: before[field],
        after: item[field],
      }
    }
  })

  saveToLocalStorage()
  var changesText = formatChangesSummary(changes)
  addOperationLog('purchase_edit', '编辑采购商品: ' + item.name + (changesText ? ' ← ' + changesText : ''), {
    sid: item.sid,
    name: item.name,
    itemId: item.id,
    changedFields: Object.keys(changes),
    changes: changes,
    ...(changes.cost ? { purchaseDetailsBefore } : {}),
  })
  showEditModal.value = false
}

function getTransferItems(transfer) {
  return getTransferItemsForRecord(transfer)
}

onMounted(() => {
  try {
    const collapsedRaw = localStorage.getItem(purchaseCollapseStorageKey)
    if (collapsedRaw) Object.assign(collapsedGroups, JSON.parse(collapsedRaw))

    const purchaseGroupCollapsedRaw = localStorage.getItem(purchaseGroupCollapseStorageKey)
    if (purchaseGroupCollapsedRaw) Object.assign(collapsedPurchaseGroups, JSON.parse(purchaseGroupCollapsedRaw))

    const expandedRaw = localStorage.getItem(purchaseTransferExpandStorageKey)
    if (expandedRaw) Object.assign(expandedTransfers, JSON.parse(expandedRaw))
  } catch (_) {
    // ignore invalid cache
  }
})

watch(
  collapsedGroups,
  (val) => {
    localStorage.setItem(purchaseCollapseStorageKey, JSON.stringify(val))
  },
  { deep: true },
)

watch(
  collapsedPurchaseGroups,
  (val) => {
    localStorage.setItem(purchaseGroupCollapseStorageKey, JSON.stringify(val))
  },
  { deep: true },
)

watch(
  expandedTransfers,
  (val) => {
    localStorage.setItem(purchaseTransferExpandStorageKey, JSON.stringify(val))
  },
  { deep: true },
)

watch(purchaseViewCategory, () => {
  transferCategoryBatch.value = ''
})

</script>

<template>
  <div class="space-y-4 max-w-7xl mx-auto">
    <div class="flex flex-wrap items-center justify-start gap-4 mb-3">
      <div class="flex items-baseline gap-3">
        <h2 class="text-3xl leading-10 font-extrabold">采购管理</h2>
        <span class="text-base text-gray-400 font-light">Procurement Management</span>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <button class="btn btn-primary page-header-action" @click="openAddModal">新建购买</button>
        <button class="btn btn-warning page-header-action" :disabled="!hasPurchaseItems" @click="handleNewTransfer">新建转运</button>
        <button class="btn btn-outline page-header-action" @click="showTransferListModal = true">转运记录</button>
      </div>
    </div>

    <div class="grid grid-cols-3 gap-4">
      <div class="bg-gray-50 p-4 rounded-xl border-l-4 border-yellow-500">
        <div class="text-xs text-gray-500 mb-1">采购中件数</div>
        <div class="text-2xl font-bold text-warning">{{ stats.totalCount }}</div>
      </div>
      <div class="bg-gray-50 p-4 rounded-xl border-l-4 border-blue-500">
        <div class="text-xs text-gray-500 mb-1">采购中金额（含转运费）</div>
        <div class="text-2xl font-bold text-primary">{{ fmtMoney(stats.totalAmount) }}</div>
      </div>
      <div class="bg-gray-50 p-4 rounded-xl border-l-4 border-gray-400">
        <div class="text-xs text-gray-500 mb-1">待转运</div>
        <div class="text-2xl font-bold text-gray-600">{{ pendingTransferCount }}</div>
      </div>
    </div>

    <div class="apple-card p-2 mb-4">
      <div class="flex gap-2">
        <button
          v-for="c in PURCHASE_TABS"
          :key="c"
          class="flex-1 py-3 px-4 rounded-lg font-medium transition flex flex-col"
          :class="
            purchaseViewCategory === c
              ? c === '日淘'
                ? 'bg-yellow-500 text-white'
                : c === '美淘'
                  ? 'bg-blue-500 text-white'
                  : c === '国内'
                    ? 'bg-green-500 text-white'
                    : 'bg-purple-500 text-white'
              : c === '日淘'
                ? 'bg-yellow-100 text-yellow-800 hover:bg-yellow-200'
                : c === '美淘'
                  ? 'bg-blue-100 text-blue-800 hover:bg-blue-200'
                  : c === '国内'
                    ? 'bg-green-100 text-green-800 hover:bg-green-200'
                    : 'bg-purple-100 text-purple-800 hover:bg-purple-200'
          "
          @click="purchaseViewCategory = c"
        >
          <span>{{ c }}<span class="ml-1 text-xs">({{ purchaseCategoryStats[c].count }}件/采购中{{ fmtNum(purchaseCategoryStats[c].purchase) }}/转运中{{ fmtNum(purchaseCategoryStats[c].transfer) }})</span></span>
          <span class="text-xs opacity-80">待转运 {{ c === '国内' ? '- -' : (purchaseCategoryStats[c].pendingCount || 0) }}{{ c === '国内' ? '' : ' 件' }}</span>
        </button>
      </div>
    </div>

    <div class="mb-3 flex flex-wrap items-center gap-2" aria-label="购买组范围">
      <button class="btn btn-xs" :class="purchaseGroupView === 'purchase' ? 'btn-primary' : 'btn-outline'" @click="purchaseGroupView = 'purchase'">采购中</button>
      <button class="btn btn-xs" :class="purchaseGroupView === 'all' ? 'btn-primary' : 'btn-outline'" title="包含采购中、已入库、已售和已下架购买组" @click="purchaseGroupView = 'all'">全部购买组</button>
      <span v-if="purchaseGroupView === 'all'" class="text-xs text-gray-400">已结束批次默认收起；混合批次中的已结束购买组收起</span>
    </div>
    <input v-model="purchaseGroupKeyword" class="apple-input mb-3" type="search" placeholder="搜索购买组、SID 或商品名称" aria-label="搜索购买组" />
    <div v-for="batch in displayedGroupedByBatch" :key="batch.key" class="mb-4">
      <div class="bg-gray-50 border border-gray-200 rounded-lg overflow-hidden">
        <div
          class="bg-gray-200 px-4 py-2 border-b border-gray-200 font-semibold text-gray-800 cursor-pointer flex items-center gap-2"
          @click="toggleBatchGroup(batch)"
        >
          <i :class="isBatchCollapsed(batch) ? 'fa-solid fa-chevron-right' : 'fa-solid fa-chevron-down'" />
          <span class="font-semibold text-gray-800">{{ batch.category }} / {{ batch.batch }}</span>
          <span class="text-xs text-gray-500 font-normal">- {{ batch.count }}件/采购{{ fmtNum(batch.purchase) }}/转运{{ fmtNum(batch.transfer) }}</span>
          <span v-if="purchaseGroupView === 'all'" class="ml-auto flex flex-wrap items-center gap-2 text-[11px] font-medium">
            <span class="rounded-full bg-blue-100 px-2 py-0.5 text-blue-700">采购中 {{ batch.activeCount }} 件</span>
            <span class="rounded-full bg-gray-200 px-2 py-0.5 text-gray-600">已结束 {{ batch.endedCount }} 件</span>
          </span>
        </div>
        <div v-show="!isBatchCollapsed(batch)" class="divide-y divide-gray-100">
          <div v-for="group in batch.purchaseGroups" :key="group.key">
            <div class="p-3 border-b border-gray-100" :class="purchaseGroupView === 'all' && group.activeCount === 0 ? 'bg-gray-100' : 'bg-blue-50/70'">
              <div class="grid grid-cols-12 gap-2 text-sm items-center">
                <div class="col-span-2 flex min-w-0 flex-wrap items-center gap-1.5 font-medium">
                  <span class="truncate">{{ group.date }}</span>
                  <span v-if="group.purchaseGroupId" class="inline-flex shrink-0 rounded-full bg-indigo-100 px-2 py-0.5 text-[10px] font-semibold text-indigo-700" :title="`购买组 ${group.purchaseGroupId}`">{{ group.purchaseGroupId }}</span>
                  <span v-if="purchaseGroupView === 'all'" class="inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[10px] font-bold" :class="group.activeCount > 0 && group.endedCount > 0 ? 'bg-amber-100 text-amber-700' : group.activeCount > 0 ? 'bg-blue-100 text-blue-700' : 'bg-gray-200 text-gray-600'">{{ purchaseGroupStatusText(group) }}</span>
                </div>
                <div class="col-span-3 truncate">{{ group.website || '-' }}<span v-if="group.note" class="text-gray-500 text-xs ml-2">{{ group.note }}</span></div>
                <div class="col-span-2 text-gray-400 text-xs text-right">100{{ group.category === '日淘' ? 'JPY' : group.category === '美淘' ? 'USD' : '' }}={{ group.category === '日淘' || group.category === '美淘' ? fmtNum(group.exchangeRate * 100) + 'RMB' : '' }}</div>
                <div class="col-span-2 text-gray-300 text-xs truncate text-right">{{ group.paymentBatch || '-' }}</div>
                <div class="col-span-2 font-semibold text-gray-700 text-right"><span class="text-xs font-normal">初始购买金额(不含转运)</span> ¥{{ fmtNum(group.totalRMB) }}</div>
                <div class="col-span-1 flex gap-1 justify-end">
                  <button v-if="purchaseGroupView === 'all'" type="button" class="btn btn-outline btn-xs" :aria-expanded="!isPurchaseGroupCollapsed(group)" :aria-label="`${isPurchaseGroupCollapsed(group) ? '展开' : '收起'}${group.date}商品明细`" @click.stop="togglePurchaseGroup(group)">
                    <i :class="isPurchaseGroupCollapsed(group) ? 'fa-solid fa-chevron-right' : 'fa-solid fa-chevron-down'" />
                  </button>
                  <button v-if="purchaseGroupView === 'purchase' && (group.category === '国内' || group.category === '2025JAPAN')" @click="batchMovePurchaseGroup(group)" class="btn btn-success btn-xs" title="入库"><i class="fa-solid fa-box"></i></button>
                  <button @click="openEditPurchaseGroup(group)" class="btn btn-outline btn-xs"><i class="fa-solid fa-pen"></i></button>
                  <button v-if="purchaseGroupView === 'purchase'" @click="deletePurchaseGroup(group)" class="btn btn-danger btn-xs"><i class="fa-solid fa-trash"></i></button>
                </div>
              </div>
            </div>
            <table v-show="!isPurchaseGroupCollapsed(group)" class="w-full table-fixed text-sm">
              <thead>
                <tr class="bg-gray-50 text-xs text-gray-500 border-b border-gray-100">
                  <th class="w-auto text-left font-medium px-3 py-2">名称</th>
                  <th class="w-16 text-center font-medium px-2 py-2">数量</th>
                  <th class="w-24 text-right font-medium px-2 py-2">官网原价</th>
                  <th class="w-20 text-right font-medium px-2 py-2">运费</th>
                  <th class="w-20 text-right font-medium px-2 py-2">手续费</th>
                  <th class="w-16 text-center font-medium px-2 py-2">包装系数</th>
                  <th class="w-24 text-right font-medium px-2 py-2">在途成本</th>
                  <th class="w-20 text-right font-medium px-2 py-2">转运费</th>
                  <th class="w-20 text-right font-medium px-2 py-2">单品成本</th>
                  <th class="w-16 text-center font-medium px-2 py-2">转运</th>
                  <th class="w-14"></th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="item in group.itemsBySid" :key="`${item.sid}-${item.status}`" class="bg-white border-b border-gray-50 last:border-b-0">
                  <td class="font-medium truncate max-w-xs px-3 py-2">
                    {{ item.name }} <span v-if="item.qty > 1" class="text-xs text-gray-400">x{{ item.qty }}</span>
                    <span v-if="purchaseGroupView === 'all'" class="ml-1 inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold" :class="item.status === 'purchase' ? 'bg-blue-100 text-blue-700' : item.status === 'inventory' ? 'bg-emerald-100 text-emerald-700' : 'bg-gray-100 text-gray-600'">{{ purchaseItemStatusText(item.status) }}</span>
                  </td>
                  <td class="text-center px-2 py-2">{{ item.qty }}</td>
                  <td class="text-gray-500 text-right px-2 py-2">{{ item.purchaseDetails?.originalPrice || '-' }}</td>
                  <td class="text-gray-500 text-right px-2 py-2">{{ fmtShipping(item.purchaseDetails?.domesticShipping || 0) }}</td>
                  <td class="text-gray-500 text-right px-2 py-2">{{ item.purchaseDetails?.fee || 0 }}</td>
                  <td class="text-center px-2 py-2">{{ item.purchaseDetails?.transferCoefficient || 1 }}</td>
                  <td class="text-warning text-right px-2 py-2">{{ fmtMoney(item.purchaseDetails?.preTransferCost || 0) }}</td>
                  <td class="text-[#5AC8FA] text-right px-2 py-2">{{ fmtMoney(item.purchaseDetails?.transferCost || 0) }}</td>
                  <td class="text-primary font-bold text-right px-2 py-2">{{ fmtMoney(item.cost) }}</td>
                  <td class="text-center px-2 py-2">
                    <span v-if="item.purchaseDetails?.transferStatus === 'completed'" class="text-gray-400 text-xs" title="转运批次">{{ item.purchaseDetails?.transferBatch }}</span>
                    <span v-else class="text-gray-300 text-sm" title="待转运">○</span>
                  </td>
                  <td></td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
    <div v-if="displayedGroupedByBatch.length === 0" class="apple-card text-center text-gray-400 py-8">暂无匹配的购买组</div>

    <!-- 新建购买弹窗（对齐旧版） -->
    <div v-if="showAddModal" class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 glass-modal">
      <div class="apple-card w-full max-w-6xl relative max-h-[90vh] overflow-y-auto">
        <button class="absolute top-4 right-4 text-gray-400 hover:text-gray-800" @click="showAddModal = false"><i class="fa-solid fa-xmark text-xl" /></button>
        <h3 class="text-xl font-bold mb-6">新建购买 - {{ addForm.category }} {{ addForm.batch }}</h3>

        <div class="grid grid-cols-3 gap-4 mb-4">
          <div>
            <label class="block text-sm mb-1 text-gray-600">批次</label>
            <select v-model="addForm.batch" class="apple-select">
              <option v-for="b in availableBatches" :key="b" :value="b">{{ b }}</option>
            </select>
          </div>
          <div>
            <label class="block text-sm mb-1 text-gray-600">日期</label>
            <input v-model="addForm.date" type="date" class="apple-input" />
          </div>
          <div>
            <label class="block text-sm mb-1 text-gray-600">付款账户</label>
            <select v-model="addForm.paymentAccount" class="apple-select">
              <option>支付宝</option><option>信用卡</option><option>微信</option><option>现金</option>
            </select>
          </div>
        </div>

        <div class="grid grid-cols-3 gap-4 mb-4">
          <div><label class="block text-sm mb-1 text-gray-600">购买优惠</label><input v-model="addForm.discount" class="apple-input" list="discountsList" placeholder="优惠金额或描述" /></div>
          <div><label class="block text-sm mb-1 text-gray-600">采购网站</label><input v-model="addForm.website" class="apple-input" list="websitesList" placeholder="采购网站名称" /></div>
          <div><label class="block text-sm mb-1 text-gray-600">网站账户</label><input v-model="addForm.websiteAccount" class="apple-input" list="websiteAccountsList" placeholder="网站登录账户" /></div>
        </div>

        <div class="mb-4">
          <label class="block text-sm mb-1 text-gray-600">备注</label>
          <input v-model="addForm.note" class="apple-input" placeholder="购买组备注信息" />
        </div>

        <div class="border-t border-gray-200 pt-4 mb-4">
          <div class="flex justify-between items-center mb-2">
            <span class="font-medium">商品明细 <span class="text-xs text-gray-400 font-normal">(日淘/美淘填官网价、运费、手续费；国内填价格)</span></span>
            <button @click="addPurchaseLine" class="text-primary text-sm"><i class="fa-solid fa-plus"></i> 添加商品</button>
          </div>

          <div v-if="addForm.category === '日淘' || addForm.category === '美淘'">
            <div class="grid grid-cols-12 gap-2 mb-1 text-xs text-gray-500 font-medium">
              <div class="col-span-2">品牌</div>
              <div class="col-span-3">颜色/车型</div>
              <div class="col-span-2 text-right">官网原价</div>
              <div class="col-span-1 text-right">运费</div>
              <div class="col-span-1 text-right">手续费</div>
              <div class="col-span-1 text-right">包装系数</div>
              <div class="col-span-1 text-right">数量</div>
              <div class="col-span-1 text-right">操作</div>
            </div>
            <div v-for="(item, idx) in addForm.items" :key="idx" class="mb-2">
              <div class="grid grid-cols-12 gap-2 items-center mb-1">
                <select v-model="item.brand" class="apple-input text-sm col-span-2"><option v-for="b in BRANDS" :key="b">{{ b }}</option></select>
                <input
                  v-model="item.name"
                  type="text"
                  class="apple-input text-sm col-span-3"
                  placeholder="选择品牌后联想输入车辆名称颜色"
                  :list="`itemNamesList-${idx}`"
                />
                <input v-model.number="item.originalPrice" type="number" class="apple-input text-sm text-right col-span-2" :placeholder="addForm.category==='日淘' ? 'JPY' : 'USD'" />
                <input v-model.number="item.domesticShipping" type="number" class="apple-input text-sm text-right col-span-1" placeholder="运费" />
                <input v-model.number="item.fee" type="number" class="apple-input text-sm text-right col-span-1" placeholder="手续费" />
                <datalist :id="`itemNamesList-${idx}`"><option v-for="n in getItemNamesByBrand(item.brand)" :key="n" :value="n" /></datalist>
                <input v-model.number="item.transferCoefficient" type="number" class="apple-input text-sm text-right col-span-1" placeholder="包装系数" />
                <div class="col-span-1 flex items-center justify-end">
                  <input v-model.number="item.qty" type="number" min="1" max="10" class="apple-input text-sm w-full max-w-[88px] text-right" />
                </div>
                <div class="col-span-1 flex items-center justify-end">
                  <button @click="addForm.items.splice(idx, 1)" class="text-danger text-sm"><i class="fa-solid fa-trash"></i></button>
                </div>
              </div>
            </div>
          </div>

          <div v-else>
            <div class="grid grid-cols-12 gap-2 mb-1 text-xs text-gray-500 font-medium">
              <div class="col-span-2">品牌</div>
              <div class="col-span-6">颜色/车型</div>
              <div class="col-span-2 text-right">价格(¥)</div>
              <div class="col-span-2 text-right">数量</div>
            </div>
            <div v-for="(item, idx) in addForm.items" :key="idx" class="mb-2">
              <div class="grid grid-cols-12 gap-2 items-center mb-1">
                <select v-model="item.brand" class="apple-input text-sm col-span-2"><option v-for="b in BRANDS" :key="b">{{ b }}</option></select>
                <input
                  v-model="item.name"
                  type="text"
                  class="apple-input text-sm col-span-6"
                  placeholder="选择品牌后联想输入车辆名称颜色"
                  :list="`itemNamesDomesticList-${idx}`"
                />
                <input v-model.number="item.price" type="number" class="apple-input text-sm text-right col-span-2" placeholder="人民币" />
                <datalist :id="`itemNamesDomesticList-${idx}`"><option v-for="n in getItemNamesByBrand(item.brand)" :key="n" :value="n" /></datalist>
                <div class="col-span-2 flex items-center justify-end gap-2">
                  <input v-model.number="item.qty" type="number" min="1" class="apple-input text-sm w-20 text-right" />
                  <button @click="addForm.items.splice(idx, 1)" class="text-danger text-sm"><i class="fa-solid fa-trash"></i></button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div class="border-t border-gray-200 pt-4">
          <div class="flex items-end gap-4">
            <div v-if="addForm.category === '国内'" class="flex-1">
              <label class="block text-sm mb-1 text-gray-600">总RMB付款</label>
              <div class="apple-input bg-gray-100 text-gray-700 py-2 px-3">¥ {{ fmtNum(calculatedTotalRMB) }}</div>
            </div>
            <div v-else class="flex-1">
              <label class="block text-sm mb-1 text-gray-600">总RMB付款</label>
              <input v-model.number="addForm.totalRMB" type="number" class="apple-input" />
            </div>
            <div class="text-sm text-gray-500 bg-gray-50 px-3 py-2 rounded">共 <span class="font-bold text-gray-700">{{ totalItemsCount }}</span> 件</div>
            <div v-if="addForm.category === '日淘' || addForm.category === '美淘'" class="text-sm text-gray-500">
              Rate: 100 {{ addForm.category === '日淘' ? 'JPY' : 'USD' }} = {{ fmtNum(calculatedRate * 100) }} RMB
            </div>
          </div>
        </div>

        <div class="flex justify-end gap-3 mt-6">
          <button @click="showAddModal = false" class="btn btn-outline">取消</button>
          <button @click="submitAdd" class="btn btn-primary" :disabled="isSubmittingAdd">确认采购</button>
        </div>
        <datalist id="discountsList"><option v-for="d in discountsUsed" :key="d" :value="d" /></datalist>
        <datalist id="websitesList"><option v-for="w in websitesUsed" :key="w" :value="w" /></datalist>
        <datalist id="websiteAccountsList"><option v-for="a in websiteAccountsUsed" :key="a" :value="a" /></datalist>
      </div>
    </div>

    <!-- 新建转运弹窗（对齐旧版） -->
    <div v-if="showTransferModal" class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 glass-modal">
      <div class="apple-card w-full max-w-2xl relative max-h-[90vh] overflow-y-auto px-5 py-5">
        <button @click="showTransferModal = false" class="absolute top-4 right-4 text-gray-400 hover:text-gray-800"><i class="fa-solid fa-xmark text-xl"></i></button>
        <h3 class="text-[22px] leading-7 font-bold mb-4">转运确认</h3>

        <div class="mb-3.5">
          <label class="block text-[12px] leading-4 mb-1.5 text-gray-500">批次筛选</label>
          <select v-model="transferCategoryBatch" class="apple-select h-10 text-[13px] leading-6 rounded-md border-gray-300">
            <option value="">全部批次</option>
            <option v-for="v in transferBatchOptions" :key="v" :value="v">{{ v }}</option>
          </select>
        </div>

        <div class="mb-3.5">
          <div class="flex items-center justify-between mb-2.5">
            <span class="font-medium text-[13px] text-gray-700">待转运商品 <span class="text-gray-400 font-normal">(勾选后参与分摊)</span></span>
            <div class="flex gap-3">
              <button @click="selectAllForTransfer" class="text-[12px] text-primary hover:underline">全选</button>
              <button @click="deselectAllForTransfer" class="text-[12px] text-gray-500 hover:underline">取消</button>
            </div>
          </div>
          <div class="max-h-64 overflow-y-auto border border-gray-200 rounded-md">
            <table class="w-full text-[13px] leading-5">
              <thead class="bg-gray-50 sticky top-0 text-[12px] text-gray-500">
                <tr>
                  <th class="py-2 px-3 w-10 font-medium"></th>
                  <th class="py-2 px-3 text-left font-medium">商品信息</th>
                  <th class="py-2 px-3 text-center font-medium">数量</th>
                  <th class="py-2 px-3 text-right font-medium">官网原价</th>
                  <th class="py-2 px-3 text-right font-medium">在途成本</th>
                  <th class="py-2 px-3 text-right font-medium">包装系数</th>
                </tr>
              </thead>
              <tbody>
                <template v-for="group in groupedTransferItemsByPurchaseGroup" :key="group.key">
                  <tr class="border-t border-gray-200 bg-blue-50/80">
                    <td colspan="6" class="px-3 py-2 text-left">
                      <span class="font-semibold text-[12px] text-blue-900">{{ group.purchaseGroupId ? `购买组 ${group.purchaseGroupId}` : `旧组 ${group.legacyGroupNumber}` }}</span>
                      <span class="ml-2 text-[12px] text-gray-500">采购日期：{{ group.purchaseDate || '未记录' }}</span>
                      <span class="ml-2 text-[11px] text-gray-400">{{ group.itemCount }} 件</span>
                    </td>
                  </tr>
                  <tr v-for="item in group.rows" :key="`${group.key}_${item.key}`" class="border-t border-gray-100">
                    <td class="py-2 px-3 text-center">
                      <input type="checkbox" :checked="item.selected" @change="toggleTransferSelectionBySid(item)" class="w-4 h-4 text-primary rounded">
                    </td>
                    <td class="py-2 px-3">
                      <div class="font-medium text-[13px] text-gray-800">{{ item.name }}</div>
                      <div class="text-[12px] text-gray-400 mt-0.5">{{ item.category }} | {{ item.batch }}<span v-if="item.sid"> | SID {{ item.sid }}</span></div>
                    </td>
                    <td class="py-2 px-3 text-center text-gray-700">{{ item.qty }}</td>
                    <td class="py-2 px-3 text-right text-gray-700">{{ item.originalPrice || '-' }}</td>
                    <td class="py-2 px-3 text-right text-warning font-medium">{{ fmtMoney(item.preTransferCost || 0) }}</td>
                    <td class="py-2 px-3 text-right text-gray-700">{{ item.transferCoefficient || 1 }}</td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
          <div class="mt-2 text-[13px] text-gray-500">
            已选 <span class="font-bold text-primary">{{ selectedTransferItemCount }}</span> 件，
            包装系数合计: <span class="font-bold">{{ totalSelectedCoefficient }}</span>
          </div>
        </div>

        <div class="border-t border-gray-200 pt-3.5 mb-4">
          <div class="grid grid-cols-3 gap-4">
            <div>
              <label class="block text-[12px] mb-1.5 text-gray-600">转运物流 (¥)</label>
              <input type="number" min="0" v-model.number="transferForm.logisticsRMB" class="apple-input h-9 text-[13px]" placeholder="转运物流">
            </div>
            <div>
              <label class="block text-[12px] mb-1.5 text-gray-600">海关关税 (¥)</label>
              <input type="number" min="0" v-model.number="transferForm.customsDutyRMB" class="apple-input h-9 text-[13px]" placeholder="海关关税">
            </div>
            <div>
              <label class="block text-[12px] mb-1.5 text-gray-600">付款账户</label>
              <select v-model="transferForm.paymentAccount" class="apple-select h-10 text-[13px] leading-6"><option>支付宝</option><option>信用卡</option><option>微信</option><option>现金</option></select>
            </div>
            <div>
              <label class="block text-[12px] mb-1.5 text-gray-600">转运公司</label>
              <select v-model="transferForm.company" class="apple-select h-10 text-[13px] leading-6">
                <option value="">未指定</option>
                <option v-for="c in TRANSFER_COMPANIES" :key="c" :value="c">{{ c }}</option>
              </select>
            </div>
          </div>
          <div class="mt-2 text-[12px] leading-5 text-gray-500">
            <div>包装系数：按重量或体积分摊转运费用</div>
            <div>海关关税按官网原价分摊</div>
          </div>
          <div class="mt-2 text-[12px] text-gray-500" v-if="totalSelectedCoefficient > 0">
            转运总费用: {{ fmtMoney(transferFormTotalRMB) }} ¥ · 转运物流 {{ fmtMoney(Number(transferForm.logisticsRMB || 0)) }} 按包装系数合计 {{ totalSelectedCoefficient }} 分摊 · 海关关税 {{ fmtMoney(Number(transferForm.customsDutyRMB || 0)) }} {{ totalSelectedOriginalPrice > 0
              ? `按官网原价合计 ${fmtNum(totalSelectedOriginalPrice)} 分摊`
              : '未填官网原价，改按包装系数分摊' }}
          </div>
        </div>

        <div class="flex justify-end gap-3">
          <button @click="showTransferModal = false" class="btn btn-outline btn-sm">取消</button>
          <button @click="submitTransferBatch" class="btn btn-primary btn-sm" :disabled="selectedItemIds.length === 0 || isSubmittingTransfer">确认转运</button>
        </div>
      </div>
    </div>

    <!-- 转运记录列表弹窗（对齐旧版） -->
    <div v-if="showTransferListModal" class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 glass-modal">
      <div class="apple-card w-full max-w-3xl relative max-h-[90vh] overflow-y-auto">
        <button @click="showTransferListModal = false" class="absolute top-4 right-4 text-gray-400 hover:text-gray-800"><i class="fa-solid fa-xmark text-xl"></i></button>
        <h3 class="text-xl font-bold mb-4">转运记录</h3>

        <div class="flex gap-2 mb-4">
          <button @click="transferListCategory = '日淘'" :class="['flex-1 py-2 px-4 rounded-lg font-medium transition', transferListCategory === '日淘' ? 'bg-yellow-500 text-white' : 'bg-yellow-100 text-yellow-800 hover:bg-yellow-200']">日淘</button>
          <button @click="transferListCategory = '美淘'" :class="['flex-1 py-2 px-4 rounded-lg font-medium transition', transferListCategory === '美淘' ? 'bg-blue-500 text-white' : 'bg-blue-100 text-blue-800 hover:bg-blue-200']">美淘</button>
        </div>

        <div v-if="(groupedTransferRecords[transferListCategory] || []).length === 0" class="text-center text-gray-400 py-8">暂无{{ transferListCategory }}转运记录</div>
        <div v-else class="space-y-3 max-h-[60vh] overflow-y-auto">
          <div v-for="record in (groupedTransferRecords[transferListCategory] || []).slice(0, 10)" :key="record.transferId" :class="['border rounded-lg p-4', record.isInventory ? 'bg-gray-50' : '']">
            <div class="flex justify-between items-start mb-2">
              <div>
                <div class="font-bold">{{ record.transferBatch }}</div>
                <div class="text-sm text-gray-500">{{ record.date }} | {{ record.category }} | {{ record.batch }}{{ record.company ? ' | ' + record.company : '' }}</div>
              </div>
              <div class="text-right">
                <div class="font-bold text-primary">转运费: ¥{{ fmtNum(record.totalRMB) }}</div>
                <div class="text-xs text-gray-400">{{ record.itemIds?.length || 0 }} 件</div>
              </div>
            </div>
            <div class="flex gap-2 mt-2">
              <button v-if="!record.isInventory" @click="batchMoveToInventoryByRecord(record)
                " class="btn btn-success btn-xs">入库</button>
              <span v-else class="text-xs text-gray-400 py-1">已入库</span>
              <button @click="editTransferRecord(record)" class="btn btn-outline btn-xs">编辑</button>
              <button @click="deleteTransferRecord(record)" class="btn btn-danger btn-xs">删除</button>
            </div>
          </div>

          <div v-if="(groupedTransferRecords[transferListCategory] || []).length > 10">
            <div v-if="!transferGroupExpanded[transferListCategory]" @click="transferGroupExpanded[transferListCategory] = true" class="text-center text-primary cursor-pointer py-2 hover:underline">
              展开历史记录 ({{ (groupedTransferRecords[transferListCategory] || []).length - 10 }} 条)
            </div>
            <div v-else>
              <div @click="transferGroupExpanded[transferListCategory] = false" class="text-center text-gray-500 cursor-pointer py-2 hover:underline mb-2">收起历史记录</div>
              <div v-for="(monthRecords, month) in transferMonthGroups[transferListCategory]" :key="month" class="mb-3">
                <div class="font-medium text-sm text-gray-600 bg-gray-50 px-3 py-2 rounded">{{ month }} ({{ monthRecords.length }} 条)</div>
                <div v-for="record in monthRecords" :key="record.transferId" :class="['border rounded-lg p-4 mt-2', record.isInventory ? 'bg-gray-50' : '']">
                  <div class="flex justify-between items-start mb-2">
                    <div>
                      <div class="font-bold">{{ record.transferBatch }}</div>
                      <div class="text-sm text-gray-500">{{ record.date }} | {{ record.category }} | {{ record.batch }}{{ record.company ? ' | ' + record.company : '' }}</div>
                    </div>
                    <div class="text-right">
                      <div class="font-bold text-primary">转运费: ¥{{ fmtNum(record.totalRMB) }}</div>
                      <div class="text-xs text-gray-400">{{ record.itemIds?.length || 0 }} 件</div>
                    </div>
                  </div>
                  <div class="flex gap-2 mt-2">
                    <button v-if="!record.isInventory" @click="batchMoveToInventoryByRecord(record)" class="btn btn-success btn-xs">入库</button>
                    <span v-else class="text-xs text-gray-400 py-1">已入库</span>
                    <button @click="editTransferRecord(record)" class="btn btn-outline btn-xs">编辑</button>
                    <button @click="deleteTransferRecord(record)" class="btn btn-danger btn-xs">删除</button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 编辑转运记录弹窗 -->
    <div v-if="showEditTransferModal" class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 glass-modal">
      <div class="apple-card w-full max-w-md relative">
        <button @click="showEditTransferModal = false" class="absolute top-4 right-4 text-gray-400 hover:text-gray-800"><i class="fa-solid fa-xmark text-xl"></i></button>
        <h3 class="text-xl font-bold mb-6">编辑转运记录</h3>
        <div v-if="editTransferHasSold" class="text-xs text-orange-700 mb-3">关联商品含已售记录；修改转运费将同步更新销售利润。已导出的报税工作簿请重新核对。</div>
        <div class="space-y-4">
          <div><label class="block text-sm mb-1 text-gray-600">转运日期</label><input type="date" v-model="editTransferForm.date" class="apple-input"></div>
          <div><label class="block text-sm mb-1 text-gray-600">转运物流 (¥)</label><input type="number" min="0" v-model.number="editTransferForm.logisticsRMB" class="apple-input"></div>
          <div><label class="block text-sm mb-1 text-gray-600">海关关税 (¥)</label><input type="number" min="0" v-model.number="editTransferForm.customsDutyRMB" class="apple-input"></div>
          <div class="rounded-lg bg-gray-50 px-3 py-2 text-sm text-gray-600">转运总费用：<span class="font-semibold text-gray-800">¥{{ fmtNum(editTransferFormTotalRMB) }}</span></div>
          <div class="text-xs leading-5 text-gray-500">
            <div>包装系数：按重量或体积分摊转运费用</div>
            <div>海关关税按官网原价分摊</div>
          </div>
          <div><label class="block text-sm mb-1 text-gray-600">付款账户</label><select v-model="editTransferForm.paymentAccount" class="apple-select"><option>支付宝</option><option>信用卡</option><option>微信</option><option>现金</option></select></div>
          <div><label class="block text-sm mb-1 text-gray-600">转运公司</label><select v-model="editTransferForm.company" class="apple-select"><option value="">未指定</option><option v-for="c in TRANSFER_COMPANIES" :key="c" :value="c">{{ c }}</option></select></div>
          <div class="bg-gray-50 p-3 rounded-lg">
            <div class="text-sm text-gray-600 mb-2">关联商品 ({{ editTransferForm.itemIds?.length || 0 }} 件):</div>
            <div class="text-xs text-gray-500 space-y-1">
              <div v-for="detail in transferItemDetails" :key="detail.sid" class="flex justify-between">
                <span>{{ detail.name }}</span>
                <span class="font-medium">x{{ detail.qty }}</span>
              </div>
            </div>
          </div>
        </div>
        <div class="mt-6 flex justify-end gap-3">
          <button @click="showEditTransferModal = false" class="btn btn-outline">取消</button>
          <button @click="submitEditTransfer" class="btn btn-primary" :disabled="isSubmittingEditTransfer">保存</button>
        </div>
      </div>
    </div>

    <!-- 编辑弹窗 -->
    <div v-if="showEditGroupModal" class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 glass-modal">
      <div class="apple-card w-full max-w-5xl relative max-h-[90vh] overflow-y-auto">
        <button class="absolute top-4 right-4 text-gray-400 hover:text-gray-800" @click="showEditGroupModal = false"><i class="fa-solid fa-xmark text-xl" /></button>
        <h3 class="text-xl font-bold mb-5">编辑购买组</h3>
        <div v-if="editGroupForm.items.some((item) => item.status === 'sold')" class="text-xs text-orange-700 mb-3">本组含已售商品；修改成本将同步更新销售利润。已导出的报税工作簿请重新核对。</div>

        <div class="grid grid-cols-4 gap-3 mb-4">
          <div><label class="block text-sm mb-1 text-gray-600">大类</label><select v-model="editGroupForm.category" class="apple-select"><option v-for="c in PURCHASE_TABS" :key="c">{{ c }}</option></select></div>
          <div>
            <label class="block text-sm mb-1 text-gray-600">批次</label>
            <select v-model="editGroupForm.batch" class="apple-select">
              <option v-for="b in editAvailableBatches" :key="b" :value="b">{{ b }}</option>
            </select>
          </div>
          <div><label class="block text-sm mb-1 text-gray-600">日期</label><input v-model="editGroupForm.date" type="date" class="apple-input" /></div>
          <div><label class="block text-sm mb-1 text-gray-600">付款账户</label><select v-model="editGroupForm.paymentAccount" class="apple-select"><option>支付宝</option><option>信用卡</option><option>微信</option><option>现金</option></select></div>
        </div>

        <div class="grid grid-cols-3 gap-3 mb-4">
          <div><label class="block text-sm mb-1 text-gray-600">购买优惠</label><input v-model="editGroupForm.discount" class="apple-input" list="editDiscountsList" placeholder="优惠金额或描述" /></div>
          <div><label class="block text-sm mb-1 text-gray-600">采购网站</label><input v-model="editGroupForm.website" class="apple-input" list="editWebsitesList" placeholder="采购网站名称" /></div>
          <div><label class="block text-sm mb-1 text-gray-600">网站账户</label><input v-model="editGroupForm.websiteAccount" class="apple-input" list="editWebsiteAccountsList" placeholder="网站登录账户" /></div>
        </div>

        <div class="mb-4">
          <label class="block text-sm mb-1 text-gray-600">备注</label>
          <input v-model="editGroupForm.note" class="apple-input" placeholder="购买组备注信息" />
        </div>

          <div class="grid grid-cols-2 gap-3 mb-4">
            <div>
              <label class="block text-sm mb-1 text-gray-600">购买组总RMB</label>
              <div v-if="isDomesticEditGroup" class="text-warning font-semibold py-2">¥ {{ fmtNum(editGroupCalculatedTotalRMB) }}</div>
              <input v-else v-model.number="editGroupForm.totalRMB" type="number" class="apple-input" />
            </div>
            <div class="text-sm text-gray-500 flex items-end pb-2" v-if="editGroupForm.category === '日淘' || editGroupForm.category === '美淘'">
              实时汇率：100 {{ editGroupForm.category === '日淘' ? 'JPY' : 'USD' }} = {{ fmtNum(editGroupRate * 100) }} RMB
            </div>
          </div>

          <div class="border-t border-gray-200 pt-4 mb-4">
            <div class="flex justify-between items-center mb-2">
              <span class="font-medium">商品明细</span>
              <button class="text-primary text-sm" @click="addEditGroupLine"><i class="fa-solid fa-plus" /> 添加商品</button>
            </div>

            <div class="space-y-3">
              <div v-for="group in editGroupItemsBySid" :key="group.id" class="border rounded-lg p-3 bg-gray-50">
                <div class="grid grid-cols-12 gap-3 items-center mb-3">
                  <div class="col-span-3">
                    <label class="block text-xs text-gray-500 mb-1">品牌</label>
                    <select
                      v-model="group.items[0].brand"
                      class="apple-input text-sm"
                      @change="syncLineField(group.items[0], 'brand')"
                    ><option v-for="b in BRANDS" :key="b">{{ b }}</option></select>
                  </div>
                  <div class="col-span-8">
                    <label class="block text-xs text-gray-500 mb-1">颜色/车型 <span v-if="group.qty > 1" class="text-gray-400">(x{{ group.qty }})</span></label>
                    <input
                      v-model="group.items[0].name"
                      class="apple-input text-sm"
                      :list="`editItemNamesList-${group.id}`"
                      placeholder="选择品牌后联想输入车辆名称颜色"
                      @input="syncLineField(group.items[0], 'name')"
                    />
                    <datalist :id="`editItemNamesList-${group.id}`"><option v-for="n in getItemNamesByBrand(group.brand)" :key="n" :value="n" /></datalist>
                  </div>
                  <div class="col-span-1 flex justify-end pt-5">
                    <button class="text-danger text-sm" @click="removeEditGroupSid(group.sid)"><i class="fa-solid fa-trash" /></button>
                  </div>
                </div>

                <div :class="isDomesticEditGroup ? 'grid grid-cols-4 gap-3' : 'grid grid-cols-7 gap-3'">
                  <div :class="isDomesticEditGroup ? 'col-span-2' : ''">
                    <label class="block text-xs text-gray-500 mb-1">官网价 ({{ editGroupPriceUnit }})</label>
                    <input
                      v-model.number="group.items[0].originalPrice"
                      type="number"
                      class="apple-input text-sm"
                      @input="syncLineField(group.items[0], 'originalPrice')"
                    />
                  </div>

                  <template v-if="!isDomesticEditGroup">
                    <div>
                      <label class="block text-xs text-gray-500 mb-1">运费</label>
                      <input v-model.number="group.items[0].domesticShipping" type="number" class="apple-input text-sm" @input="syncLineField(group.items[0], 'domesticShipping')" />
                    </div>
                    <div>
                      <label class="block text-xs text-gray-500 mb-1">手续费</label>
                      <input v-model.number="group.items[0].fee" type="number" class="apple-input text-sm" @input="syncLineField(group.items[0], 'fee')" />
                    </div>
                    <div>
                      <label class="block text-xs text-gray-500 mb-1">包装系数</label>
                      <input v-model.number="group.items[0].transferCoefficient" type="number" class="apple-input text-sm" @input="syncLineField(group.items[0], 'transferCoefficient')" />
                    </div>
                    <div>
                      <label class="block text-xs text-gray-500 mb-1">在途成本</label>
                      <div class="h-9 flex items-center text-sm text-warning">{{ fmtMoney(group.items[0].preTransferCost) }}</div>
                    </div>
                  </template>

                  <div>
                    <label class="block text-xs text-gray-500 mb-1">数量</label>
                    <input
                      type="number"
                      class="apple-input text-sm"
                      :min="group.inventoryQty > 0 ? group.inventoryQty : 1"
                      :value="group.qty"
                      @change="updateEditGroupQty(group, $event.target.value)"
                    />
                    <div v-if="group.inventoryQty > 0" class="text-[11px] text-gray-400 mt-1">含已入库、已售或已下架 {{ group.inventoryQty }} 件，最少保留 {{ group.inventoryQty }} 件</div>
                  </div>
                  <div>
                    <label class="block text-xs text-gray-500 mb-1">状态</label>
                    <div class="h-9 flex items-center text-sm" :class="group.items[0].transferStatus === 'completed' ? 'text-blue-600' : 'text-gray-400'">{{ group.items[0].transferStatus === 'completed' ? '已转运' : '待转运' }}</div>
                  </div>
                </div>
              </div>
            </div>
          </div>

        <div class="flex justify-end gap-3">
          <button class="btn btn-outline" @click="showEditGroupModal = false">取消</button>
          <button class="btn btn-primary" @click="submitEditPurchaseGroup" :disabled="isSubmittingEditGroup">保存购买组</button>
        </div>
        <datalist id="editDiscountsList"><option v-for="d in discountsUsed" :key="d" :value="d" /></datalist>
        <datalist id="editWebsitesList"><option v-for="w in websitesUsed" :key="w" :value="w" /></datalist>
        <datalist id="editWebsiteAccountsList"><option v-for="a in websiteAccountsUsed" :key="a" :value="a" /></datalist>
      </div>
    </div>

    <!-- 编辑弹窗 -->
    <div v-if="showEditModal" class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 glass-modal">
      <div class="apple-card w-full max-w-md relative">
        <button class="absolute top-4 right-4 text-gray-400 hover:text-gray-800" @click="showEditModal = false"><i class="fa-solid fa-xmark text-xl" /></button>
        <h3 class="text-xl font-bold mb-6">编辑采购商品</h3>
        <div class="space-y-4">
          <div><label class="block text-sm mb-1 text-gray-600">名称</label><input v-model="editForm.name" class="apple-input" /></div>
          <div><label class="block text-sm mb-1 text-gray-600">品牌</label><select v-model="editForm.brand" class="apple-select"><option v-for="b in BRANDS" :key="b" :value="b">{{ b }}</option></select></div>
          <div><label class="block text-sm mb-1 text-gray-600">成本</label><input v-model.number="editForm.cost" type="number" class="apple-input" /></div>
        </div>
        <div class="mt-6 flex justify-end gap-3">
          <button class="btn btn-outline" @click="showEditModal = false">取消</button>
          <button class="btn btn-primary" @click="submitEdit">保存</button>
        </div>
      </div>
    </div>

    <!-- 统一入库确认与 Owner 分配 -->
    <div
      v-if="showInventoryAssignmentModal"
      class="fixed inset-0 z-[60] flex items-center justify-center p-2 sm:p-4 bg-black/40 glass-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="inventory-assignment-title"
      @keydown.esc.prevent="closeInventoryAssignment"
      @click.self="closeInventoryAssignment"
    >
      <section class="apple-card relative flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden p-0 shadow-2xl">
        <header class="flex shrink-0 items-start justify-between gap-4 border-b border-gray-100 px-4 py-4 sm:px-6">
          <div class="min-w-0">
            <h3 id="inventory-assignment-title" class="text-lg font-bold text-gray-900 sm:text-xl">确认入库 · {{ pendingInventorySummary.count }} 件</h3>
            <p class="mt-1 text-sm leading-5 text-gray-500">{{ pendingInventoryScope }}</p>
          </div>
          <button type="button" class="shrink-0 rounded-full p-2 text-gray-400 hover:bg-gray-100 hover:text-gray-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500" aria-label="关闭入库确认" @click="closeInventoryAssignment">
            <i class="fa-solid fa-xmark text-lg" />
          </button>
        </header>

        <div class="shrink-0 border-b border-gray-100 bg-gray-50/80 px-4 py-3 sm:px-6">
          <div class="flex flex-wrap items-center gap-2">
            <span class="mr-1 text-sm font-medium text-gray-600">批量设置 Owner</span>
            <button
              type="button"
              class="rounded-full border px-4 py-1.5 text-sm font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
              :class="isPendingOwnerUniform('papa') ? 'border-blue-600 bg-blue-600 text-white' : 'border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100'"
              :aria-pressed="isPendingOwnerUniform('papa')"
              @click="updatePendingOwner('all', 'papa')"
            >Papa</button>
            <button
              type="button"
              class="rounded-full border px-4 py-1.5 text-sm font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-500"
              :class="isPendingOwnerUniform('payton') ? 'border-purple-600 bg-purple-600 text-white' : 'border-purple-200 bg-purple-50 text-purple-700 hover:bg-purple-100'"
              :aria-pressed="isPendingOwnerUniform('payton')"
              @click="updatePendingOwner('all', 'payton')"
            >Payton</button>
            <span class="ml-1 text-xs text-gray-400">可再逐件调整</span>
          </div>
        </div>

        <div class="min-h-0 flex-1 overflow-y-auto px-3 py-3 sm:px-6">
          <div class="space-y-2">
            <article v-for="item in pendingInventoryItems" :key="item.id" class="rounded-xl border border-gray-200 bg-white p-3 sm:p-4">
              <div class="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                <div class="min-w-0 flex-1">
                  <div class="truncate text-sm font-semibold text-gray-900 sm:text-base">{{ item.name || '未命名商品' }}</div>
                  <div class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-500">
                    <span class="font-mono">SID {{ item.sid || '缺失' }}</span>
                    <span>单件成本 {{ fmtMoney(item.cost || 0) }}</span>
                    <span v-if="item.category === '国内' || item.category === '2025JAPAN'" class="rounded-full bg-amber-50 px-2 py-0.5 font-medium text-amber-700">国内商品</span>
                  </div>
                </div>

                <div class="flex flex-wrap items-center gap-x-5 gap-y-3">
                  <div>
                    <div class="mb-1 text-[11px] font-medium text-gray-500">Owner</div>
                    <div class="flex items-center gap-1.5" role="group" :aria-label="`${item.name || '商品'} Owner`">
                      <button
                        type="button"
                        class="min-w-16 rounded-full border px-3 py-1 text-xs font-bold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                        :class="pendingAssignmentFor(item.id).owner === 'papa' ? 'border-blue-600 bg-blue-600 text-white' : 'border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100'"
                        :aria-pressed="pendingAssignmentFor(item.id).owner === 'papa'"
                        @click="updatePendingOwner(item.id, 'papa')"
                      >Papa</button>
                      <button
                        type="button"
                        class="min-w-16 rounded-full border px-3 py-1 text-xs font-bold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-500"
                        :class="pendingAssignmentFor(item.id).owner === 'payton' ? 'border-purple-600 bg-purple-600 text-white' : 'border-purple-200 bg-purple-50 text-purple-700 hover:bg-purple-100'"
                        :aria-pressed="pendingAssignmentFor(item.id).owner === 'payton'"
                        @click="updatePendingOwner(item.id, 'payton')"
                      >Payton</button>
                    </div>
                  </div>

                  <div v-if="pendingAssignmentFor(item.id).owner === 'payton'">
                    <div class="mb-1 text-[11px] font-medium text-gray-500">Payton 用途</div>
                    <div class="flex items-center gap-1.5" role="group" :aria-label="`${item.name || '商品'} Payton用途`">
                      <button
                        type="button"
                        class="rounded-full border px-3 py-1 text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-500"
                        :class="!pendingAssignmentFor(item.id).isLongTerm ? 'border-purple-600 bg-purple-600 text-white' : 'border-purple-200 bg-purple-50 text-purple-700 hover:bg-purple-100'"
                        :aria-pressed="!pendingAssignmentFor(item.id).isLongTerm"
                        @click="updatePendingPurpose(item.id, false)"
                      >投资</button>
                      <button
                        type="button"
                        class="rounded-full border px-3 py-1 text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-500"
                        :class="pendingAssignmentFor(item.id).isLongTerm ? 'border-purple-600 bg-purple-600 text-white' : 'border-purple-200 bg-purple-50 text-purple-700 hover:bg-purple-100'"
                        :aria-pressed="pendingAssignmentFor(item.id).isLongTerm"
                        @click="updatePendingPurpose(item.id, true)"
                      >自留</button>
                    </div>
                  </div>
                  <div v-else>
                    <div class="mb-1 text-[11px] font-medium text-gray-500">库存类型</div>
                    <div class="flex items-center gap-1.5" role="group" :aria-label="`${item.name || '商品'} 库存类型`">
                      <button
                        type="button"
                        class="rounded-full border px-3 py-1 text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                        :class="pendingAssignmentFor(item.id).isLongTerm ? 'border-blue-600 bg-blue-600 text-white' : 'border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100'"
                        :aria-pressed="pendingAssignmentFor(item.id).isLongTerm"
                        @click="updatePendingPurpose(item.id, true)"
                      >长线</button>
                      <button
                        type="button"
                        class="rounded-full border px-3 py-1 text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                        :class="!pendingAssignmentFor(item.id).isLongTerm ? 'border-blue-600 bg-blue-600 text-white' : 'border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100'"
                        :aria-pressed="!pendingAssignmentFor(item.id).isLongTerm"
                        @click="updatePendingPurpose(item.id, false)"
                      >短线</button>
                    </div>
                  </div>
                </div>
              </div>
            </article>
          </div>
        </div>

        <footer class="shrink-0 border-t border-gray-100 bg-white px-4 py-4 sm:px-6">
          <div class="grid gap-2 sm:grid-cols-3">
            <div class="rounded-lg bg-gray-50 px-3 py-2">
              <div class="text-xs text-gray-500">入库合计</div>
              <div class="mt-0.5 text-sm font-bold text-gray-900">{{ pendingInventorySummary.count }} 件 · {{ fmtMoney(pendingInventorySummary.totalCost) }}</div>
            </div>
            <div class="rounded-lg bg-purple-50 px-3 py-2">
              <div class="text-xs text-purple-700">Payton 投资账户扣款</div>
              <div class="mt-0.5 text-sm font-bold text-purple-800">{{ fmtMoney(pendingInventorySummary.paytonInvestCost) }}</div>
            </div>
            <div class="rounded-lg bg-indigo-50 px-3 py-2">
              <div class="text-xs text-indigo-700">Payton 自留账户扣款</div>
              <div class="mt-0.5 text-sm font-bold text-indigo-800">{{ fmtMoney(pendingInventorySummary.paytonKeepCost) }}</div>
            </div>
          </div>
          <div class="mt-3 flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
            <p class="text-xs text-gray-500">取消不会修改商品归属或账户余额。</p>
            <div class="flex justify-end gap-2">
              <button type="button" class="btn btn-outline" @click="closeInventoryAssignment">取消</button>
              <button type="button" class="btn btn-primary" @click="confirmInventoryAssignment">确认入库 {{ pendingInventorySummary.count }} 件</button>
            </div>
          </div>
        </footer>
      </section>
    </div>
  </div>
</template>
