// 所有业务计算函数（纯函数，不依赖外部状态）

/**
 * 采购预成本：(originalPrice + domesticShipping + fee) × exchangeRate
 * 注：exchangeRate 为分摊比例（totalRMB / 各行原价运费费之和），故各行合计等于 totalRMB
 */
export function calcPreTransferCost(originalPrice, exchangeRate, domesticShipping, fee) {
  const price = Number(originalPrice)
  const rate = Number(exchangeRate)
  const shipping = Number(domesticShipping)
  const handling = Number(fee)
  if (!Number.isFinite(price) || !Number.isFinite(rate)) return 0
  return (price + shipping + handling) * rate
}

/**
 * 按包装系数（重量或体积）分摊转运物流费：(logisticsRMB × coefficient) / totalCoefficients
 */
export function calcTransferCost(totalRMB, coefficient, totalCoefficients) {
  return (Number(totalRMB) * Number(coefficient)) / Number(totalCoefficients)
}

/**
 * 按官网原价分摊海关关税：(customsDutyRMB × originalPrice) / totalOriginalPrice
 * 原价合计 <= 0 或关税为 0 时返回 0，由调用方决定兜底口径。
 */
export function calcCustomsDutyCost(customsDutyRMB, originalPrice, totalOriginalPrice) {
  const total = Number(totalOriginalPrice)
  if (!Number.isFinite(total) || total <= 0) return 0
  const duty = Number(customsDutyRMB)
  const price = Math.max(0, Number(originalPrice) || 0)
  if (!Number.isFinite(duty) || duty === 0) return 0
  return (duty * price) / total
}

/**
 * 单品成本：在途成本 + 转运费（转运物流 + 海关关税）
 */
export function calcItemCost(preTransferCost, transferCost) {
  return Number(preTransferCost) + Number(transferCost)
}

/**
 * 利润：price - express - (price × feeRate) - deduction - cost
 */
export function calcProfit(price, express, feeRate, deduction, cost) {
  const p = Number(price)
  return p - Number(express) - p * Number(feeRate) - Number(deduction) - Number(cost)
}

/**
 * 支付宝应有余额：debt + loanBalance + actualProfit - inventoryValue - unconfirmed + fund - purchaseCost
 */
export function calcAlipayBalance(
  debt,
  loanBalance,
  actualProfit,
  inventoryValue,
  unconfirmed,
  fund,
  purchaseCost,
) {
  return (
    Number(debt) +
    Number(loanBalance) +
    Number(actualProfit) -
    Number(inventoryValue) -
    Number(unconfirmed) +
    Number(fund) -
    Number(purchaseCost)
  )
}

/**
 * 支付宝余额分组明细（正负对账两栏）：
 *   进栏=资金(负债+借贷+利润)；出栏=货·债·基金(库存+采购+未确认+基金，均取负向值)
 * 基金余额为负表示借出给基金，直接取 fund，故出栏显示为负。
 */
export function buildAlipayBreakdown(
  debt,
  loanBalance,
  salesProfit,
  publicExpense,
  inventoryValue,
  unconfirmed,
  fund,
  purchaseCost,
) {
  const incoming = [
    { label: '挖财总负债', value: Number(debt) },
    { label: '借贷余额', value: Number(loanBalance) },
    { label: '总实盈利润', value: Number(salesProfit) },
    { label: '公共支出', value: -Number(publicExpense) || 0 },
  ]
  const outgoing = [
    { label: '库存总货值', value: -Number(inventoryValue) },
    { label: '采购中金额', value: -Number(purchaseCost) },
    { label: '未确认交易', value: -Number(unconfirmed) },
    { label: "Payton's基金", value: Number(fund) },
  ]
  const inSubtotal = incoming.reduce((s, x) => s + x.value, 0)
  const outSubtotal = outgoing.reduce((s, x) => s + x.value, 0)
  return { incoming, outgoing, inSubtotal, outSubtotal }
}
