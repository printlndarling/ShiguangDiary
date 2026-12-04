/**
 * Backup Service - 数据生命周期门面(Backup/Restore/Export/Import)
 *
 * 在 @database Repository 之上提供数据备份/恢复/导出/导入能力。
 * - 导出/导入:JSON(本 Task);ZIP/附件二进制打包见 Out of Scope,留 TODO。
 * - 经 fileStorage 'backups' bucket 持久化备份文件(不直访文件系统)。
 * - 配置快照经 mmkvStorage 读 storePersistKeys(DECISIONS 034:配置走 MMKV)。
 *
 * 注册到 ServiceRegistry(SERVICE_KEYS.backup)。页面/store 经本 service,不直访 @database。
 */

import RNFS from 'react-native-fs'

import { APP_VERSION } from '@constants/app'
import {
  diaryRepository,
  notebookRepository,
  albumRepository,
  tagRepository,
  attachmentRepository,
  draftRepository,
  fileStorage,
  withTransaction,
  type FileBucket,
} from '@database'
import { mmkvStorage } from '@storage/mmkvStorage'
import { storePersistKeys } from '@store/persist'
import { toServiceError, createLogger } from '../core'
import {
  buildBackupPayload,
  serializePayload,
  parseRawPayload,
} from '../../features/data-management/utils/dataExportEngine'
import { validateBackupPayload } from '../../features/data-management/utils/backupSchema'
import type {
  BackupMetadata,
  BackupStats,
  ConfigSnapshot,
  BackupPayload,
} from '../../features/data-management/types'

const log = createLogger('BackupService')

const BACKUP_BUCKET: FileBucket = 'backups'

/** 读 MMKV 各 store 的原始 JSON 字符串(配置快照)。 */
async function readConfigSnapshot(): Promise<ConfigSnapshot> {
  const [app, preferences, session, editorDrafts, searchHistory] = await Promise.all([
    mmkvStorage.getItem(storePersistKeys.app),
    mmkvStorage.getItem(storePersistKeys.preferences),
    mmkvStorage.getItem(storePersistKeys.session),
    mmkvStorage.getItem(storePersistKeys.editorDrafts),
    mmkvStorage.getItem(storePersistKeys.searchHistory),
  ])
  return {
    app: app ?? null,
    preferences: preferences ?? null,
    session: session ?? null,
    editorDrafts: editorDrafts ?? null,
    searchHistory: searchHistory ?? null,
  }
}

/** 从 payload 派生统计摘要。 */
const statsFrom = (p: BackupPayload): BackupStats => ({
  notebooks: p.notebooks.length,
  diaries: p.diaries.length,
  albums: p.albums.length,
  tags: p.tags.length,
  attachments: p.attachments.length,
  drafts: p.drafts.length,
})

/**
 * 收集全量业务数据为 BackupPayload(纯数据)。
 * 附件二进制文件打包属 Out of Scope,本 Task 留 TODO。
 */
async function collectPayload(): Promise<BackupPayload> {
  const [diaries, notebooks, albums, tags, drafts, attachments] = await Promise.all([
    diaryRepository.list(),
    notebookRepository.list(),
    albumRepository.list(),
    tagRepository.list(),
    draftRepository.list(),
    attachmentRepository.list(),
  ])

  const config = await readConfigSnapshot()
  return buildBackupPayload({
    notebooks,
    diaries,
    albums,
    tags,
    attachments,
    drafts,
    config,
    appVersion: APP_VERSION,
  })
}

interface BackupFile {
  filename: string
  content: string
}

/** 生成备份文件名(ISO 日期,文件名安全)。 */
function backupFilename(now: number): string {
  const iso = new Date(now).toISOString().replace(/[:.]/g, '-')
  return `backup-${iso}.json`
}

/** 把文件名+payload 转为 BackupMetadata(含文件大小)。 */
async function statToMetadata(
  filename: string,
  path: string,
  payload: BackupPayload,
): Promise<BackupMetadata> {
  let size = 0
  try {
    const stat = await RNFS.stat(path)
    size = typeof stat.size === 'number' ? stat.size : 0
  } catch (e) {
    log.warn('stat failed for backup', filename, e)
    size = 0
  }
  return {
    filename,
    path,
    createdAt: payload.createdAt,
    size,
    schemaVersion: payload.schemaVersion,
    appVersion: payload.appVersion,
    stats: statsFrom(payload),
  }
}

export const backupService = {
  /**
   * 创建完整备份(JSON),写入 backups bucket。
   * @returns 生成的备份元数据。
   */
  async createBackup(): Promise<BackupMetadata> {
    try {
      const payload = await collectPayload()
      const content = serializePayload(payload)
      const filename = backupFilename(payload.createdAt)
      const path = await fileStorage.writeText(BACKUP_BUCKET, filename, content)
      log.info('backup created', { filename, stats: payload.stats })
      return statToMetadata(filename, path, payload)
    } catch (error) {
      log.error('createBackup failed', error)
      throw toServiceError(error)
    }
  },

  /** 列出 backups bucket 内的备份(按创建时间倒序)。 */
  async listBackups(): Promise<BackupMetadata[]> {
    try {
      const names = await fileStorage.list(BACKUP_BUCKET)
      const metas: BackupMetadata[] = []
      for (const filename of names) {
        if (!filename.endsWith('.json')) {
          continue
        }
        try {
          const content = await fileStorage.readText(BACKUP_BUCKET, filename)
          const raw = parseRawPayload(content)
          const { payload } = validateBackupPayload(raw)
          const path = `${fileStorage.dir(BACKUP_BUCKET)}/${filename}`
          if (payload) {
            metas.push(await statToMetadata(filename, path, payload))
          }
        } catch (e) {
          log.warn('skip unreadable backup', filename, e)
        }
      }
      metas.sort((a, b) => b.createdAt - a.createdAt)
      return metas
    } catch (error) {
      log.error('listBackups failed', error)
      throw toServiceError(error)
    }
  },

  /** 删除指定备份。 */
  async deleteBackup(filename: string): Promise<void> {
    try {
      await fileStorage.remove(BACKUP_BUCKET, filename)
      log.info('backup deleted', { filename })
    } catch (error) {
      log.error('deleteBackup failed', filename, error)
      throw toServiceError(error)
    }
  },

  /**
   * 导出数据为 JSON 文本(供 UI 分享/另存到 exports bucket)。
   * @returns { filename, content }。
   */
  async exportJSON(): Promise<BackupFile> {
    try {
      const payload = await collectPayload()
      return {
        filename: `shiguang-export-${payload.createdAt}.json`,
        content: serializePayload(payload),
      }
    } catch (error) {
      log.error('exportJSON failed', error)
      throw toServiceError(error)
    }
  },

  /**
   * 写导出 JSON 到 exports bucket(Task15 Out of Scope:分享面板,
   * 本方法提供落盘能力供 UI 二次确认后调用)。
   * @returns 写入后的完整路径。
   */
  async writeExport(filename: string, content: string): Promise<string> {
    try {
      return fileStorage.writeText('exports', filename, content)
    } catch (error) {
      log.error('writeExport failed', filename, error)
      throw toServiceError(error)
    }
  },

  /** 收集全量数据(供完整性检查,不落盘)。 */
  async collectSnapshot(): Promise<BackupPayload> {
    try {
      return collectPayload()
    } catch (error) {
      log.error('collectSnapshot failed', error)
      throw toServiceError(error)
    }
  },

  /**
   * 校验导入文本为合法 BackupPayload(版本/Schema/字段)。
   * 不写入数据库,仅返回校验结果 + 归一化载荷(供 UI 预览 + 二次确认)。
   */
  validateImport(json: string): {
    valid: boolean
    errors: string[]
    payload: BackupPayload | null
  } {
    try {
      const raw = parseRawPayload(json)
      return validateBackupPayload(raw)
    } catch (error) {
      log.warn('validateImport parse failed', error)
      return { valid: false, errors: ['invalid JSON'], payload: null }
    }
  },

  /**
   * 恢复备份:读取 backups bucket 内指定备份文件,校验后在单一事务中原子 upsert 恢复。
   *
   * 返回恢复统计;调用方(页面/hook)在成功后应刷新应用内存缓存(如 diaryStore.reload()),
   * 否则各派生视图会显示恢复前的旧数据。
   *
   * @param meta 备份元数据(filename 决定读取哪一个备份)。
   */
  async restoreBackup(meta: BackupMetadata): Promise<BackupStats> {
    try {
      const raw = await fileStorage.readText(BACKUP_BUCKET, meta.filename)
      const { valid, errors, payload } = validateBackupPayload(parseRawPayload(raw))
      if (!valid || !payload) {
        throw new Error(`备份文件校验失败:${errors.join('; ')}`)
      }
      return await backupService.restoreFromPayload(payload)
    } catch (error) {
      log.error('restoreBackup failed', meta.filename, error)
      throw toServiceError(error)
    }
  },

  /**
   * 恢复备份:在单一事务中对各表执行幂等 upsert（修复新增/已删记录被静默丢弃的问题）。
   *
   * 不负责读取/校验文件(由 restoreBackup 上一层完成),也不刷新应用内存缓存
   * (调用方负责,避免 service 层依赖具体 store)。
   */
  async restoreFromPayload(payload: BackupPayload): Promise<BackupStats> {
    try {
      await withTransaction(async tx => {
        for (const n of payload.notebooks) {
          await tx.executeSql(
            `INSERT INTO notebook (id, name, description, cover, color, sortOrder, diaryCount, createdAt, updatedAt, deletedAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               description = excluded.description,
               cover = excluded.cover,
               color = excluded.color,
               sortOrder = excluded.sortOrder,
               diaryCount = excluded.diaryCount,
               createdAt = excluded.createdAt,
               updatedAt = excluded.updatedAt,
               deletedAt = excluded.deletedAt`,
            [
              n.id,
              n.name,
              n.description,
              n.cover,
              n.color,
              n.sortOrder,
              n.diaryCount,
              n.createdAt,
              n.updatedAt,
              n.deletedAt,
            ],
          )
        }
        for (const d of payload.diaries) {
          await tx.executeSql(
            `INSERT INTO diary (id, notebookId, title, content, cover, weather, location, mood, isPinned, isEncrypted, isDraft, createdAt, updatedAt, deletedAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               notebookId = excluded.notebookId,
               title = excluded.title,
               content = excluded.content,
               cover = excluded.cover,
               weather = excluded.weather,
               location = excluded.location,
               mood = excluded.mood,
               isPinned = excluded.isPinned,
               isEncrypted = excluded.isEncrypted,
               isDraft = excluded.isDraft,
               createdAt = excluded.createdAt,
               updatedAt = excluded.updatedAt,
               deletedAt = excluded.deletedAt`,
            [
              d.id,
              d.notebookId,
              d.title,
              d.content,
              d.cover,
              d.weather,
              d.location,
              d.mood,
              d.isPinned,
              d.isEncrypted,
              d.isDraft,
              d.createdAt,
              d.updatedAt,
              d.deletedAt,
            ],
          )
        }
        for (const a of payload.attachments) {
          await tx.executeSql(
            `INSERT INTO attachment (id, diaryId, type, url, thumbnail, size, createdAt)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               diaryId = excluded.diaryId,
               type = excluded.type,
               url = excluded.url,
               thumbnail = excluded.thumbnail,
               size = excluded.size,
               createdAt = excluded.createdAt`,
            [a.id, a.diaryId, a.type, a.url, a.thumbnail, a.size, a.createdAt],
          )
        }
        for (const al of payload.albums) {
          await tx.executeSql(
            `INSERT INTO album (id, name, description, cover, diaryIds, createdAt, updatedAt, deletedAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               description = excluded.description,
               cover = excluded.cover,
               diaryIds = excluded.diaryIds,
               createdAt = excluded.createdAt,
               updatedAt = excluded.updatedAt,
               deletedAt = excluded.deletedAt`,
            [
              al.id,
              al.name,
              al.description,
              al.cover,
              al.diaryIds,
              al.createdAt,
              al.updatedAt,
              al.deletedAt,
            ],
          )
        }
        for (const t of payload.tags) {
          await tx.executeSql(
            `INSERT INTO tag (id, name, color, diaryCount, createdAt)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               color = excluded.color,
               diaryCount = excluded.diaryCount,
               createdAt = excluded.createdAt`,
            [t.id, t.name, t.color, t.diaryCount, t.createdAt],
          )
        }
        for (const dr of payload.drafts) {
          await tx.executeSql(
            `INSERT INTO draft (id, content, title, updatedAt)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               content = excluded.content,
               title = excluded.title,
               updatedAt = excluded.updatedAt`,
            [dr.id, dr.content, dr.title, dr.updatedAt],
          )
        }
      })

      log.info('restore applied transactionally', statsFrom(payload))
      return statsFrom(payload)
    } catch (error) {
      log.error('restoreFromPayload failed', error)
      throw toServiceError(error)
    }
  },
}

export default backupService
