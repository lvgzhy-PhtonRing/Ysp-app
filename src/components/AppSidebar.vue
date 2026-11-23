<script setup>
import { onBeforeUnmount, onMounted, ref } from 'vue'

const props = defineProps({
  tabs: {
    type: Array,
    default: () => [],
  },
  currentTab: {
    type: String,
    required: true,
  },
  currentOwner: {
    type: String,
    default: 'papa',
  },
  version: {
    type: String,
    default: '',
  },
  cloudUnhealthy: {
    type: Boolean,
    default: false,
  },
  taxReminderCount: {
    type: Number,
    default: 0,
  },
})

const emit = defineEmits(['select', 'import', 'export', 'tax-export', 'cloud', 'logs', 'help', 'reminders'])

const dataOpsOpen = ref(false)
const currentDateTime = ref(formatDateTime())
let clockTimer

function formatDateTime() {
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date())
}

onMounted(() => {
  clockTimer = window.setInterval(() => { currentDateTime.value = formatDateTime() }, 60_000)
})

onBeforeUnmount(() => window.clearInterval(clockTimer))

function toggleDataOps() {
  dataOpsOpen.value = !dataOpsOpen.value
}

// 分组配置
const tabGroups = [
  { name: '数据', tabs: ['home', 'finance', 'payton-finance'] },
  { name: '库存', tabs: ['inventory', 'aging', 'market-price'] },
  { name: '销售', tabs: ['sales', 'sales-analysis'] },
  { name: '采购', tabs: ['purchase', 'rushcar'] },
]

const iconMap = {
  home: 'fa-solid fa-chart-pie',
  inventory: 'fa-solid fa-boxes-stacked',
  aging: 'fa-solid fa-hourglass-half',
  'market-price': 'fa-solid fa-chart-line',
  sales: 'fa-solid fa-cash-register',
  'sales-analysis': 'fa-solid fa-chart-column',
  purchase: 'fa-solid fa-truck',
  rushcar: 'fa-solid fa-car-side',
  finance: 'fa-solid fa-wallet',
  'payton-finance': 'fa-solid fa-coins',
}

function isTabDisabled(tab) {
  return Boolean(tab?.disabled)
}

function getTabStyle(tab, currentTab) {
  if (isTabDisabled(tab)) {
    return 'color:#9ca3af;background:#f8fafc;cursor:not-allowed;'
  }
  if (currentTab === tab.id) return 'background:#eff6ff;color:#0066cc;'
  return 'color:#4b5563;'
}

function handleSelect(tab) {
  if (isTabDisabled(tab)) return
  emit('select', tab.id)
}

function getGroupTabs(group) {
  return props.tabs.filter(t => group.tabs.includes(t.id) &&
    (t.id !== 'payton-finance' || props.currentOwner === 'payton') &&
    (t.id !== 'finance' || props.currentOwner === 'papa'))
}
</script>

<template>
  <aside class="z-10 flex h-screen w-56 shrink-0 flex-col border-r border-gray-200 bg-white relative">
    <div class="flex-1">
      <div class="h-20 border-b border-gray-100 px-5 py-4">
        <div class="font-bold text-xl tracking-wide text-gray-800">PhotonRing在哪</div>
        <div class="mt-1 text-[11px] text-gray-400">v{{ version }}</div>
      </div>

      <nav class="space-y-4 p-4">
        <div v-for="(group, idx) in tabGroups" :key="group.name" class="mb-6">
          <div class="flex gap-3">
            <!-- 分组色块 -->
            <div class="w-1 self-stretch bg-gray-200 rounded-full"></div>
            <!-- 组内 tabs -->
            <div class="flex-1 space-y-1">
              <template v-for="tab in getGroupTabs(group)" :key="tab.id">
                <button
                  class="w-full text-left px-4 py-3 rounded-xl transition-all text-base font-bold flex items-center gap-3"
                  :style="getTabStyle(tab, currentTab)"
                  :disabled="isTabDisabled(tab)"
                  @click="handleSelect(tab)"
                >
                  <i :class="(iconMap[tab.id] || 'fa-solid fa-circle') + ' w-5 text-center'" />
                  {{ tab.name }}
                </button>
                <a
                  v-if="tab.id === 'rushcar'"
                  href="https://lvgzhy-phthonring.github.io/goofish-board/"
                  target="_blank"
                  rel="noopener"
                  class="w-full text-left px-4 py-3 rounded-xl transition-all text-base font-bold flex items-center gap-3 text-gray-600 hover:bg-gray-50"
                >
                  <i class="fa-solid fa-store w-5 text-center" />
                  店铺管理
                  <i class="fa-solid fa-arrow-up-right-from-square ml-auto text-[10px] text-gray-300" />
                </a>
              </template>
            </div>
          </div>
        </div>
      </nav>
    </div>

    <div class="border-t border-gray-100 p-4 space-y-2">
      <div role="group" aria-label="税务申报" class="space-y-1">
        <button
          class="flex w-full items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-left text-sm font-semibold text-amber-800 hover:bg-amber-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500"
          @click="emit('reminders')"
        >
          <i class="fa-solid fa-bell" />
          <span class="flex-1">税务申报</span>
          <span v-if="taxReminderCount" class="min-w-6 rounded-full bg-red-600 px-1.5 py-0.5 text-center text-xs font-bold text-white">{{ taxReminderCount }}</span>
        </button>
        <button
          class="w-full rounded-lg px-4 py-2 text-left text-sm text-gray-600 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500"
          @click="emit('tax-export')"
        >
          <i class="fa-solid fa-file-excel mr-2" />报税导出
        </button>
      </div>
      <button
        class="w-full text-left px-4 py-2 text-sm text-gray-600 hover:bg-gray-50 rounded-lg cursor-pointer flex items-center gap-2"
        :aria-expanded="dataOpsOpen"
        @click="toggleDataOps"
      >
        <i class="fa-solid fa-database" />
        <span>数据操作</span>
        <i :class="dataOpsOpen ? 'fa-solid fa-chevron-up' : 'fa-solid fa-chevron-down'" class="text-xs text-gray-400" />
      </button>
      <div v-show="dataOpsOpen" data-menu="data-operations" class="space-y-1 ml-3 pl-3 border-l border-gray-200">
        <button
          class="w-full text-left px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-50 rounded-lg cursor-pointer"
          @click="dataOpsOpen = false; emit('import')"
        >
          <i class="fa-solid fa-upload mr-2" />导入数据
        </button>
        <button
          class="w-full text-left px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-50 rounded-lg cursor-pointer"
          @click="dataOpsOpen = false; emit('export')"
        >
          <i class="fa-solid fa-download mr-2" />导出备份
        </button>
        <button
          class="w-full text-left px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-50 rounded-lg cursor-pointer flex items-center"
          @click="dataOpsOpen = false; emit('cloud')"
        >
          <i class="fa-solid fa-cloud mr-2" />云端同步
          <i v-if="cloudUnhealthy" class="fa-solid fa-circle ml-auto text-amber-400 text-[8px] animate-pulse" title="云端未连接" />
        </button>
        <button
          class="w-full text-left px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-50 rounded-lg cursor-pointer"
          @click="emit('help')"
        >
          <i class="fa-solid fa-circle-question mr-2" />数据说明
        </button>
      </div>
      <button
        class="w-full text-left px-4 py-2 text-sm text-gray-500 hover:bg-gray-50 rounded-lg"
        @click="emit('logs')"
      >
        <i class="fa-solid fa-clock-rotate-left mr-2" />操作日志
      </button>
      <time class="block px-1 pt-1 text-left text-[11px] text-gray-400">{{ currentDateTime }}</time>
    </div>
  </aside>
</template>
