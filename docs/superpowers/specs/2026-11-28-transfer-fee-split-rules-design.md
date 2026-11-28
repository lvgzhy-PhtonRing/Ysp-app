# 转运费双分摊规则与「包装系数」改名设计

## 目标

转运费的两个分项采用两套不同的分摊口径：

| 分项 | 分摊依据 | 公式 |
|---|---|---|
| 转运物流 | 包装系数（重量或体积） | `转运物流总额 × 本商品包装系数 ÷ 该转运单包装系数合计` |
| 海关关税 | 官网原价 | `海关关税总额 × 本商品官网原价 ÷ 该转运单官网原价合计` |

即 10 美元的商品分摊的关税必须是 1 美元商品的十倍，与包装系数无关；同时把界面与提示文案里所有“系数”统一改为“包装系数”。

## 现状与边界

- 转运记录已拆分 `logisticsRMB` / `customsDutyRMB`，商品侧有 `transferLogisticsCost` / `customsDutyCost`，二者之和写入 `transferCost`，再由 `transferCost + preTransferCost` 得到商品 `cost`。
- 现状 `splitTransferFeeByCoefficient` 对两个分项**都**用包装系数分摊，需改为分别计算。
- 分摊在 4 处发生：新建转运、编辑转运记录、编辑购买组后的重算、删除商品后的重算。4 处目前各自重算“系数合计”再循环，逻辑重复。
- 商品级 `purchaseDetails.originalPrice` 为官网原价（JPY/USD），国内商品无转运流程。
- 历史数据不迁移、不批量重算：旧转运记录的 `customsDutyRMB` 本来就是 0，按新规则重算结果不变；本次不改变既有成本。

## 方案

### 计算层（`src/utils/calc.js`）

- `calcTransferCost(totalRMB, coefficient, totalCoefficients)` 保留，仅用于转运物流。
- `calcCustomsDutyCost(customsDutyRMB, originalPrice, totalOriginalPrice)` 新增，用于海关关税。
- `calcItemCost(preTransferCost, transferCost)` 注释更新为“在途成本 + 转运费（物流 + 关税）”。

### 分摊层（`src/modules/purchase/usePurchase.js`）

- 用 `splitTransferFee(data, { coefficient, totalCoefficients, originalPrice, totalOriginalPrice })` 取代 `splitTransferFeeByCoefficient`，一次返回 `{ logisticsCost, customsDutyCost, transferCost }`。
- 新增 `allocateTransferFees(items, record)`：内部汇总该批商品的包装系数合计与官网原价合计，逐件写回三项明细并同步 `cost`，供 4 处调用点复用；同时返回汇总值供界面预览。
- **兜底规则（我方决定）**：若该转运单官网原价合计 ≤ 0，关税改按包装系数分摊，避免关税总额被整单丢弃。单件原价为 0 而其他商品有原价时，该件关税仍为 0（符合按原价比例的含义）。

### 界面（`src/modules/purchase/PurchaseModule.vue`）

1. 改名：表头“系数”、新建/编辑购买组的“系数”输入与 placeholder、“转运系数合计”、“转运系数需在 0~10 之间”、“你修改了转运系数…”、编辑日志 key“转运系数”，全部改为“包装系数”。
2. 新建转运弹窗：
   - 待转运表新增“官网原价”列（用 `groupPendingTransferItems` 已汇总的 `row.originalPrice`）。
   - 金额输入区下方加说明：`包装系数：按重量或体积分摊转运费用` / `海关关税按官网原价分摊`。
   - 预览改为分项口径：`转运物流 ¥a（包装系数合计 N）· 海关关税 ¥b（官网原价合计 M）`。
3. 编辑转运记录弹窗：在两个金额输入下方加同样两行说明，保留已售商品风险提示。

### 数据字段与兼容

- 不新增存储字段，沿用 `logisticsRMB` / `customsDutyRMB` / `transferLogisticsCost` / `customsDutyCost` / `transferCost`。
- `FIELD_LABEL_MAP.transferCoefficient` 由“分摊系数”改为“包装系数”；日志回放对 `purchase_group_edit` 为 no-op，改名不影响回滚。
- `public/ysp-remote.html` 为旧版只读页，仅同步展示文案，不改算法。

## 测试范围

- `calc`: `calcCustomsDutyCost` 的 10:1 比例与零合计兜底分支。
- `usePurchase`: 同一转运单内原价 10 : 1 时关税 10 : 1；包装系数 1 : 1 时物流均分；两项之和等于 `transferCost`，且商品成本同步。
- 现有采购/转运/回滚/数据保护测试保持通过（`splitTransferFeeByCoefficient` 改名的用例需同步更新）。

## 非目标

- 不迁移历史转运记录与历史商品成本。
- 不引入“重量/体积”真实数据字段，包装系数仍是人工填写的单一比例值。
