<script setup>
import { computed, ref } from 'vue'
import GlassModal from '../../components/GlassModal.vue'
import { addOperationLog, FIELD_LABEL_MAP, formatChangesSummary, saveToLocalStorage, state as store } from '../../data/store'
import {
  describeTransferBreakdown,
  getBatchReturnStats,
  getLast3MonthsStats,
  getMonthStats,
  getPurchaseStatus,
  searchItems,
} from './useHomeInsights'
import CashflowMonitor from './CashflowMonitor.vue'
import CarHistoryArchive from './CarHistoryArchive.vue'
import { getPublicExpense } from '../finance/useFinance'
import { buildAlipayBreakdown, calcAlipayBalance } from '../../utils/calc'
import { getPaytonFund } from '../payton-finance/usePaytonFinance'
import { getUnconfirmedSalesTotal } from '../sales/saleAccounting'

const emit = defineEmits(['update-owner'])

const now = computed(() => new Date())

const currentItems = computed(() => store.items.filter((item) => (item?.owner || 'papa') === store.currentOwner))
const papaItems = computed(() => store.items.filter((item) => (item?.owner || 'papa') === 'papa'))
const soldItems = computed(() => currentItems.value.filter((i) => i?.status === 'sold'))
const inventoryItems = computed(() => currentItems.value.filter((i) => i?.status === 'inventory'))

const monthStats = computed(() => getMonthStats(currentItems.value, now.value))
const last3MonthsStats = computed(() => getLast3MonthsStats(currentItems.value, now.value))
const purchaseStats = computed(() => getPurchaseStatus(papaItems.value))

const inventoryValue = computed(() => inventoryItems.value.reduce((s, i) => s + Number(i?.cost || 0), 0))
const inventoryCount = computed(() => inventoryItems.value.length)
const longTermItems = computed(() =>
  inventoryItems.value.filter((i) => i?.status === 'inventory' && i?.isLongTerm === true),
)
const longTermValue = computed(() => longTermItems.value.reduce((s, i) => s + Number(i?.cost || 0), 0))
const longTermCount = computed(() => longTermItems.value.length)

const financeRecords = computed(() => store.financeRecords.filter((record) => (record?.owner || 'papa') === store.currentOwner))
const financePublicExpense = computed(() => store.currentOwner === 'payton' ? 0 : getPublicExpense(financeRecords.value))
const papaPublicExpense = computed(() => getPublicExpense(store.financeRecords.filter((record) => !record?.owner || record.owner === 'papa')))
const papaLoanBalance = computed(() => store.loanRecords.filter((loan) => !loan?.owner || loan.owner === 'papa').reduce((sum, loan) => {
  if (loan?.isRepaid || loan?.repaid) return sum
  return sum + (loan?.type === 'borrow' ? Number(loan?.amount || 0) : -Number(loan?.amount || 0))
}, 0))
const carFundBalance = computed(() => getPaytonFund())
const unconfirmedTotal = computed(() => getUnconfirmedSalesTotal(store.items))

const totalSalesProfit = computed(() =>
  soldItems.value.reduce((s, i) => s + Number(i?.saleDetails?.profit || 0), 0),
)
const totalActualProfit = computed(() => totalSalesProfit.value - financePublicExpense.value)
const soldCost = computed(() => soldItems.value.reduce((s, i) => s + Number(i?.cost || 0), 0))
const totalProfitMargin = computed(() => (soldCost.value > 0 ? totalActualProfit.value / soldCost.value : 0))

const financeLoanBalance = computed(() => store.currentOwner === 'payton'
  ? (store.ownerRegistry.payton?.loans || []).reduce((sum, loan) => sum + (loan?.status === 'active' ? Number(loan.remaining || 0) : 0), 0)
  : store.loanRecords.filter((loan) => !loan?.owner || loan.owner === 'papa').reduce((sum, l) => {
    const repaid = typeof l?.isRepaid === 'boolean' ? l.isRepaid : !!l?.repaid
    if (repaid) return sum
    if (l?.type === 'borrow') return sum + Number(l?.amount || 0)
    if (l?.type === 'lend') return sum - Number(l?.amount || 0)
    return sum
  }, 0))

const actualBalance = computed(() => alipayBalance.value - (store.calc.forwarderBalance || 0) - (store.calc.watchBalance || 0))

const alipayBalance = computed(() => {
  return calcAlipayBalance(
    store.calc.debt,
    papaLoanBalance.value,
    papaItems.value.filter((item) => item.status === 'sold').reduce((sum, item) => sum + Number(item.saleDetails?.profit || 0), 0) - papaPublicExpense.value,
    papaItems.value.filter((item) => item.status === 'inventory').reduce((sum, item) => sum + Number(item.cost || 0), 0),
    unconfirmedTotal.value,
    carFundBalance.value,
    getPurchaseStatus(papaItems.value).totalCost,
  )
})

const alipayBreakdown = computed(() =>
  buildAlipayBreakdown(
    store.calc.debt,
    papaLoanBalance.value,
    papaItems.value.filter((item) => item.status === 'sold').reduce((sum, item) => sum + Number(item.saleDetails?.profit || 0), 0),
    papaPublicExpense.value,
    papaItems.value.filter((item) => item.status === 'inventory').reduce((sum, item) => sum + Number(item.cost || 0), 0),
    unconfirmedTotal.value,
    carFundBalance.value,
    getPurchaseStatus(papaItems.value).totalCost,
  ),
)

const searchKeyword = ref('')
const searchResults = computed(() => searchItems(store.items, searchKeyword.value))
const totalSearchCount = computed(() => searchResults.value.reduce((sum, item) => sum + Number(item?._groupCount || 1), 0))
const mergedGroupCount = computed(() => searchResults.value.length)
const batchReturnStats = computed(() => getBatchReturnStats(store.items))
const paytonPocketBalance = computed(() => Number(store.ownerRegistry.payton?.pocketBalance || 0))
const paytonInvestBalance = computed(() => Number(store.ownerRegistry.payton?.investBalance || 0))
const paytonLoanRemaining = computed(() => (store.ownerRegistry.payton?.loans || []).filter((loan) => loan.status === 'active').reduce((sum, loan) => sum + Number(loan.remaining || 0), 0))
const selectedItem = ref(null)
const showItemDetailModal = ref(false)
const batchStatsCollapsed = ref(true)

const selectedTransfer = computed(() => describeTransferBreakdown(selectedItem.value?.purchaseDetails))

function itemTransfer(row) {
  return describeTransferBreakdown(row?.purchaseDetails)
}

function transferFieldText(value, hasBreakdown) {
  if (!hasBreakdown) return '未拆分'
  return fmtMoney(value)
}

function fmtMoney(v) {
  return Number(v || 0).toFixed(2)
}

function fmtNum(v) {
  return Number(v || 0).toFixed(2)
}

function fmtCurrency(v) {
  const amount = Number(v || 0)
  return `${amount < 0 ? '−' : ''}¥${Math.abs(amount).toFixed(2)}`
}

// 记录修改前的值（在 @focus 时捕捉），用于操作日志回溯
const calcBeforeValues = {}
function onCalcFocus(field) {
  calcBeforeValues[field] = store.calc[field]
}

function persistCalc(field) {
  const before = calcBeforeValues[field] ?? store.calc[field]
  saveToLocalStorage()
  var fieldLabel = FIELD_LABEL_MAP[field] || field
  addOperationLog('calc_update', '更新参数: ' + fieldLabel + ':\xA5' + Number(before || 0).toFixed(0) + '→\xA5' + Number(store.calc[field] || 0).toFixed(0), {
    field: field,
    before: before,
    after: store.calc[field],
  })
}

function returnRateStyle(rate) {
  if (Number(rate) >= 100) return { color: '#16a34a' }
  if (Number(rate) >= 50) return { color: '#9ca3af' }
  return { color: '#d1d5db' }
}

function showItemDetail(item) {
  if (item?._isMerged && Array.isArray(item?._groupItems) && item._groupItems.length > 0) {
    selectedItem.value = {
      ...item._groupItems[0],
      _isMerged: true,
      _groupCount: item._groupCount,
      _groupTotalCost: item._groupTotalCost,
      _groupItems: item._groupItems,
    }
  } else {
    selectedItem.value = item
  }
  showItemDetailModal.value = true
}

function statusText(status) {
  if (status === 'inventory') return '库存'
  if (status === 'sold') return '已售'
  if (status === 'purchase') return '采购中'
  return status || '-'
}
</script>

<template>
  <div class="home-dashboard flex flex-col space-y-3">
    <div class="order-0 flex items-baseline gap-3 mb-3">
      <h2 class="text-3xl leading-10 font-extrabold">数据透视</h2>
      <span class="text-base text-gray-400 font-light">Data Insights</span>
    </div>

    <div class="order-1 apple-card dashboard-panel bg-gradient-to-br from-white to-gray-50 border-blue-100" data-home-order="1">
      <div class="bg-white px-4 py-3 rounded-xl shadow-sm border border-blue-50">
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3 mb-4">
          <div class="rounded-xl border border-blue-200 bg-blue-50 px-4 py-3">
            <div class="flex items-center gap-2 text-sm font-bold text-blue-800"><i class="fa-brands fa-alipay text-blue-500 text-lg" aria-hidden="true"></i><span>应有支付宝余额</span></div>
            <div class="text-3xl md:text-4xl font-extrabold text-blue-700 tracking-tight">{{ fmtCurrency(alipayBalance) }}</div>
          </div>
          <div class="rounded-xl border border-sky-200 bg-sky-50 px-4 py-3">
            <div class="flex items-center gap-2 text-sm font-bold text-sky-800"><i class="fa-brands fa-alipay text-blue-500 text-lg" aria-hidden="true"></i><span>实际支付宝余额</span></div>
            <div class="text-3xl md:text-4xl font-extrabold text-sky-700 tracking-tight">{{ fmtCurrency(actualBalance) }}</div>
            <div class="mt-1 text-[10px] leading-tight text-sky-700/70">较应有余额扣除：转运公司余额 {{ fmtCurrency(store.calc.forwarderBalance) }} · 皮蛋手表账户余额 {{ fmtCurrency(store.calc.watchBalance) }}</div>
          </div>
        </div>
        <div class="grid grid-cols-1 md:grid-cols-3 gap-2">
          <div class="bg-green-50 border border-green-200 rounded-lg p-2.5 grid grid-rows-[auto_1fr_auto]">
            <div class="text-[11px] font-bold text-green-700 mb-1">进 / 资金</div>
            <div><div v-for="x in alipayBreakdown.incoming" :key="x.label" class="flex justify-between text-xs text-gray-600 py-0.5"><span>{{ x.label }}</span><span class="text-green-700">{{ x.value >= 0 ? '+' : '' }}{{ fmtMoney(x.value) }}</span></div></div>
            <div class="flex justify-between text-xs font-bold text-green-700 border-t border-green-200 mt-1 pt-1"><span>小计</span><span>{{ alipayBreakdown.inSubtotal >= 0 ? '+' : '' }}{{ fmtMoney(alipayBreakdown.inSubtotal) }}</span></div>
          </div>
          <div class="bg-orange-50 border border-orange-200 rounded-lg p-2.5 grid grid-rows-[auto_1fr_auto]">
            <div class="text-[11px] font-bold text-orange-700 mb-1">出 / 货·债·基金</div>
            <div><div v-for="x in alipayBreakdown.outgoing" :key="x.label" class="flex justify-between text-xs text-gray-600 py-0.5"><span>{{ x.label }}</span><span class="text-orange-700">{{ fmtMoney(x.value) }}</span></div></div>
            <div class="flex justify-between text-xs font-bold text-orange-700 border-t border-orange-200 mt-1 pt-1"><span>小计</span><span>{{ fmtMoney(alipayBreakdown.outSubtotal) }}</span></div>
          </div>
          <div class="bg-violet-50 border border-violet-200 rounded-lg p-2.5 grid grid-rows-[auto_1fr_auto]">
            <div class="text-[11px] font-bold text-violet-800 mb-1">Payton's基金计算</div>
            <div class="space-y-1 text-xs text-violet-900">
              <div class="flex justify-between"><span>零钱余额</span><span>{{ fmtCurrency(paytonPocketBalance) }}</span></div>
              <div class="flex justify-between"><span>＋ 投资余额</span><span>{{ fmtCurrency(paytonInvestBalance) }}</span></div>
              <div class="flex justify-between"><span>－ 贷款剩余</span><span>{{ fmtCurrency(paytonLoanRemaining) }}</span></div>
            </div>
            <div class="flex justify-between text-xs font-bold text-violet-900 border-t border-violet-200 mt-1 pt-1"><span>＝ Payton's基金</span><span>{{ fmtCurrency(carFundBalance) }}</span></div>
          </div>
        </div>
      </div>
      <div class="grid grid-cols-2 md:grid-cols-5 gap-4 mt-3 px-3 py-2 bg-gray-50 rounded-lg border border-gray-100">
        <div><label class="text-xs text-gray-500">挖财总负债</label><input type="number" v-model.number="store.calc.debt" class="apple-input mt-1" @focus="onCalcFocus('debt')" @change="persistCalc('debt')" /></div>
        <div><label class="text-xs text-gray-500">借贷余额</label><div class="mt-2 text-lg font-bold text-gray-700">{{ fmtMoney(papaLoanBalance) }}</div></div>
        <div><label class="text-xs text-gray-500">公共支出</label><div class="mt-2 text-lg font-bold text-gray-700">{{ fmtMoney(papaPublicExpense) }}</div></div>
        <div><label class="text-xs text-gray-500">未确认交易</label><div class="mt-2 text-lg font-bold text-gray-700">{{ fmtMoney(unconfirmedTotal) }}</div><div class="text-[10px] text-gray-400">自动汇总 Papa 与 Payton</div></div>
        <div><label class="text-xs text-gray-500">Payton's基金</label><div class="mt-2 text-lg font-bold text-gray-600">{{ fmtMoney(carFundBalance) }}</div><div class="text-[10px] text-gray-400 mt-0.5">零钱 {{ fmtMoney(paytonPocketBalance) }} · 投资 {{ fmtMoney(paytonInvestBalance) }} · 贷款 {{ fmtMoney(paytonLoanRemaining) }}</div></div>
      </div>
    </div>

    <div class="order-3 apple-card dashboard-panel" data-home-order="3">
      <h3 class="text-lg font-semibold mb-4 text-gray-800"><i class="fa-solid fa-magnifying-glass text-blue-500 mr-2"></i>商品查询器 <span class="text-xs font-normal text-gray-400">跨 Owner</span></h3>
      <div class="mb-4"><input type="text" v-model="searchKeyword" placeholder="输入SID/名称/品牌搜索（不区分大小写）" class="apple-input" /></div>
      <div v-if="searchResults.length > 0" class="mt-4">
        <div class="text-sm text-gray-500 mb-2">找到 {{ totalSearchCount }} 条记录（合并后 {{ mergedGroupCount }} 组）：</div>
        <div class="space-y-2 max-h-[920px] overflow-y-auto">
          <div v-for="(item, idx) in searchResults" :key="idx" @click="showItemDetail(item)" class="p-3 bg-gray-50 rounded-lg hover:bg-gray-100 cursor-pointer flex justify-between items-center">
            <div>
              <div class="font-medium text-sm">{{ item.name }}</div>
              <div class="text-xs text-gray-500">SID: {{ item.sid }}<template v-if="item._isMerged"> | 数量: x{{ item._groupCount }} | 单件: {{ fmtMoney(item.cost) }} | 合计: {{ fmtMoney(item._groupTotalCost) }}</template><template v-else> | 成本: {{ fmtMoney(item.cost) }}</template></div>
              <div v-if="item._searchMatchTypes?.length" class="mt-1 flex flex-wrap gap-1"><span v-for="tag in item._searchMatchTypes" :key="tag" class="text-[10px] px-2 py-0.5 rounded-full bg-blue-100 text-blue-700">{{ tag }}</span></div>
            </div>
            <div class="flex items-center gap-2">
              <span class="text-xs px-2 py-1 rounded bg-slate-100 text-slate-600">{{ item.owner === 'payton' ? 'Payton' : 'Papa' }}</span>
              <span :class="{'bg-green-100 text-green-700': item.status === 'inventory', 'bg-blue-100 text-blue-700': item.status === 'purchase', 'bg-gray-100 text-gray-600': item.status === 'sold'}" class="text-xs px-2 py-1 rounded">{{ statusText(item.status) }}</span>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div class="order-4 apple-card dashboard-panel" data-home-order="4">
      <h3 class="text-lg font-semibold mb-4 text-gray-800 cursor-pointer select-none" @click="batchStatsCollapsed = !batchStatsCollapsed"><i class="fa-solid fa-chart-line text-blue-500 mr-2"></i>各批次回款统计 <span class="text-xs font-normal text-gray-400">跨 Owner · 已售即计入，不看到账确认</span> <span class="text-xs text-gray-400">{{ batchStatsCollapsed ? '▼' : '▲' }}</span></h3>
      <div class="overflow-x-auto" v-show="!batchStatsCollapsed">
        <table class="apple-table text-sm w-full">
          <thead><tr><th>批次</th><th class="text-right">总成本</th><th class="text-right">净回款</th><th class="text-right">净回款比例</th><th class="text-right">剩余库存货值</th></tr></thead>
          <tbody><template v-for="b in batchReturnStats" :key="b.category + b.batch"><tr v-if="b.isSummary" class="bg-blue-50 font-bold border-t-2 border-blue-200"><td class="text-blue-700">汇总</td><td class="text-right text-blue-700">{{ fmtMoney(b.totalCost) }}</td><td class="text-right text-blue-700">{{ fmtMoney(b.revenue) }}</td><td class="text-right text-blue-700">{{ fmtNum(b.rate) }}%</td><td class="text-right text-gray-400">{{ fmtMoney(b.remainingStockValue) }}</td></tr><tr v-else-if="b.isCategory" class="bg-gray-100 font-bold"><td style="color:#9ca3af">{{ b.category }}</td><td class="text-right" style="color:#9ca3af">{{ fmtMoney(b.totalCost) }}</td><td class="text-right" style="color:#9ca3af">{{ fmtMoney(b.revenue) }}</td><td class="text-right" :style="returnRateStyle(b.rate)">{{ fmtNum(b.rate) }}%</td><td class="text-right text-gray-400">{{ fmtMoney(b.remainingStockValue) }}</td></tr><tr v-else><td class="pl-6" style="color:#9ca3af">{{ b.batch }}</td><td class="text-right" style="color:#9ca3af">{{ fmtMoney(b.totalCost) }}</td><td class="text-right" style="color:#9ca3af">{{ fmtMoney(b.revenue) }}</td><td class="text-right font-medium" :style="returnRateStyle(b.rate)">{{ fmtNum(b.rate) }}%</td><td class="text-right text-gray-400">{{ fmtMoney(b.remainingStockValue) }}</td></tr></template></tbody>
        </table>
      </div>
    </div>

    <section class="order-2 apple-card dashboard-panel bg-white space-y-4" data-home-order="2">
        <div class="flex flex-wrap items-center justify-between gap-3">
        <div><h3 class="text-lg font-bold text-gray-800">Owner 经营数据</h3><p class="text-xs text-gray-400">以下四个模块按所选 Owner 展示</p></div>
        <div class="inline-flex h-9 items-center rounded-xl border border-blue-200 bg-white p-1 shadow-sm" aria-label="选择数据 Owner">
          <button v-for="owner in ['papa', 'payton']" :key="owner" class="h-7 min-w-20 rounded-lg px-3 text-xs font-bold transition" :class="store.currentOwner === owner ? 'bg-blue-600 text-white shadow-sm' : 'text-gray-500 hover:bg-blue-50 hover:text-blue-700'" :aria-pressed="store.currentOwner === owner" @click="emit('update-owner', owner)">{{ owner === 'papa' ? 'Papa' : 'Payton' }}</button>
        </div>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div class="apple-card bg-gray-50">
          <h3 class="text-lg font-semibold mb-4 text-gray-800"><i class="fa-solid fa-calendar-check text-blue-400 mr-2"></i>本月数据</h3>
          <div class="grid grid-cols-2 gap-4"><div class="bg-gray-50 p-4 rounded-xl border-l-4 border-primary"><div class="text-xs text-gray-500 mb-1">月销售额</div><div class="text-2xl font-bold text-gray-800">{{ fmtMoney(monthStats.revenue) }}</div></div><div class="bg-gray-50 p-4 rounded-xl border-l-4 border-warning"><div class="text-xs text-gray-500 mb-1">对应投入成本</div><div class="text-2xl font-bold text-gray-800">{{ fmtMoney(monthStats.cost) }}</div></div></div>
          <div class="mt-4 bg-gray-50 p-4 rounded-xl border-l-4 border-gray-400"><div class="text-xs text-gray-500 mb-1">月利润</div><div class="flex items-baseline gap-3"><span class="text-3xl font-bold" :class="monthStats.profit >= 0 ? 'text-gray-700' : 'text-danger'">{{ fmtMoney(monthStats.profit) }}</span><span class="text-sm text-gray-400">利润率 {{ monthStats.cost > 0 ? fmtNum((monthStats.profit / monthStats.cost) * 100) + '%' : '--' }}</span></div></div>
        </div>
        <div class="apple-card bg-gray-50">
          <h3 class="text-lg font-semibold mb-4 text-gray-800"><i class="fa-solid fa-chart-simple text-blue-400 mr-2"></i>近三个月销售数据</h3>
          <div class="overflow-x-auto"><table class="apple-table text-sm"><thead><tr><th>月份</th><th class="text-right">件数</th><th class="text-right">回款</th><th class="text-right">成本</th><th class="text-right">利润</th><th class="text-right">利润率</th></tr></thead><tbody><tr v-for="m in last3MonthsStats" :key="m.year + '-' + m.month"><td>{{ m.year }}/{{ m.month }}</td><td class="text-right">{{ m.count }}</td><td class="text-right">{{ fmtMoney(m.revenue) }}</td><td class="text-right">{{ fmtMoney(m.cost) }}</td><td class="text-right" :class="m.profit >= 0 ? 'text-gray-700' : 'text-danger'">{{ fmtMoney(m.profit) }}</td><td class="text-right">{{ m.cost > 0 ? fmtNum((m.profit / m.cost) * 100) + '%' : '-' }}</td></tr></tbody></table></div>
        </div>
      </div>

      <div class="apple-card bg-gray-50">
        <div class="flex flex-wrap items-center justify-between gap-4 bg-gradient-to-r from-yellow-100 via-yellow-50 to-orange-50 p-4 rounded-xl border border-yellow-300">
          <div class="flex items-baseline gap-2"><div class="text-4xl md:text-5xl font-extrabold text-warning drop-shadow-sm">{{ fmtMoney(purchaseStats.inProgressAmount) }}</div><div class="text-sm text-yellow-800 font-medium">采购中金额（含转运费）</div></div>
          <div class="flex gap-6"><div class="text-center"><div class="text-3xl font-bold text-warning">{{ purchaseStats.count }}</div><div class="text-xs text-gray-600">采购中(件)</div></div><div class="text-center"><div class="text-3xl font-bold text-gray-700">{{ purchaseStats.pendingCount }}</div><div class="text-xs text-gray-600">待转运(件)</div></div></div>
        </div>
        <div class="mt-3 flex flex-wrap gap-6 text-sm text-gray-500"><div>累计采购: <span class="font-medium text-warning">{{ fmtMoney(purchaseStats.purchaseAmount) }}</span></div><div>累计转运: <span class="font-medium text-[#5AC8FA]">{{ fmtMoney(purchaseStats.transferAmount) }}</span></div></div>
      </div>

      <div class="apple-card bg-gray-50 p-5 md:p-7">
        <div class="grid grid-cols-1 md:grid-cols-3 gap-4 md:gap-6">
          <div class="flex flex-col justify-center text-center p-4 bg-white rounded-lg shadow-sm border border-gray-100 min-h-36"><div class="text-sm text-gray-500 mb-2 font-medium">{{ store.currentOwner === 'payton' ? '自留+投资总货值' : '库存总货值' }}</div><div class="text-4xl md:text-5xl font-extrabold text-primary tracking-tight">{{ fmtMoney(inventoryValue) }}</div><div class="text-base text-gray-400 mt-1">库存 {{ inventoryCount }} 件</div></div>
          <div class="flex flex-col justify-center text-center p-4 bg-white rounded-lg shadow-sm border border-gray-100 min-h-36"><div class="text-sm text-gray-500 mb-2 font-medium">{{ store.currentOwner === 'payton' ? '投资货值' : '上架短线货值' }}</div><div class="text-4xl md:text-5xl font-extrabold text-purple-600 tracking-tight">{{ fmtMoney(inventoryValue - longTermValue) }}</div><div class="text-base text-gray-400 mt-1">库存 {{ inventoryCount - longTermCount }} 件</div></div>
          <div class="flex flex-col justify-center text-center p-4 bg-white rounded-lg shadow-sm border border-gray-100 min-h-36"><div class="text-sm text-gray-500 mb-2 font-medium">总实盈利润</div><div class="text-4xl md:text-5xl font-extrabold tracking-tight" :class="totalActualProfit >= 0 ? 'text-success' : 'text-danger'">{{ fmtMoney(totalActualProfit) }}</div><div class="flex items-center justify-center gap-2 mt-1"><span class="text-base text-gray-400">利润率 {{ fmtNum(totalProfitMargin * 100) }}%</span><span class="text-xs text-gray-400">已扣除公共支出</span></div></div>
        </div>
      </div>

    </section>

    <CashflowMonitor class="order-5" data-home-order="5" @update-owner="emit('update-owner', $event)" />
    <CarHistoryArchive />

    <GlassModal v-model="showItemDetailModal" panel-class="w-full max-w-2xl p-5">
      <div class="mb-4 text-lg font-semibold">商品详情</div>
      <div v-if="selectedItem" class="space-y-3 text-sm">
        <div class="grid grid-cols-2 gap-4">
          <div><span class="text-gray-500">SID：</span>{{ selectedItem.sid || '-' }}</div>
          <div><span class="text-gray-500">Owner：</span>{{ selectedItem.owner === 'payton' ? 'Payton' : 'Papa' }}</div>
          <div><span class="text-gray-500">名称：</span>{{ selectedItem.name || '-' }}</div>
          <div><span class="text-gray-500">品牌：</span>{{ selectedItem.brand || '-' }}</div>
          <div><span class="text-gray-500">大类/批次：</span>{{ selectedItem.category || '-' }} / {{ selectedItem.batch || '-' }}</div>
          <div><span class="text-gray-500">状态：</span>{{ statusText(selectedItem.status) }}</div>
          <div><span class="text-gray-500">成本：</span><span class="font-medium text-warning">{{ fmtMoney(selectedItem.cost) }}</span></div>
        </div>

        <div v-if="selectedItem._isMerged" class="bg-indigo-50 p-3 rounded-lg border border-indigo-100">
          <div class="font-medium text-indigo-700 mb-2">合并组信息</div>
          <div class="text-xs text-gray-600 mb-2">当前展示为合并记录：共 {{ selectedItem._groupCount }} 条，合计成本 {{ fmtMoney(selectedItem._groupTotalCost) }}</div>
          <div class="max-h-40 overflow-y-auto border border-indigo-100 rounded bg-white">
            <div v-for="(gi, gidx) in selectedItem._groupItems" :key="gi.id || gidx" class="px-3 py-2 border-b last:border-b-0 text-xs text-gray-600">
              #{{ gidx + 1 }} | ID: {{ gi.id }} | 成本: {{ fmtMoney(gi.cost) }} |
              关税: {{ transferFieldText(itemTransfer(gi).duty, itemTransfer(gi).hasBreakdown) }} |
              物流: {{ itemTransfer(gi).hasBreakdown ? fmtMoney(itemTransfer(gi).logistics) : '—' }} |
              转运批次: {{ gi.purchaseDetails?.transferBatch || '-' }}
            </div>
          </div>
        </div>

        <div v-if="selectedItem.purchaseDetails && (selectedItem.purchaseDetails.date || selectedItem.purchaseDetails.website || selectedItem.purchaseDetails.originalPrice || selectedItem.purchaseDetails.transferLogisticsCost != null || selectedItem.purchaseDetails.customsDutyCost != null || selectedItem.purchaseDetails.transferCost)" class="bg-blue-50 p-3 rounded-lg border border-blue-100">
          <div class="font-medium text-blue-700 mb-2">采购信息</div>
          <div class="grid grid-cols-2 md:grid-cols-3 gap-2 text-xs">
            <div v-if="selectedItem.purchaseDetails.date"><span class="text-gray-500">采购日期：</span>{{ selectedItem.purchaseDetails.date }}</div>
            <div v-if="selectedItem.purchaseDetails.website"><span class="text-gray-500">官网：</span>{{ selectedItem.purchaseDetails.website }}</div>
            <div v-if="selectedItem.purchaseDetails.websiteAccount"><span class="text-gray-500">官网账号：</span>{{ selectedItem.purchaseDetails.websiteAccount }}</div>
            <div v-if="selectedItem.purchaseDetails.originalPrice"><span class="text-gray-500">官网原价：</span>{{ fmtMoney(selectedItem.purchaseDetails.originalPrice) }}</div>
            <div v-if="selectedItem.purchaseDetails.domesticShipping"><span class="text-gray-500">国内运费：</span>{{ fmtMoney(selectedItem.purchaseDetails.domesticShipping) }}</div>
            <div v-if="selectedItem.purchaseDetails.fee"><span class="text-gray-500">手续费：</span>{{ fmtMoney(selectedItem.purchaseDetails.fee) }}</div>
            <div v-if="selectedItem.purchaseDetails.exchangeRate"><span class="text-gray-500">汇率：</span>{{ Number(selectedItem.purchaseDetails.exchangeRate).toFixed(4) }}</div>
            <div v-if="selectedItem.purchaseDetails.preTransferCost"><span class="text-gray-500">转运前成本：</span>{{ fmtMoney(selectedItem.purchaseDetails.preTransferCost) }}</div>
            <template v-if="selectedTransfer.hasTransfer">
              <div><span class="text-gray-500">转运物流：</span>{{ selectedTransfer.hasBreakdown ? fmtMoney(selectedTransfer.logistics) : '—' }}</div>
              <div><span class="text-gray-500">海关关税：</span><span class="font-medium text-blue-800">{{ transferFieldText(selectedTransfer.duty, selectedTransfer.hasBreakdown) }}</span></div>
              <div><span class="text-gray-500">转运费合计：</span>{{ fmtMoney(selectedTransfer.total) }}</div>
            </template>
            <div v-if="selectedItem.purchaseDetails.transferBatch"><span class="text-gray-500">转运批次：</span>{{ selectedItem.purchaseDetails.transferBatch }}</div>
            <div v-if="selectedItem.purchaseDetails.totalRMB" class="col-span-full"><span class="text-gray-500">总人民币：</span><span class="font-bold text-orange-600">{{ fmtMoney(selectedItem.purchaseDetails.totalRMB) }}</span></div>
            <div v-if="selectedItem.purchaseDetails.paymentAccount"><span class="text-gray-500">付款账号：</span>{{ selectedItem.purchaseDetails.paymentAccount }}</div>
            <div v-if="selectedItem.purchaseDetails.paymentBatch"><span class="text-gray-500">付款批次：</span>{{ selectedItem.purchaseDetails.paymentBatch }}</div>
          </div>
        </div>

        <div v-if="selectedItem.saleDetails" class="bg-green-50 p-3 rounded-lg border border-green-100">
          <div class="font-medium text-green-700 mb-2">销售信息</div>
          <div class="grid grid-cols-2 md:grid-cols-4 gap-2 text-xs">
            <div><span class="text-gray-500">销售日期：</span>{{ selectedItem.saleDetails.date || '-' }}</div>
            <div><span class="text-gray-500">售价：</span>{{ fmtMoney(selectedItem.saleDetails.price) }}</div>
            <div><span class="text-gray-500">运费：</span>{{ fmtMoney(selectedItem.saleDetails.express || 0) }}</div>
            <div><span class="text-gray-500">利润：</span><span :class="Number(selectedItem.saleDetails.profit) >= 0 ? 'text-green-600' : 'text-red-600'">{{ fmtMoney(selectedItem.saleDetails.profit) }}</span></div>
          </div>
        </div>
      </div>
      <div class="mt-4 flex justify-end">
        <button class="btn btn-outline" @click="showItemDetailModal = false">关闭</button>
      </div>
    </GlassModal>
  </div>
</template>

<style scoped>
.home-dashboard > .dashboard-panel {
  padding-block: 1rem;
}
</style>
