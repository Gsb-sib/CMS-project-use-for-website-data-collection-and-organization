#!/usr/bin/env node
'use strict';

require('dotenv').config({ quiet: true });

const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { initDatabase, closeDatabase } = require('../src/db-mysql');
const { config } = require('../src/config');

const SYSTEM_DATABASES = new Set(['information_schema', 'mysql', 'performance_schema', 'sys']);
const TABLES = [
  ['sites', ['id', 'name', 'slug', 'domain', 'description', 'output_dir', 'created_at', 'updated_at']],
  ['categories', ['id', 'site_id', 'parent_id', 'name', 'slug', 'sort_order', 'is_visible', 'created_at', 'updated_at']],
  ['media', ['id', 'site_id', 'original_name', 'file_name', 'mime_type', 'size', 'relative_path', 'source_url', 'created_at']],
  ['contents', ['id', 'site_id', 'category_id', 'title', 'slug', 'summary', 'body_html', 'source_url', 'source_name', 'cover_media_id', 'status', 'published_at', 'render_mode', 'source_snapshot_html', 'mirror_overrides_json', 'allow_expired_tls', 'created_at', 'updated_at']],
  ['templates', ['id', 'site_id', 'home_template', 'content_template', 'home_mirror_content_id', 'created_at', 'updated_at']],
  ['mirror_resources', ['id', 'site_id', 'source_url', 'resource_type', 'final_url', 'file_name', 'mime_type', 'size', 'content_hash', 'relative_path', 'created_at', 'updated_at']],
];
const CRITICAL_COLUMNS = Object.fromEntries(TABLES.map(([table, columns]) => [
  table,
  columns.filter((column) => column === 'id' || column.endsWith('_id') || !column.endsWith('_at')),
]));

function parseArguments(argv) {
  const result = { source: config.databaseFile, truncateTarget: false };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--source') result.source = path.resolve(argv[++index] || '');
    else if (argv[index] === '--truncate-target') result.truncateTarget = true;
    else throw new Error(`未知参数: ${argv[index]}`);
  }
  return result;
}

function quote(identifier) {
  return `\`${identifier.replaceAll('`', '``')}\``;
}

function assertSafeTargetDatabase(name) {
  const normalized = String(name || '').trim();
  if (!/^[A-Za-z0-9_]+$/.test(normalized)) throw new Error('MySQL 目标库名为空或包含不安全字符');
  if (SYSTEM_DATABASES.has(normalized.toLowerCase())) throw new Error(`拒绝迁移到 MySQL 系统数据库: ${normalized}`);
  return normalized;
}

function asMysqlValue(column, value) {
  if (value === null || value === undefined) return null;
  if (column.endsWith('_at')) {
    const text = String(value);
    if (/[zZ]$|[+-]\d\d:\d\d$/.test(text)) {
      const parsed = new Date(text);
      if (!Number.isNaN(parsed.valueOf())) return parsed;
    }
    return text;
  }
  return value;
}

function canonicalTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value);
  if (/[zZ]$|[+-]\d\d:\d\d$/.test(text)) {
    const parsed = new Date(text);
    return Number.isNaN(parsed.valueOf()) ? text : parsed.toISOString();
  }
  const parsed = new Date(`${text.replace(' ', 'T')}Z`);
  return Number.isNaN(parsed.valueOf()) ? text : parsed.toISOString();
}

function stableValue(value) {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) return value.toString('hex');
  if (typeof value === 'bigint') return value.toString();
  return value;
}

function rowDigest(rows, columns) {
  const hash = crypto.createHash('sha256');
  for (const row of rows) {
    hash.update(JSON.stringify(columns.map((column) => stableValue(row[column]))));
    hash.update('\n');
  }
  return hash.digest('hex');
}

function readSource(filename) {
  if (!filename || !fs.existsSync(filename)) throw new Error(`找不到 SQLite 数据库: ${filename}`);
  const sqlite = new DatabaseSync(filename, { readOnly: true });
  try {
    const foreignKeyErrors = sqlite.prepare('PRAGMA foreign_key_check').all();
    if (foreignKeyErrors.length) throw new Error(`SQLite 存在 ${foreignKeyErrors.length} 个外键错误，已停止迁移`);
    return Object.fromEntries(TABLES.map(([table, columns]) => {
      const present = new Set(sqlite.prepare(`PRAGMA table_info(${quote(table)})`).all().map((item) => item.name));
      const missing = columns.filter((column) => !present.has(column) && column !== 'allow_expired_tls');
      if (missing.length) throw new Error(`SQLite 表 ${table} 缺少字段: ${missing.join(', ')}`);
      const selections = columns.map((column) => (
        column === 'allow_expired_tls' && !present.has(column)
          ? '0 AS allow_expired_tls'
          : quote(column)
      ));
      return [table, sqlite.prepare(`SELECT ${selections.join(', ')} FROM ${quote(table)} ORDER BY id`).all()];
    }));
  } finally {
    sqlite.close();
  }
}

async function targetCounts(connection) {
  const counts = {};
  for (const [table] of TABLES) {
    const [[row]] = await connection.query(`SELECT COUNT(*) AS count FROM ${quote(table)}`);
    counts[table] = Number(row.count);
  }
  return counts;
}

async function verifyImportedRows(connection, sourceRows) {
  for (const [table, allColumns] of TABLES) {
    const columns = CRITICAL_COLUMNS[table];
    const [targetRows] = await connection.query(
      `SELECT ${columns.map(quote).join(', ')} FROM ${quote(table)} ORDER BY id`,
    );
    const sourceIds = sourceRows[table].map((row) => String(row.id));
    const targetIds = targetRows.map((row) => String(row.id));
    if (JSON.stringify(sourceIds) !== JSON.stringify(targetIds)) {
      throw new Error(`ID 集合校验失败: ${table}`);
    }
    const sourceDigest = rowDigest(sourceRows[table], columns);
    const targetDigest = rowDigest(targetRows, columns);
    if (sourceDigest !== targetDigest) {
      throw new Error(`关键字段摘要校验失败: ${table} SQLite=${sourceDigest} MySQL=${targetDigest}`);
    }
    const timestampColumns = allColumns.filter((column) => column.endsWith('_at'));
    if (timestampColumns.length) {
      const [targetTimestamps] = await connection.query(
        `SELECT id, ${timestampColumns.map(quote).join(', ')} FROM ${quote(table)} ORDER BY id`,
      );
      for (let index = 0; index < sourceRows[table].length; index += 1) {
        for (const column of timestampColumns) {
          if (canonicalTimestamp(sourceRows[table][index][column])
            !== canonicalTimestamp(targetTimestamps[index][column])) {
            throw new Error(`时间字段校验失败: ${table}.${column} id=${sourceRows[table][index].id}`);
          }
        }
      }
    }
  }
}

async function importRows(connection, sourceRows, options = {}) {
  const before = await targetCounts(connection);
  const occupied = Object.entries(before).filter(([, count]) => count > 0);
  if (occupied.length && !options.truncateTarget) {
    throw new Error(`MySQL 目标库不是空库 (${occupied.map(([name, count]) => `${name}=${count}`).join(', ')})。如需覆盖请显式使用 --truncate-target`);
  }

  let transactionStarted = false;
  let foreignKeysDisabled = false;
  let failure;
  try {
    await connection.beginTransaction();
    transactionStarted = true;
    await connection.query('SET FOREIGN_KEY_CHECKS = 0');
    foreignKeysDisabled = true;
    if (options.truncateTarget) {
      for (const [table] of [...TABLES].reverse()) await connection.query(`DELETE FROM ${quote(table)}`);
    }
    for (const [table, columns] of TABLES) {
      const sql = `INSERT INTO ${quote(table)} (${columns.map(quote).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`;
      for (const row of sourceRows[table]) {
        await connection.execute(sql, columns.map((column) => asMysqlValue(column, row[column])));
      }
      if (options.afterTable) await options.afterTable(table, connection);
    }
    await verifyImportedRows(connection, sourceRows);
    await connection.commit();
    transactionStarted = false;
  } catch (error) {
    failure = error;
    if (transactionStarted) {
      try { await connection.rollback(); } catch (rollbackError) { failure.rollbackError = rollbackError; }
      transactionStarted = false;
    }
  } finally {
    if (foreignKeysDisabled) {
      try { await connection.query('SET FOREIGN_KEY_CHECKS = 1'); } catch (restoreError) {
        if (failure) failure.foreignKeyRestoreError = restoreError;
        else failure = restoreError;
      }
    }
  }
  if (failure) throw failure;
}

async function runMigration(options) {
  const targetName = assertSafeTargetDatabase(process.env.MYSQL_DATABASE);
  const sourceRows = readSource(options.source);
  const pool = await initDatabase({ seed: false });
  const connection = await pool.getConnection();
  try {
    const [[selected]] = await connection.query('SELECT DATABASE() AS databaseName');
    if (assertSafeTargetDatabase(selected.databaseName) !== targetName) {
      throw new Error('实际连接的 MySQL 数据库与 MYSQL_DATABASE 不一致');
    }
    await importRows(connection, sourceRows, options);
    for (const [table] of TABLES) {
      const maximum = sourceRows[table].reduce((max, row) => Math.max(max, Number(row.id) || 0), 0);
      await connection.query(`ALTER TABLE ${quote(table)} AUTO_INCREMENT = ${maximum + 1}`);
    }
    await verifyImportedRows(connection, sourceRows);
    return await targetCounts(connection);
  } finally {
    connection.release();
    await closeDatabase();
  }
}

async function main() {
  if (String(process.env.DB_CLIENT || '').toLowerCase() !== 'mysql') {
    throw new Error('迁移前请在 .env 中设置 DB_CLIENT=mysql');
  }
  const counts = await runMigration(parseArguments(process.argv.slice(2)));
  console.log('SQLite -> MySQL 迁移完成，并通过行数、ID 集合和关键字段摘要校验：');
  for (const [table] of TABLES) console.log(`  ${table}: ${counts[table]}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`迁移失败: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  TABLES, CRITICAL_COLUMNS, assertSafeTargetDatabase, readSource, rowDigest,
  targetCounts, verifyImportedRows, importRows, runMigration, asMysqlValue, canonicalTimestamp,
};
