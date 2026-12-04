/**
 * 数据库连接管理
 */

import SQLite, { SQLiteDatabase } from 'react-native-sqlite-storage'
import { DATABASE_CONFIG } from './config'

SQLite.enablePromise(true)

let dbInstance: SQLiteDatabase | null = null
let openingPromise: Promise<SQLiteDatabase> | null = null

/**
 * 打开数据库连接（并发调用共享同一 Promise，避免重复打开句柄）
 */
export async function openDatabase(): Promise<SQLiteDatabase> {
  if (dbInstance) {
    return dbInstance
  }
  if (openingPromise) {
    return openingPromise
  }

  openingPromise = SQLite.openDatabase({
    name: DATABASE_CONFIG.name,
    location: DATABASE_CONFIG.location,
  })
    .then(db => {
      dbInstance = db
      return db
    })
    .finally(() => {
      openingPromise = null
    })

  return openingPromise
}

/**
 * 关闭数据库
 */
export async function closeDatabase() {
  if (openingPromise) {
    try {
      await openingPromise
    } catch {
      // ignore pending open error during close
    }
  }
  if (dbInstance) {
    await dbInstance.close()
    dbInstance = null
  }
}

/**
 * 获取数据库实例（如果未连接则自动打开）
 */
export async function getDatabase(): Promise<SQLiteDatabase> {
  return openDatabase()
}
