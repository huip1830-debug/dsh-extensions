#!/usr/bin/env node
/**
 * verify-stock-ablation.mjs — 对已采集的 stock 消融证据运行离线确定性 oracle。
 *
 * 用法：
 *   node plugins/dispatch-protocol/scripts/verify-stock-ablation.mjs <evidence.json>
 *
 * 退出码：
 *   0  PASS          三个变体三角色证据完整且全部符合预期门槛
 *   1  FAIL          证据完整但不符合预期
 *   2  INCONCLUSIVE  证据缺失/冲突/重复/非 header/不可判定；或输入错误（读不到、非 JSON、参数不对）
 *
 * 输出：stdout 为稳定文本，首行 `stock-ablation: <STATUS>`，随后每个原因一行
 *       `[FAIL|INCONCLUSIVE] <code> — <message>`。输入错误写 stderr，格式同口径。
 * 约束：纯离线只读脚本，不启动 Host、不读会话、不写文件、不引第三方依赖。
 *       直接执行才进入 main；被 import 时无副作用。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { evaluateAblation } from '../lib/stock-ablation.mjs'

const EM_DASH = '—'

function formatResult(result) {
  const lines = [`stock-ablation: ${result.status}`]
  for (const reason of result.reasons) {
    const tag = reason.severity === 'fail' ? 'FAIL' : 'INCONCLUSIVE'
    lines.push(`[${tag}] ${reason.code} ${EM_DASH} ${reason.message}`)
  }
  return lines.join('\n')
}

function failInput(code, message) {
  process.stderr.write(`stock-ablation: INCONCLUSIVE\n[INCONCLUSIVE] ${code} ${EM_DASH} ${message}\n`)
  return 2
}

function main(argv) {
  if (argv.length !== 1) {
    return failInput(
      'input.usage',
      '用法: node plugins/dispatch-protocol/scripts/verify-stock-ablation.mjs <evidence.json>（恰好一个证据文件路径）',
    )
  }
  const evidencePath = argv[0]
  let raw
  try {
    raw = fs.readFileSync(evidencePath, 'utf8')
  } catch (error) {
    const detail = error && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'READ_ERROR'
    return failInput('input.read', `无法读取证据文件 ${evidencePath}（${detail}）`)
  }
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)
  let evidence
  try {
    evidence = JSON.parse(raw)
  } catch (error) {
    const detail = error instanceof Error ? error.message : '解析失败'
    return failInput('input.json', `证据文件不是合法 JSON：${detail}`)
  }
  let result
  try {
    result = evaluateAblation(evidence)
  } catch (error) {
    const detail = error instanceof Error ? error.message : '未知错误'
    return failInput('input.evaluate', `证据评估失败：${detail}`)
  }
  process.stdout.write(`${formatResult(result)}\n`)
  if (result.status === 'PASS') return 0
  if (result.status === 'FAIL') return 1
  return 2
}

// 直接运行脚本时才执行；被 import 时只加载模块。
const invokedAsScript =
  process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
if (invokedAsScript) {
  process.exitCode = main(process.argv.slice(2))
}
