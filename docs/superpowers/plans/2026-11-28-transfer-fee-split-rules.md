# 转运费双分摊规则与「包装系数」改名 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 转运物流按包装系数分摊、海关关税按官网原价分摊，并把界面与提示中的“系数”全部改为“包装系数”。

**Architecture:** 计算层保留一个「物流分摊函数」和一个新的「关税分摊函数」；分摊层用一个 `allocateTransferFees(items, record)` 统一汇总该转运单的包装系数合计与官网原价合计并逐件写回，替换新建/编辑/组编辑/删除重算 4 处重复代码。界面只做接线与文案。

**Tech Stack:** Vue 3 `<script setup>`、Vitest、纯函数 `src/utils/calc.js`、本地 store + 操作日志。

**Spec:** `docs/superpowers/specs/2026-11-28-transfer-fee-split-rules-design.md`

## Global Constraints

- 分摊口径：`转运物流 = 物流总额 × 本件包装系数 ÷ 该单包装系数合计`；`海关关税 = 关税总额 × 本件官网原价 ÷ 该单官网原价合计`。
- 兜底：该单官网原价合计 ≤ 0 时，关税改按包装系数分摊（`totalOriginalPrice` 与 `originalPrice` 同时换成系数口径）。
- 单件官网原价为 0、其他件有原价时，该件关税为 0。
- 不新增存储字段，沿用 `logisticsRMB` / `customsDutyRMB` / `transferLogisticsCost` / `customsDutyCost` / `transferCost`。
- 不迁移、不批量重算历史转运记录与历史商品成本。
- 界面文案统一用词：**包装系数**（不得残留“转运系数”“分摊系数”“系数”）。
- 说明文案固定两句：`包装系数：按重量或体积分摊转运费用`、`海关关税按官网原价分摊`。
- 现有 `purchaseDetails.transferCost === transferLogisticsCost + customsDutyCost`，`item.cost === preTransferCost + transferCost` 必须继续成立。

## Review Focus

- **老转运记录缺 `logisticsRMB`**：`normalizeTransferFeeBreakdown` 把旧 `totalRMB` 当物流总额、关税为 0；编辑后总额不得变成 0。
- **官网原价全为 0 的转运单**：关税必须仍被完整分摊（退回包装系数），不得出现商品成本合计小于转运记录总额。
- **官网原价含 0 或负数**：负值按 0 处理，不得产生负关税。
- **只有一件商品且原价为 0**：关税应等于关税总额本身，而不是 0。
- **包装系数为 0 或超范围**：编辑转运时仍应被现有 0~10 校验拦住，提示文案为“包装系数”。

---

### Task 1: 关税分摊纯函数

**Files:**
- Modify: `src/utils/calc.js`（`calcCustomsDutyCost` 已在工作区存在，补文档与测试）
- Test: `src/utils/calc.test.js`

**Interfaces:**
- Consumes: 无
- Produces: `calcCustomsDutyCost(customsDutyRMB: number, originalPrice: number, totalOriginalPrice: number) -> number`；`calcTransferCost(totalRMB: number, coefficient: number, totalCoefficients: number) -> number`（语义收窄为“转运物流”专用）

- [ ] **Step 1: 写失败测试**

在 `src/utils/calc.test.js` 的 import 中加入 `calcCustomsDutyCost`，并新增：

```js
it('calcCustomsDutyCost should allocate by original price', () => {
  expect(calcCustomsDutyCost(100, 10, 100)).toBeCloseTo(10, 6)
  expect(calcCustomsDutyCost(100, 1, 100)).toBeCloseTo(1, 6)
  expect(calcCustomsDutyCost(100, 0, 100)).toBe(0)
})

it('calcCustomsDutyCost should return 0 when total original price is unusable', () => {
  expect(calcCustomsDutyCost(100, 10, 0)).toBe(0)
  expect(calcCustomsDutyCost(100, 10, -5)).toBe(0)
  expect(calcCustomsDutyCost(0, 10, 100)).toBe(0)
})
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run src/utils/calc.test.js`
Expected: FAIL（若 `calcCustomsDutyCost` 尚未导出则为 “is not a function”）

- [ ] **Step 3: 实现并整理注释**

`src/utils/calc.js` 中保留现有函数体，仅把注释改成：

```js
/**
 * 按包装系数（重量或体积）分摊转运物流费：(logisticsRMB × coefficient) / totalCoefficients
 */

/**
 * 按官网原价分摊海关关税：(customsDutyRMB × originalPrice) / totalOriginalPrice
 * 原价合计 <= 0 或关税为 0 时返回 0，由调用方决定兜底口径。
 */
```

并把 `calcItemCost` 注释改为 `单品成本：在途成本 + 转运费（转运物流 + 海关关税）`。

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run src/utils/calc.test.js`
Expected: PASS（全部用例）

- [ ] **Step 5: 提交**

```bash
git add src/utils/calc.js src/utils/calc.test.js
git commit -m "feat: add original-price based customs duty allocator"
```

---

### Task 2: 分摊层改造与统一入口

**Files:**
- Modify: `src/modules/purchase/usePurchase.js`
- Test: `src/modules/purchase/usePurchase.test.js`

**Interfaces:**
- Consumes: `calcTransferCost`、`calcCustomsDutyCost`（Task 1）
- Produces:
  - `splitTransferFee(data, { coefficient, totalCoefficients, originalPrice, totalOriginalPrice }) -> { logisticsCost: number, customsDutyCost: number, transferCost: number }`（参数对象缺省即 `0/1/0/0`）
  - `allocateTransferFees(items, record) -> { totalCoefficients: number, totalOriginalPrice: number }`，副作用：逐件写回 `transferLogisticsCost` / `customsDutyCost` / `transferCost` 并同步 `cost`
  - 删除导出 `splitTransferFeeByCoefficient`

- [ ] **Step 1: 写失败测试**

把 `usePurchase.test.js` 中 `splits transfer totals into logistics and customs duty` 用例的分摊断言替换为：

```js
expect(purchase.splitTransferFee(
  { logisticsRMB: 80, customsDutyRMB: 20 },
  { coefficient: 2, totalCoefficients: 4, originalPrice: 2000, totalOriginalPrice: 4000 },
)).toEqual({ logisticsCost: 40, customsDutyCost: 10, transferCost: 50 })
```

新增两个用例：

```js
it('allocates customs duty by original price ratio, ten to one', () => {
  loadData({ items: [
    { id: 'ten', status: 'purchase', cost: 0, purchaseDetails: { preTransferCost: 0, transferCoefficient: 1, originalPrice: 1000 } },
    { id: 'one', status: 'purchase', cost: 0, purchaseDetails: { preTransferCost: 0, transferCoefficient: 1, originalPrice: 100 } },
  ] })
  purchase.submitTransfer({ transferBatch: 'T-RATIO', logisticsRMB: 20, customsDutyRMB: 110 }, ['ten', 'one'])
  const [ten, one] = store.items
  expect(ten.purchaseDetails).toMatchObject({ transferLogisticsCost: 10, customsDutyCost: 100, transferCost: 110 })
  expect(one.purchaseDetails).toMatchObject({ transferLogisticsCost: 10, customsDutyCost: 10, transferCost: 20 })
})

it('falls back to packaging coefficient when no item has an original price', () => {
  loadData({ items: [
    { id: 'a', status: 'purchase', cost: 0, purchaseDetails: { preTransferCost: 0, transferCoefficient: 1, originalPrice: 0 } },
    { id: 'b', status: 'purchase', cost: 0, purchaseDetails: { preTransferCost: 0, transferCoefficient: 1, originalPrice: 0 } },
  ] })
  purchase.submitTransfer({ transferBatch: 'T-FALLBACK', logisticsRMB: 0, customsDutyRMB: 110 }, ['a', 'b'])
  expect(store.items[0].purchaseDetails.customsDutyCost).toBe(55)
  expect(store.items[1].purchaseDetails.customsDutyCost).toBe(55)
})

it('gives the whole duty to a single zero-price item and ignores negative prices', () => {
  loadData({ items: [
    { id: 'sole', status: 'purchase', cost: 0, purchaseDetails: { preTransferCost: 0, transferCoefficient: 1 } },
  ] })
  purchase.submitTransfer({ transferBatch: 'T-SOLE', logisticsRMB: 0, customsDutyRMB: 30 }, ['sole'])
  expect(store.items[0].purchaseDetails.customsDutyCost).toBe(30)

  loadData({ items: [
    { id: 'neg', status: 'purchase', cost: 0, purchaseDetails: { preTransferCost: 0, transferCoefficient: 1, originalPrice: -50 } },
    { id: 'pos', status: 'purchase', cost: 0, purchaseDetails: { preTransferCost: 0, transferCoefficient: 1, originalPrice: 50 } },
  ] })
  purchase.submitTransfer({ transferBatch: 'T-NEG', logisticsRMB: 0, customsDutyRMB: 40 }, ['neg', 'pos'])
  expect(store.items[0].purchaseDetails.customsDutyCost).toBe(0)
  expect(store.items[1].purchaseDetails.customsDutyCost).toBe(40)
})
```

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run src/modules/purchase/usePurchase.test.js`
Expected: FAIL（`splitTransferFee` 不存在 / 关税仍按系数）

- [ ] **Step 3: 实现分摊函数**

在 `usePurchase.js` 中删除 `splitTransferFeeByCoefficient`，新增：

```js
export function splitTransferFee(data = {}, {
  coefficient = 0,
  totalCoefficients = 1,
  originalPrice = 0,
  totalOriginalPrice = 0,
} = {}) { /* 物流走 calcTransferCost；原价合计 > 0 时关税走 calcCustomsDutyCost(originalPrice, totalOriginalPrice)，否则改用 coefficient / totalCoefficients */ }
```

```js
export function allocateTransferFees(items = [], record = {}) { /* 汇总包装系数合计与官网原价合计 → 逐件 splitTransferFee → 写回三项并 setPurchaseItemCost(item, calcItemCost(preTransferCost, transferCost)) → 返回两个合计 */ }
```

`allocateTransferFees` 的汇总口径：包装系数取 `toNumber(item?.purchaseDetails?.transferCoefficient, 1)`，官网原价取 `Math.max(0, toNumber(item?.purchaseDetails?.originalPrice, 0))`；`totalCoefficients` 为 0 时按 1 传入 `splitTransferFee`。

`recalcTransferItemsByTransferId` 与 `submitTransfer` 内原有的“算合计 + forEach”整段替换为 `allocateTransferFees(sameTransferItems, transfer)` / `allocateTransferFees(selectedItems, transferRecord)`。

- [ ] **Step 4: 运行确认通过**

Run: `npx vitest run src/modules/purchase/usePurchase.test.js`
Expected: PASS（含原有 Payton 余额、删除重算、回滚相关用例）

- [ ] **Step 5: 提交**

```bash
git add src/modules/purchase/usePurchase.js src/modules/purchase/usePurchase.test.js
git commit -m "feat: split logistics by packaging coefficient and duty by original price"
```

---

### Task 3: 采购界面接线、改名与说明文字

**Files:**
- Modify: `src/modules/purchase/PurchaseModule.vue`
- Modify: `src/data/store.js`（`FIELD_LABEL_MAP.transferCoefficient`，工作区已改，核对即可）
- Modify: `src/modules/purchase/purchaseGrouping.js`（`row.originalPrice` 汇总，工作区已加，核对即可）

**Interfaces:**
- Consumes: `allocateTransferFees(items, record)`（Task 2）
- Produces: 无新导出

- [ ] **Step 1: 替换调用点**

import 改为 `allocateTransferFees`（移除 `splitTransferFeeByCoefficient`）。

- 购买组编辑重算（`nextTransferIdSet.forEach` 内）：整段合计 + forEach 换成 `allocateTransferFees(relatedItems, transferRecord)`。
- `submitEditTransfer`：删除 `totalCoefficients` 计算，改为 `allocateTransferFees(relatedItems, record)`。
- 新增计算属性 `totalSelectedOriginalPrice`：对 `filteredTransferItems` 中已勾选商品累加 `Number(item.purchaseDetails?.originalPrice || 0)`。

- [ ] **Step 2: 全文改名**

把下列位置的“系数”改为“包装系数”（含 placeholder）：购买组表头、新建购买明细表头与输入框、“转运系数合计”、“每系数分摊”预览、编辑购买组输入框、三处 `alert`/`confirm` 文案（`包装系数需在 0~10 之间（含10）`、`存在非法包装系数（需在 0~10 之间），请先编辑购买组修正`、`你修改了包装系数，会影响已转运商品的转运费分摊，是否继续？`）、编辑日志 key `before.包装系数 / after.包装系数`。

- [ ] **Step 3: 转运确认表加“官网原价”列**

表头在“数量”与“在途成本”之间插入 `<th ...>官网原价</th>`，行内插入 `<td class="py-2 px-3 text-right text-gray-700">{{ item.originalPrice || '-' }}</td>`，分组表头 `colspan="5"` 改为 `colspan="6"`。

- [ ] **Step 4: 两个弹窗加说明文字**

新建转运弹窗金额区（`grid grid-cols-3` 之后、预览行之前）与编辑转运记录弹窗（两个金额输入之后、总费用前）各插入：

```html
<div class="mt-2 text-[12px] leading-5 text-gray-500">
  <div>包装系数：按重量或体积分摊转运费用</div>
  <div>海关关税按官网原价分摊</div>
</div>
```

- [ ] **Step 5: 预览改为分项口径**

新建转运的预览行替换为：

```html
<div class="mt-2 text-[12px] text-gray-500" v-if="totalSelectedCoefficient > 0">
  转运总费用: {{ fmtMoney(transferFormTotalRMB) }} ¥ · 转运物流 {{ fmtMoney(Number(transferForm.logisticsRMB || 0)) }} 按包装系数合计 {{ totalSelectedCoefficient }} 分摊 · 海关关税 {{ fmtMoney(Number(transferForm.customsDutyRMB || 0)) }} 按官网原价合计 {{ fmtNum(totalSelectedOriginalPrice) }} 分摊
</div>
```

- [ ] **Step 6: 构建校验**

Run: `npm run build`
Expected: 构建成功，无模板编译错误

Run: `npx vitest run`
Expected: 全部 PASS

- [ ] **Step 7: 提交**

```bash
git add src/modules/purchase/PurchaseModule.vue src/data/store.js src/modules/purchase/purchaseGrouping.js
git commit -m "feat: show packaging coefficient notes and original-price duty basis in purchase UI"
```

---

### Task 4: 旧只读页文案核对

**Files:**
- Modify: `public/ysp-remote.html`

**Interfaces:**
- Consumes: 无
- Produces: 无

- [ ] **Step 1: 确认旧页只做展示改名**

`public/ysp-remote.html` 中 `包装系数` 两处（采购列表、待转运列表）已在工作区改好；该页无 `logisticsRMB` / `customsDutyRMB` 逻辑，**不改算法**。

- [ ] **Step 2: 全文残留检查**

Run: `Select-String -Path src/*.js,src/**/*.js,src/**/*.vue,public/ysp-remote.html -Pattern '转运系数|分摊系数'`
Expected: 无输出（“包装系数”以外的“系数”表述已清零；`FIELD_LABEL_MAP` 为“包装系数”）

- [ ] **Step 3: 提交**

```bash
git add public/ysp-remote.html
git commit -m "docs: rename coefficient labels to packaging coefficient in legacy read-only page"
```

---

## 手工验收清单

1. 新建转运：勾选 2 件（包装系数 1:1，官网原价 1000:100），填物流 20、关税 110 → 预览显示两套口径；提交后两件商品 转运物流 10/10、关税 100/10。
2. 编辑转运记录：把关税改成 220，保存 → 关税变为 200/20，商品成本与销售利润同步更新。
3. 编辑购买组修改包装系数 → 确认弹窗文案为“你修改了包装系数…”，保存后同转运单商品物流按新系数重分。
4. 删除转运单中一件商品 → 剩余商品按包装系数与原价各自重分，成本合计不被丢弃。
5. 老记录（无 `logisticsRMB`）打开编辑 → 物流字段为旧 `totalRMB`、关税为 0，直接保存总额不变。
