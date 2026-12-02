// git-board 纯逻辑层：注册表文件读写（fail-open、原子写、绝不抛）。

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'

/**
 * 读注册表：文件不存在、不可读、JSON 坏、顶层非数组都返回 []。
 * @param {string} file
 * @returns {Array<object>}
 */
export function readRegistry(file) {
  try {
    const text = readFileSync(file, 'utf8')
    const parsed = JSON.parse(text)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/**
 * 写注册表：同目录临时文件 + rename 原子替换；失败返回 { ok: false, reason }，绝不抛。
 * @param {string} file
 * @param {Array<object>} entries
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function writeRegistry(file, entries) {
  if (typeof file !== 'string' || file.length === 0) {
    return { ok: false, reason: 'invalid registry file path' }
  }
  const list = Array.isArray(entries) ? entries : []
  let tempFile = null
  try {
    const dir = dirname(file)
    mkdirSync(dir, { recursive: true })
    const suffix = randomBytes(6).toString('hex')
    tempFile = join(dir, `.${basename(file)}.${process.pid}.${suffix}.tmp`)
    writeFileSync(tempFile, `${JSON.stringify(list, null, 2)}\n`, 'utf8')
    renameSync(tempFile, file)
    tempFile = null
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      reason: error && error.message ? String(error.message) : String(error),
    }
  } finally {
    if (tempFile !== null) {
      try {
        unlinkSync(tempFile)
      } catch {
        // 清理临时文件失败不影响返回值。
      }
    }
  }
}
