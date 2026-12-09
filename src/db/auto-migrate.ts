import { execSync } from 'child_process'
import { closest } from 'fastest-levenshtein'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'fs'
import { Knex as KnexType } from 'knex'
import { dirname, join, relative, resolve } from 'path'
import { posix } from 'path'
import { inspect } from 'util'
import { Field, ParseResult, Table, unwrapQuotedName } from '../core/ast'
import { isMssql, isMysql, isPostgres, isSqlite } from '../utils/db'
import {
  addDependencies,
  addIgnore,
  addNpmScripts,
  PackageJSON,
  readNpmScripts,
  readPackageJSON,
  writeSrcFile,
} from '../utils/file'
import { scanMysqlTableSchema } from './mysql-to-text'
import { scanPGTableSchema } from './pg-to-text'
import { sortTables } from './sort-tables'
import { parseTableSchema } from './sqlite-parser'
import {
  toKnexCreateTableCode,
  toKnexCreateColumnCode,
  toKnexCreateColumnTypeCode,
  toKnexDefaultValueCode,
  toKnexNullableCode,
} from './text-to-knex'
import { toSqliteColumnSql } from './text-to-sqlite'
import { scanMssqlTableSchema } from './mssql-to-text'
import { parseEnumValues } from '../core/enum'
import { isInternalTable } from '../core/table'
import { isRootDir } from '../utils/fs'
import { formatError } from '../utils/error'

export function detectSrcDir() {
  for (const dir of ['src', 'server']) {
    if (existsSync(dir)) {
      return dir
    }
  }
  return '.'
}

export function setupSqlite(options: { dbFile: string; srcDir: string }) {
  const dbTsFile = join(options.srcDir, 'db.ts')
  if (existsSync(dbTsFile)) {
    return
  }
  addDependencies('@types/better-sqlite3', '^9.6.0', 'dev')
  addDependencies('@types/integer', '^4.0.3', 'dev')
  addDependencies('better-sqlite3', '^13.2.0')
  addDependencies('better-sqlite3-schema', '^3.1.11')
  addDependencies('better-sqlite3-proxy', '^2.11.6')
  const code = `
import { toSafeMode, newDB, DBInstance } from 'better-sqlite3-schema'
import { basename, join } from 'path'

function resolveFile(file: string) {
  return basename(process.cwd()) == 'dist' ? join('..', file) : file
}

export const dbFile = resolveFile(${inspect(options.dbFile)})

export const db: DBInstance = newDB({
  path: dbFile,
  migrate: false,
})

toSafeMode(db)
`
  writeSrcFile(dbTsFile, code)
  return
}

export function setupTypescript() {
  addDependencies('typescript', '^6.0.3', 'dev')
  addDependencies('ts-node', '^10.9.2', 'dev')
  addDependencies('@types/node', '^24.19.4', 'dev')
  setupTsConfigFile()
}

function hasPnpm() {
  if (!existsSync('pnpm-lock.yaml')) return false
  try {
    let version = execSync('pnpm --version').toString().trim()
    let major = +version.split('.')[0]
    return major >= 12
  } catch (error) {
    // e.g. pnpm not installed
    return false
  }
}

export function setupPnpm() {
  if (!hasPnpm()) return

  let deps = ['better-sqlite3', 'esbuild']

  let pkg = readPackageJSON('package.json')
  deps = deps.filter(
    dep =>
      (pkg.dependencies && dep in pkg.dependencies) ||
      (pkg.devDependencies && dep in pkg.devDependencies),
  )

  if (deps.length === 0) return

  try {
    execSync('pnpm approve-builds ' + deps.join(' '), { stdio: 'ignore' })
  } catch (error) {
    // non fatal error, log it and continue
    console.error('Failed to setup pnpm builds:', formatError(error))
  }
}

function setupTsConfigFile() {
  const file = 'tsconfig.json'
  if (existsSync(file)) return
  const config = {
    compilerOptions: {
      target: 'es2022',
      module: 'commonjs',
      esModuleInterop: true,
      forceConsistentCasingInFileNames: true,
      strict: true,
      skipLibCheck: true,
      incremental: true,
      rootDir: '.',
      outDir: 'dist',
    },
    exclude: ['dist'],
  }
  const text = JSON.stringify(config, null, 2)
  writeSrcFile(file, text)
}

function toSrcFile(options: { srcDir: string }, filename: string): string {
  if (options.srcDir == '.') return filename
  return join(options.srcDir, filename)
}

export function setupNpmScripts(options: {
  srcDir: string
  db_client: string
  dbFile: string | undefined
}) {
  const scripts = readNpmScripts()
  function hasScript(pattern: string): boolean {
    return Object.values(scripts).some(script => script.includes(pattern))
  }
  if (
    hasScript('auto-migrate') &&
    (hasScript('erd-to-proxy') || hasScript('erd-to-types'))
  ) {
    return
  }
  addDependencies('npm-run-all', '^4.1.5', 'dev')

  const newScripts: Record<string, string> = {
    'db:ui': 'erd-ui erd.txt',
    'db:setup': 'npm run db:migrate',
    'db:dev': 'run-s db:migrate db:plan db:update',
    'db:migrate': 'knex migrate:latest',
  }

  let seed = 'db:seed' in scripts ? 'db:seed' : 'seed' in scripts ? 'seed' : ''
  if (!seed && existsSync('seed.ts')) {
    seed = 'db:seed'
    newScripts[seed] = 'ts-node seed.ts'
  } else if (!seed && existsSync('seed')) {
    seed = 'db:seed'
    newScripts[seed] = 'knex seed:run'
  }
  if (seed) {
    newScripts['db:setup'] = 'run-s db:migrate ' + seed
  }

  if (options.db_client.includes('sqlite')) {
    const proxyFile = toSrcFile(options, 'proxy.ts')
    newScripts['db:plan'] = `auto-migrate ${options.dbFile} < erd.txt`
    newScripts['db:rename'] =
      `auto-migrate --rename ${options.dbFile} < erd.txt`
    newScripts['db:update'] = `run-s db:migrate db:gen-proxy`
    newScripts['db:gen-proxy'] = `erd-to-proxy < erd.txt > ${proxyFile}`
  } else {
    const typesFile = toSrcFile(options, 'types.ts')
    newScripts['db:plan'] = `auto-migrate ${options.db_client} < erd.txt`
    newScripts['db:rename'] =
      `auto-migrate --rename ${options.db_client} < erd.txt`
    newScripts['db:update'] = `run-s db:migrate db:gen-types`
    newScripts['db:gen-types'] = `erd-to-types < erd.txt > ${typesFile}`
  }

  addNpmScripts(newScripts)
}

export function setupGitIgnore(options: { dbFile: string | undefined }) {
  addIgnore('.gitignore', [
    'node_modules',
    '*.tgz',
    'dist',
    '.env',
    '.env.*',
    '!.env.example',
  ])
  if (options.dbFile) {
    const dir = dirname(options.dbFile)
    const file = posix.join(dir, '.gitignore')
    addIgnore(file, [
      '*.sqlite3',
      '*.sqlite3-shm',
      '*.sqlite3-wal',
      'dump.sql',
      '*.xz',
    ])
  }
}

export function setupPrettierIgnore(options: {
  srcDir: string
  db_client: string
}) {
  const patterns: string[] = [
    toSrcFile(
      options,
      options.db_client.includes('sqlite') ? 'proxy.ts' : 'types.ts',
    ),
    // e.g. 20260214230550_auto-migrate.ts
    'migrations/*_auto-migrate.ts',
  ]
  addIgnore('.prettierignore', patterns)

  // check if this project is not the root of workspace
  let rootDir = findRootDir()
  if (rootDir) {
    const dir = relative(rootDir, process.cwd()).replaceAll('\\', '/')
    addIgnore(
      join(rootDir, '.prettierignore'),
      patterns.map(pattern => posix.join(dir, pattern)),
    )
  }
}

function findRootDir(): string | null {
  let dir = '..'
  for (;;) {
    if (isRootDir(resolve(dir))) return null
    let file = join(dir, 'package.json')
    if (existsSync(file)) return dir
    dir = posix.join('..', dir)
  }
}

const defaultPorts: Record<string, number> = {
  mysql: 3306,
  pg: 5432,
  postgresql: 5432,
}

export function setupEnvFile(options: { srcDir: string; db_client: string }) {
  const file = join(options.srcDir, 'env.ts')
  if (existsSync(file)) {
    return
  }
  addDependencies('populate-env', '^2.6.1')
  const code = `
import populateEnv from 'populate-env'

export const env = {
  DB_HOST: 'localhost',
  DB_PORT: ${defaultPorts[options.db_client] || 0},
  DB_NAME: '',
  DB_USERNAME: '',
  DB_PASSWORD: '',
  DB_SSL: 'lax', // 'required' or 'lax' or 'false'
}

populateEnv(env, { mode: 'halt', auto_load: true })
`
  writeSrcFile(file, code)
}

export function setupKnexTsFile(options: { srcDir: string }) {
  const file = join(options.srcDir, 'knex.ts')
  if (existsSync(file)) {
    return
  }
  let importDir = options.srcDir
    .split('/')
    .map(part => (part == '.' ? part : '..'))
    .join('/')
  let code = `
import Knex from 'knex'

/* eslint-disable @typescript-eslint/no-var-requires */
let configs = require('${importDir}/knexfile')

export const knex = Knex(configs.development)
`
  writeSrcFile(file, code)
}

export function setupKnexFile(options: {
  srcDir: string
  db_client: string
  ssl: 'required' | 'lax' | 'false'
}) {
  const { srcDir, db_client, ssl } = options
  const file = 'knexfile.ts'
  if (existsSync(file)) {
    return
  }
  addDependencies('knex', '^3.3.0')
  let importDir = srcDir
  if (!importDir.startsWith('.')) {
    importDir = './' + srcDir
  }
  let code: string
  if (db_client.includes('sqlite')) {
    code = `
import type { Knex } from 'knex'
import { dbFile } from '${importDir}/db'

const config: { [key: string]: Knex.Config } = {
  development: {
    client: ${inspect(db_client)},
    useNullAsDefault: true,
    connection: {
      filename: dbFile,
    },
  }
}

module.exports = config;
`
  } else {
    code = `
import type { Knex } from 'knex'
import { env } from '${importDir}/env'

const config: { [key: string]: Knex.Config } = {
  development: {
    client: ${inspect(db_client)},
    connection: {
      database: env.DB_NAME,
      user: env.DB_USERNAME,
      password: env.DB_PASSWORD,
      host: env.DB_HOST,
      port: env.DB_PORT,
      multipleStatements: true,
      ssl: ${ssl == 'required' ? '{ rejectUnauthorized: true }' : ssl == 'lax' ? '{ rejectUnauthorized: false }' : 'false'},
      ${isMysql(db_client) ? `charset: "utf8mb4",` : ''}
    },
  }
}

module.exports = config;
`
  }
  writeSrcFile(file, code)
}

const migrations_dir = 'migrations'

function diffArray(aArray: string[], bArray: string[]): [string[], string[]] {
  const aSet = new Set(aArray)
  const bSet = new Set(bArray)

  const aDiff: string[] = []
  const bDiff: string[] = []

  for (const a of aSet) {
    if (bSet.has(a)) continue
    aDiff.push(a)
  }

  for (const b of bSet) {
    if (aSet.has(b)) continue
    bDiff.push(b)
  }

  return [aDiff, bDiff]
}

export async function setupKnexMigration(options: {
  knex: KnexType
  db_client: string
  parseResult: ParseResult
  detect_rename: boolean
}) {
  if (!existsSync(migrations_dir)) {
    mkdirSync(migrations_dir)
  }

  const { knex, db_client } = options

  await checkPendingMigrations(knex)

  log('Scanning existing database schema...')
  let existing_table_list: Table[] = await loadTableList(knex, db_client)
  existing_table_list = existing_table_list.filter(
    table => !isInternalTable(table.name),
  )

  const { up_lines, down_lines } = generateAutoMigrate({
    existing_table_list,
    parsed_table_list: options.parseResult.table_list,
    detect_rename: options.detect_rename,
    db_client: options.db_client,
  })

  if (up_lines.length === 0 && down_lines.length === 0) {
    log('No migration is needed.')
  } else {
    const code = `
import { Knex } from 'knex'

// prettier-ignore
export async function up(knex: Knex): Promise<void> {
${up_lines.join('\n')}
}

// prettier-ignore
export async function down(knex: Knex): Promise<void> {
${down_lines.join('\n')}
}
`.replaceAll('{\n\n', '{\n')

    let file = await knex.migrate.make('auto-migrate', { extension: 'ts' })
    file = file.replace(join(process.cwd(), migrations_dir), migrations_dir)
    writeSrcFile(file, code)
  }

  await knex.destroy()
}

export function generateAutoMigrate(options: {
  existing_table_list: Table[]
  parsed_table_list: Table[]
  detect_rename: boolean
  db_client: string
}) {
  const { db_client } = options
  const is_sqlite = isSqlite(db_client)
  const is_postgres = isPostgres(db_client)
  const is_mssql = isMssql(db_client)
  const up_lines: string[] = []
  const down_lines: string[] = []

  const tailing_up_lines: string[] = []
  const leading_down_lines: string[] = []

  const renamed_tables: string[] = []

  // detect renamed / deleted tables
  const [diff_existing_table_names, diff_parsed_table_names] = diffArray(
    options.existing_table_list.map(table => table.name),
    options.parsed_table_list.map(table => table.name),
  )
  for (let i = 0; i < diff_existing_table_names.length; i++) {
    const existing_table_name = diff_existing_table_names[i]
    const existing_table = options.existing_table_list.find(
      table => table.name === existing_table_name,
    )
    if (!existing_table) continue

    // detect rename table
    if (
      options.detect_rename &&
      options.existing_table_list.length === options.parsed_table_list.length
    ) {
      const parsed_table_name = closest(
        existing_table_name,
        diff_parsed_table_names,
      )
      const parsed_table = options.parsed_table_list.find(
        table => table.name === parsed_table_name,
      )
      if (!parsed_table) continue

      up_lines.push(
        `  await knex.schema.renameTable('${existing_table_name}', '${parsed_table_name}')`,
      )
      down_lines.push(
        `  await knex.schema.renameTable('${parsed_table_name}', '${existing_table_name}')`,
      )

      renamed_tables.push(parsed_table_name)

      // remove matched pair
      diff_existing_table_names.splice(i, 1)
      i--
      const idx = diff_parsed_table_names.indexOf(parsed_table_name)
      diff_parsed_table_names.splice(idx, 1)

      continue
    }

    // detected deleted table
    tailing_up_lines.push(
      `  await knex.schema.dropTableIfExists('${existing_table_name}')`,
    )
    leading_down_lines.unshift(toKnexCreateTableCode(existing_table, db_client))
  }

  // detect new / modified tables
  sortTables(options.parsed_table_list).forEach(table => {
    const { name, field_list } = table
    const existing_table = options.existing_table_list.find(
      table => table.name === name,
    )
    if (!existing_table) {
      if (renamed_tables.includes(name)) return
      up_lines.push(toKnexCreateTableCode(table, db_client))
      down_lines.unshift(`  await knex.schema.dropTableIfExists('${name}')`)
      return
    }
    const table_up_lines: string[] = []
    const table_down_lines: string[] = []
    const raw_up_lines: string[] = []
    const raw_down_lines: string[] = []
    const new_columns: Field[] = []
    const removed_columns: Field[] = []
    function compareColumn(field: Field, existing_field: Field) {
      // avoid non-effective migration
      // don't distinct datetime and timestamp
      // knex translates 'timestamp' into 'datetime' for sqlite db when running schema query builder
      // mssql knex timestamps() creates datetime2, which is scanned as 'timestamp'
      if (
        (is_sqlite || is_mssql) &&
        ((field.type === 'datetime' && existing_field.type == 'timestamp') ||
          (existing_field.type === 'datetime' && field.type == 'timestamp'))
      ) {
        field.type = existing_field.type
      }

      // avoid non-effective migration
      // don't distinct int and integer
      // don't distinct int(10) and integer
      if (
        is_sqlite &&
        (((field.type === 'int' || field.type.startsWith('int(')) &&
          existing_field.type == 'integer') ||
          ((existing_field.type === 'int' ||
            existing_field.type.startsWith('int(')) &&
            field.type == 'integer'))
      ) {
        field.type = existing_field.type
      }

      // avoid non-effective migration
      // don't distinct json and text
      // sqlite stores json as text, only the declared type name differs
      if (
        is_sqlite &&
        ((field.type === 'json' && existing_field.type === 'text') ||
          (field.type === 'text' && existing_field.type === 'json'))
      ) {
        field.type = existing_field.type
      }

      // avoid non-effective migration
      // don't distinct enum values ordering
      if (
        field.type.match(/^enum/i) &&
        existing_field.type.match(/^enum/i) &&
        parseEnumValues(field.type).sort().join() ==
          parseEnumValues(existing_field.type).sort().join()
      ) {
        field.type = existing_field.type
      }

      // avoid non-effective migration
      // don't distinct signed and unsigned in postgres
      if (is_postgres || is_sqlite) {
        field.is_unsigned = existing_field.is_unsigned
      }

      // avoid non-effective migration
      // don't distinct varchar and nvarchar in sqlite/mssql
      // mssql knex string() creates nvarchar
      if ((is_sqlite || is_mssql) && field.type != existing_field.type) {
        if (
          field.type.startsWith('nvarchar') &&
          existing_field.type.startsWith('varchar')
        ) {
          field.type = field.type.slice(1)
        } else if (
          field.type.startsWith('varchar') &&
          existing_field.type.startsWith('nvarchar')
        ) {
          existing_field.type = existing_field.type.slice(1)
        }
      }

      if (
        field.type !== existing_field.type ||
        field.is_unsigned !== existing_field.is_unsigned ||
        field.collate !== existing_field.collate
      ) {
        const is_both_enum =
          field.type.match(/^enum/i) && existing_field.type.match(/^enum/i)

        if (is_sqlite && is_both_enum) {
          raw_up_lines.push(alterSqliteEnum(table, field))
          raw_down_lines.unshift(alterSqliteEnum(table, existing_field))
        } else if (is_postgres && is_both_enum) {
          table_up_lines.push(...alterPostgresEnum(table, field))
          table_down_lines.unshift(...alterPostgresEnum(table, existing_field))
        } else if (is_sqlite) {
          raw_up_lines.push(alterSqliteType(table, field))
          raw_down_lines.unshift(alterSqliteType(table, existing_field))
        } else {
          table_up_lines.push(alterType(field, db_client))
          table_down_lines.unshift(alterType(existing_field, db_client))
        }
      }

      if (field.is_primary_key !== existing_field.is_primary_key) {
        table_up_lines.push(alterPrimaryKey(field))
        table_down_lines.unshift(alterPrimaryKey(existing_field))
      }

      if (field.is_unique !== existing_field.is_unique) {
        table_up_lines.push(alterUnique(field))
        table_down_lines.unshift(alterUnique(existing_field))
      }

      if (field.is_null !== existing_field.is_null) {
        if (is_sqlite) {
          raw_up_lines.push(
            alterSqliteNullable(options.parsed_table_list, table.name, field),
          )
          raw_down_lines.unshift(
            alterSqliteNullable(
              options.existing_table_list,
              table.name,
              existing_field,
            ),
          )
        } else {
          table_up_lines.push(alterNullable(field))
          table_down_lines.unshift(alterNullable(existing_field))
        }
      }

      // add foreign key
      if (field.references && !existing_field.references) {
        table_up_lines.push(addForeignKey(field))
        table_down_lines.unshift(dropForeignKey(field))
      }
      // drop foreign key
      else if (!field.references && existing_field.references) {
        table_up_lines.push(dropForeignKey(existing_field))
        table_down_lines.unshift(addForeignKey(existing_field))
      }
      // change foreign key
      else if (
        field.references &&
        existing_field.references &&
        (field.references.table !== existing_field.references.table ||
          field.references.field !== existing_field.references.field)
      ) {
        table_up_lines.push(dropForeignKey(existing_field))
        table_down_lines.unshift(addForeignKey(existing_field))
        table_up_lines.push(addForeignKey(field))
        table_down_lines.unshift(dropForeignKey(field))
      }
    }
    field_list.forEach(field => {
      const { name } = field
      const existing_field = existing_table.field_list.find(
        field => field.name === name,
      )

      // detect new columns
      if (!existing_field) {
        new_columns.push(field)
        return
      }
      compareColumn(field, existing_field)
    })

    // detected removed columns
    existing_table.field_list.forEach(existing_field => {
      const { name } = existing_field
      if (
        name === 'created_at' ||
        name === 'updated_at' ||
        table.field_list.some(field => field.name === name)
      ) {
        return
      }
      removed_columns.push(existing_field)
    })

    // detect renamed fields
    if (
      options.detect_rename &&
      new_columns.length === removed_columns.length
    ) {
      for (let i = 0; i < new_columns.length; i++) {
        const field = new_columns[i]
        const new_field_name = field.name
        const existing_field_name = closest(
          field.name,
          removed_columns.map(existing_field => existing_field.name),
        )
        const j = removed_columns.findIndex(
          existing_field => existing_field.name === existing_field_name,
        )
        const existing_field = removed_columns[j]

        compareColumn({ ...field, name: existing_field_name }, existing_field)

        table_up_lines.push(renameColumn(existing_field_name, new_field_name))
        table_down_lines.unshift(
          renameColumn(new_field_name, existing_field_name),
        )

        new_columns.splice(i, 1)
        removed_columns.splice(j, 1)
        i--
      }
    }

    function addDropColumn(
      field: Field,
      options: {
        table_add_lines: string[]
        table_drop_lines: string[]
        raw_add_lines: string[]
        raw_drop_lines: string[]
      },
    ) {
      if (is_sqlite) {
        /* sqlite version */
        const table = wrapSqliteName(name)
        const col = wrapSqliteName(field.name)

        const { references, is_unique } = field

        const body = toSqliteColumnSql({ ...field, is_unique: false })
        options.raw_add_lines.push(
          `  await knex.raw(${inspect(
            `alter table ${table} add column ${body}`,
          )})`,
        )
        options.raw_drop_lines.unshift(
          references || field.is_unique
            ? `  await knex.schema.alterTable(${table}, table => table.dropColumn(${col}))`
            : `  await knex.raw(${inspect(
                `alter table ${table} drop column ${col}`,
              )})`,
        )

        if (is_unique) {
          options.raw_add_lines.push(
            `  await knex.schema.alterTable(${table}, table => table.unique([${col}]))`,
          )
          options.raw_drop_lines.unshift(
            `  await knex.schema.alterTable(${table}, table => table.dropUnique([${col}]))`,
          )
        }
      } else {
        /* knex version */
        const name = inspect(field.name)
        options.table_add_lines.push(toKnexCreateColumnCode(field, db_client))
        options.table_drop_lines.unshift(`table.dropColumn(${name})`)
      }
    }

    // add new columns
    new_columns.forEach(field => {
      addDropColumn(field, {
        table_add_lines: table_up_lines,
        table_drop_lines: table_down_lines,
        raw_add_lines: raw_up_lines,
        raw_drop_lines: raw_down_lines,
      })
    })

    // drop removed columns
    removed_columns.forEach(existing_field => {
      addDropColumn(existing_field, {
        table_drop_lines: table_up_lines,
        table_add_lines: table_down_lines,
        raw_drop_lines: raw_up_lines,
        raw_add_lines: raw_down_lines,
      })
    })

    // diff composite unique / index keys
    diffCompositeKeys({
      keyType: 'unique',
      existingLists: existing_table.unique_field_lists,
      parsedLists: table.unique_field_lists,
      upLines: table_up_lines,
      downLines: table_down_lines,
    })
    diffCompositeKeys({
      keyType: 'index',
      existingLists: existing_table.index_field_lists,
      parsedLists: table.index_field_lists,
      upLines: table_up_lines,
      downLines: table_down_lines,
    })

    function mergeLines(lines: string[]): string {
      return lines
        .map(line => '    ' + line.trim())
        .join('\n')
        .replace(/\n\n/g, '\n')
    }

    if (table_up_lines.length > 0) {
      up_lines.push(
        `  await knex.schema.alterTable('${name}', table => {
${mergeLines(table_up_lines)}
  })`,
      )
    }
    up_lines.push(...raw_up_lines)

    if (table_down_lines.length > 0) {
      down_lines.unshift(
        `  await knex.schema.alterTable('${name}', table => {
${mergeLines(table_down_lines)}
  })`,
      )
    }
    down_lines.unshift(...raw_down_lines)
  })

  up_lines.push(...tailing_up_lines)
  down_lines.unshift(...leading_down_lines)

  return { up_lines, down_lines }
}

function alterSqliteField(
  table: Table,
  field: Field,
  columnDefinition: string,
  reason: string,
): string {
  const table_name = wrapSqliteName(table.name)
  const field_name = wrapSqliteName(field.name)
  if (!field.is_null) {
    const temp_table = wrapSqliteName(table.name + '_temp')
    const code = `
  // ${reason} for ${table_name}.${field_name}
  {
    await knex.raw(${inspect(`create temp table ${temp_table} as select * from ${table_name}`)})
    await knex.raw(${inspect(`delete from ${table_name}`)})
    await knex.raw(${inspect(`alter table ${table_name} drop column ${field_name}`)})
    await knex.raw(${inspect(`alter table ${table_name} add column ${columnDefinition}`)})
    await knex.raw(${inspect(`insert into ${table_name} select * from ${temp_table}`)})
    await knex.raw(${inspect(`drop table ${temp_table}`)})
  }`
    return '  ' + code.trim()
  }
  const fieldExpr = isClearName(field.name)
    ? `{ ${field.name}: row.${field.name} }`
    : `{ ${inspect(field.name)}: row[${inspect(field.name)}] }`
  const code = `
  // ${reason} for ${table_name}.${field_name}
  {
    const rows = await knex.select(\`id\`, ${field_name}).from(${table_name})
    await knex.raw(${inspect(`alter table ${table_name} drop column ${field_name}`)})
    await knex.raw(${inspect(`alter table ${table_name} add column ${columnDefinition}`)})
    for (let row of rows) {
      await knex(${table_name}).update(${fieldExpr}).where({ id: row.id })
    }
  }`
  return '  ' + code.trim()
}
function alterSqliteType(table: Table, field: Field): string {
  const body = toSqliteColumnSql({ ...field, is_unique: false })
  return alterSqliteField(table, field, body, 'alter type')
}
function alterSqliteEnum(table: Table, field: Field): string {
  const col = wrapSqliteName(field.name)
  const values = field.type.replace(/enum/i, '')
  const columnDefinition = field.is_null
    ? `${col} text null check (${col} in ${values})`
    : `${col} text not null check (${col} in ${values})`
  return alterSqliteField(table, field, columnDefinition, 'alter enum')
}
function alterSqliteNullable(
  allTables: Table[],
  tableName: string,
  field: Field,
): string {
  const db_client = 'better-sqlite3'

  const table = allTables.find(table => table.name == tableName)
  if (!table) {
    throw new Error('table not found, name: ' + tableName)
  }

  const involvedTables: Table[] = [table]

  function scanDeps(tableName: string) {
    for (const table of allTables) {
      if (involvedTables.includes(table)) continue
      for (const field of table.field_list) {
        if (field.references?.table == tableName) {
          involvedTables.push(table)
          scanDeps(table.name)
          break
        }
      }
    }
  }
  scanDeps(tableName)

  function genCreateTable(table: Table): string {
    const code = toKnexCreateTableCode(table, db_client)
    const lines = code.split('\n').slice(1)
    lines.forEach((line, i) => {
      if (i == 0) {
        lines[i] = line.slice(2)
      } else {
        lines[i] = '  ' + line
      }
    })
    return lines.join('\n')
  }

  const code = `
  {
    // alter column (${table.name}.${field.name}) to be ${field.is_null ? 'nullable' : 'non-nullable'}

    ${involvedTables.map(table => `let ${table.name}_rows = await knex.select('*').from('${table.name}')`).join('\n    ')}

    ${involvedTables
      .slice()
      .reverse()
      .map(table => `await knex.schema.dropTable('${table.name}')`)
      .join('\n    ')}

    ${involvedTables.map(genCreateTable).join('\n    ')}

    ${involvedTables
      .map(
        table => `for (let row of ${table.name}_rows) {
      await knex.insert(row).into('${table.name}')
    }`,
      )
      .join('\n    ')}
  }`
  return code
}
function alterPostgresEnum(table: Table, field: Field): string[] {
  const lines: string[] = []
  const name = `${table.name}_${field.name}_check`
  const values = field.type.replace(/enum/i, '')
  lines.push(`table.dropChecks('${name}')`)
  lines.push(
    `table.check(\`"${field.name}" in ${values}\`, undefined, '${name}')`,
  )
  return lines
}
function alterType(field: Field, db_client: string): string {
  let code = 'table'
  code += toKnexCreateColumnTypeCode(field, db_client)
  code += toKnexNullableCode(field)
  code += toKnexDefaultValueCode(field)
  if (field.collate) {
    code += `.collate('${field.collate}')`
  }
  code += '.alter()'
  return code
}
function alterPrimaryKey(field: Field): string {
  if (field.is_unique) {
    return `table.primary([${inspect(field.name)}])`
  } else {
    return `table.dropPrimary([${inspect(field.name)}])`
  }
}
function alterUnique(field: Field): string {
  if (field.is_unique) {
    return `table.unique([${inspect(field.name)}])`
  } else {
    return `table.dropUnique([${inspect(field.name)}])`
  }
}
function diffCompositeKeys({
  keyType,
  existingLists,
  parsedLists,
  upLines,
  downLines,
}: {
  keyType: 'unique' | 'index'
  existingLists: string[][]
  parsedLists: string[][]
  upLines: string[]
  downLines: string[]
}) {
  const [removed, added] = diffArrayOfArrays({
    existingLists,
    parsedLists,
  })
  const add = (fields: string[]) =>
    `table.${keyType}([${fields.map(field => inspect(field)).join(', ')}])`
  const drop = (fields: string[]) =>
    `table.drop${keyType === 'unique' ? 'Unique' : 'Index'}([${fields
      .map(field => inspect(field))
      .join(', ')}])`
  for (const fields of added) {
    upLines.push(add(fields))
    downLines.unshift(drop(fields))
  }
  for (const fields of removed) {
    upLines.push(drop(fields))
    downLines.unshift(add(fields))
  }
}
function diffArrayOfArrays({
  existingLists,
  parsedLists,
}: {
  existingLists: string[][]
  parsedLists: string[][]
}): [string[][], string[][]] {
  const existingSet = new Set(existingLists.map(toKey))
  const parsedSet = new Set(parsedLists.map(toKey))

  const removed: string[][] = []
  const added: string[][] = []

  for (const fields of existingLists) {
    if (parsedSet.has(toKey(fields))) continue
    removed.push(fields)
  }

  for (const fields of parsedLists) {
    if (existingSet.has(toKey(fields))) continue
    added.push(fields)
  }

  return [removed, added]
}
function toKey(fields: string[]) {
  return JSON.stringify(fields)
}
function alterNullable(field: Field): string {
  if (field.is_null) {
    return `table.setNullable(${inspect(field.name)})`
  } else {
    return `table.dropNullable(${inspect(field.name)})`
  }
}
function addForeignKey(field: Field): string {
  if (!field.references) {
    return ''
  }
  return `table.foreign(${inspect(field.name)}).references(${inspect(
    field.references.table + '.' + field.references.field,
  )})`
}
function dropForeignKey(field: Field): string {
  return `table.dropForeign(${inspect(field.name)})`
}
function renameColumn(from: string, to: string): string {
  return `table.renameColumn(${inspect(from)}, ${inspect(to)})`
}

async function loadTableList(
  knex: KnexType,
  db_client: string,
): Promise<Table[]> {
  if (db_client.includes('sqlite')) {
    const rows: Array<{ name: string; sql: string; type: string }> =
      await knex.raw(/* sql */ `select name, sql, type from sqlite_master`)
    return parseTableSchema(rows)
  }

  if (db_client === 'pg' || db_client.includes('postgres')) {
    return await scanPGTableSchema(knex)
  }

  if (db_client.includes('mysql')) {
    return await scanMysqlTableSchema(knex)
  }

  if (db_client.includes('mssql')) {
    return await scanMssqlTableSchema(knex)
  }

  throw new Error('unknown db_client: ' + db_client)
}

async function checkPendingMigrations(knex: KnexType) {
  const files = readdirSync(migrations_dir)
  if (files.length === 0) {
    return
  }
  const status = await knex.migrate.status().catch(async e => {
    const hasTable = await knex.schema.hasTable('knex_migrations')
    if (!hasTable) {
      return -files.length
    }
    throw e
  })
  if (status === 0) {
    return
  }

  console.error('Error: not migrated to latest version.')
  console.error(
    "Please run 'npx knex migrate:latest' first, then re-run this auto-migrate command.",
  )
  process.exit(1)
}

const log = console.error.bind(console)

function wrapSqliteName(name: string) {
  name = unwrapQuotedName(name)
  return '`' + name + '`'
}

function isClearName(name: string) {
  return inspect({ [name]: 1 }) == `{ ${name}: 1 }`
}
