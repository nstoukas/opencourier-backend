import { Prisma } from '@prisma/types'

// Test fixtures for spec 0078 (row 46), with no test of their own (Jest runs only `*.active.spec.ts`).
//
// Some of the erasing is raw SQL. This reads the few forms of SQL it uses and answers them from the fake database's
// rows, so a test asks "which rows are gone?" instead of comparing SQL text, and a condition left out of a statement
// changes the answer. Anything it does not know throws, so it can never pass a statement it misread. It is no proof of
// what Postgres does: the same statements were run once on a throwaway copy of the real database, with the same answers.

export type SqlRow = Record<string, unknown> & { id: string }

// What this needs from the fake database.
export interface SqlTables {
  rows(table: string): SqlRow[]
  remove(table: string, row: SqlRow): void
  // Called for each row a SELECT … FOR UPDATE locks, before it is read again.
  lock(model: string, id: string): void
  // Called before a write, with a name for the log.
  write(name: string): void
}

// The rows in reach, by the name the SQL calls them: `"old"`, `"DeliveryQuote"`. The innermost one is last.
type Scope = { name: string; row: SqlRow }[]

const tableOf = (model: string) => model.charAt(0).toLowerCase() + model.slice(1)

// The same few pieces of text are read once per row, so what they come to is remembered.
const CUTS = new Map<string, string[]>()

// Cuts `sql` at every `separator` that is outside brackets.
function cut(sql: string, separator: string): string[] {
  const key = `${separator}|${sql}`
  const known = CUTS.get(key)
  if (known) return known
  const parts = cutNow(sql, separator)
  CUTS.set(key, parts)
  return parts
}

function cutNow(sql: string, separator: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < sql.length; i++) {
    if (sql[i] === '(') depth++
    if (sql[i] === ')') depth--
    if (depth === 0 && sql.startsWith(separator, i)) {
      parts.push(sql.slice(start, i).trim())
      start = i + separator.length
      i = start - 1
    }
  }
  return [...parts, sql.slice(start).trim()]
}

// `(a AND b)` without its outer brackets; `(a) OR (b)` stays as it is.
function unwrap(sql: string): string {
  const text = sql.trim()
  if (!text.startsWith('(') || !text.endsWith(')')) return text
  let depth = 0
  for (let i = 0; i < text.length - 1; i++) {
    if (text[i] === '(') depth++
    if (text[i] === ')') depth--
    if (depth === 0) return text
  }
  return unwrap(text.slice(1, -1))
}

class Statement {
  // What `IN (SELECT …)` answered. Such a SELECT reads only its own rows, so like the database it is run once.
  private readonly lists = new Map<string, unknown[]>()

  constructor(private readonly tables: SqlTables, private readonly values: unknown[]) {}

  // ---- Conditions and values ----

  private column(name: string, scope: Scope, of?: string): unknown {
    const found = of ? scope.filter((s) => s.name === of) : scope.slice(-1)
    const row = found[found.length - 1]?.row
    if (!row) throw new Error(`The fake database has no ${of} in reach`)
    if (!(name in row)) throw new Error(`The test row ${row.id} has no ${name}`)
    const value = row[name] ?? null
    return value instanceof Date ? value.getTime() : value
  }

  private value(sql: string, scope: Scope): unknown {
    const text = unwrap(sql).replace(/::(text|int)$/, '')
    let match: RegExpExecArray | null
    if (text === 'NULL') return null
    if ((match = /^\$(\d+)$/.exec(text))) {
      const value = this.values[Number(match[1]) - 1]
      return value instanceof Date ? value.getTime() : value
    }
    if ((match = /^'([^']*)'$/.exec(text))) return match[1]
    // A value turned into one of the database's own types: here it stays the text it is.
    if ((match = /^CAST\((\$\d+) AS "\w+"\)$/.exec(text))) return this.value(match[1] ?? '', scope)
    if ((match = /^"(\w+)"\."(\w+)"$/.exec(text))) return this.column(match[2] ?? '', scope, match[1])
    if ((match = /^"(\w+)"$/.exec(text))) return this.column(match[1] ?? '', scope)
    if ((match = /^"(\w+)"->>'(\w+)'$/.exec(text))) {
      const json = this.column(match[1] ?? '', scope) as Record<string, unknown> | null
      const value = json?.[match[2] ?? '']
      return value === undefined || value === null ? null : String(value)
    }
    if (/^NOW\(\)( AT TIME ZONE 'UTC')?$/.test(text)) return Date.now()
    if ((match = /^(.+) - make_interval\((mins|hours) => (\$\d+)::int\)$/.exec(text))) {
      const unit = match[2] === 'mins' ? 60 * 1000 : 60 * 60 * 1000
      return (this.value(match[1] ?? '', scope) as number) - unit * (this.value(match[3] ?? '', scope) as number)
    }
    // Slice 3 (AC-14): the last digits of a phone, as the database function `oc_search_digits` keeps only its digits.
    // `::int` is required: Prisma sends a number as bigint, and Postgres has no right(text, bigint).
    if ((match = /^right\(oc_search_digits\((.+)\), (\$\d+)::int\)$/.exec(text))) {
      const digits = String(this.value(match[1] ?? '', scope) ?? '').replace(/[^0-9]/g, '')
      const count = this.value(match[2] ?? '', scope) as number
      return count > 0 ? digits.slice(-count) : ''
    }
    // Only what it stands for matters here: the text of the point.
    if ((match = /^ST_GeomFromText\((\$\d+), 4326\)$/.exec(text))) return this.value(match[1] ?? '', scope)
    throw new Error(`The fake database can't read the value: ${text}`)
  }

  private compare(left: unknown, operator: string, right: unknown): boolean {
    // As in SQL, a comparison with an empty value is never true.
    if (left === null || right === null) return false
    const [a, b] = [left, right] as [number, number]
    if (operator === '=') return a === b
    if (operator === '<>') return a !== b
    if (operator === '<') return a < b
    if (operator === '>') return a > b
    throw new Error(`The fake database does not know the operator ${operator}`)
  }

  holds(sql: string, scope: Scope): boolean {
    const text = unwrap(sql)
    const either = cut(text, ' OR ')
    if (either.length > 1) return either.some((part) => this.holds(part, scope))
    const all = cut(text, ' AND ')
    if (all.length > 1) return all.every((part) => this.holds(part, scope))

    let match: RegExpExecArray | null
    if ((match = /^NOT (EXISTS \(.+\))$/.exec(text))) return !this.holds(match[1] ?? '', scope)
    if ((match = /^EXISTS \((.+)\)$/.exec(text))) return this.select(match[1] ?? '', scope).length > 0
    if ((match = /^(.+) IS (NOT )?NULL$/.exec(text))) {
      return (this.value(match[1] ?? '', scope) === null) === (match[2] === undefined)
    }
    if ((match = /^(\S+) IN \((.+)\)$/.exec(text))) {
      const wanted = this.value(match[1] ?? '', scope)
      const inner = match[2] ?? ''
      if (inner.startsWith('SELECT')) {
        const list = this.lists.get(inner) ?? this.select(inner, []).map((row) => Object.values(row)[0])
        this.lists.set(inner, list)
        return list.includes(wanted)
      }
      return cut(inner, ',').some((part) => this.value(part, scope) === wanted)
    }
    // `(a, b) > (c, d)`: by the first, and by the second when the first are equal.
    if ((match = /^\(([^()]+), ([^()]+)\) > \(([^()]+), ([^()]+)\)$/.exec(text))) {
      const [a, b, c, d] = match.slice(1).map((part) => this.value(part, scope)) as [number, string, number, string]
      return a > c || (a === c && b > d)
    }
    for (const operator of ['<>', '=', '<', '>']) {
      const sides = cut(text, ` ${operator} `)
      if (sides.length === 2) {
        return this.compare(this.value(sides[0] ?? '', scope), operator, this.value(sides[1] ?? '', scope))
      }
    }
    throw new Error(`The fake database can't read the condition: ${text}`)
  }

  // ---- Statements ----

  select(sql: string, outer: Scope): Record<string, unknown>[] {
    const [read = '', ...fromParts] = cut(sql, ' FROM ')
    const [rest = '', ...locked] = cut(fromParts.join(' FROM '), ' FOR UPDATE')
    const [beforeLimit = '', limit] = cut(rest, ' LIMIT ')
    const [beforeOrder = '', order] = cut(beforeLimit, ' ORDER BY ')
    const [from = '', ...where] = cut(beforeOrder, ' WHERE ')
    const [, model = '', alias] = /^"(\w+)"(?: AS "(\w+)")?$/.exec(from) ?? []
    if (!model) throw new Error(`The fake database can't read: ${sql}`)
    const name = alias ?? model
    const scopeOf = (row: SqlRow): Scope => [...outer, { name, row }]

    let rows = this.tables
      .rows(tableOf(model))
      .filter((row) => where.length === 0 || this.holds(where.join(' WHERE '), scopeOf(row)))
    if (order) {
      const keys = cut(order, ', ').map((key) => {
        const [, by = '', descending] = /^(\S+?)( DESC)?$/.exec(key) ?? []
        return { by, sign: descending ? -1 : 1 }
      })
      rows = [...rows].sort((a, b) => {
        for (const { by, sign } of keys) {
          const [x, y] = [this.value(by, scopeOf(a)), this.value(by, scopeOf(b))] as [number, number]
          if (x !== y) return (x < y ? -1 : 1) * sign
        }
        return 0
      })
    }
    if (limit) rows = rows.slice(0, this.value(limit, outer) as number)
    if (locked.length > 0) {
      rows.forEach((row) => this.tables.lock(model, row.id))
      rows = rows.flatMap((row) => this.tables.rows(tableOf(model)).filter((now) => now.id === row.id))
    }

    const distinct = /^SELECT DISTINCT ON \("(\w+)"\) (.+)$/.exec(read)
    if (distinct) {
      const seen = new Set<unknown>()
      rows = rows.filter((row) => !seen.has(row[distinct[1] ?? '']) && seen.add(row[distinct[1] ?? '']))
    }
    const columns = cut(distinct?.[2] ?? read.replace(/^SELECT /, ''), ', ')
    if (columns[0]?.startsWith('COUNT(*)')) return [{ count: rows.length }]
    return rows.map((row) =>
      Object.fromEntries(
        columns.map((column) => {
          const [expression = '', as] = cut(column, ' AS ')
          const plain = /"(\w+)"(?:::text)?$/.exec(expression)?.[1]
          const asks = /EXISTS \(| IS (NOT )?NULL/.test(expression)
          const value =
            expression === '1'
              ? 1
              : asks
              ? this.holds(expression, scopeOf(row))
              : // The stored value itself, so a date stays a Date.
                row[plain ?? ''] ?? this.value(expression, scopeOf(row))
          return [as ? as.replace(/"/g, '') : plain ?? expression, value]
        })
      )
    )
  }

  update(sql: string): number {
    const [, model = '', set = '', where = ''] = /^UPDATE "(\w+)" SET (.+?) WHERE (.+)$/.exec(sql) ?? []
    const changes = cut(set, ', ').map((part) => {
      const [, column = '', value = ''] = /^"(\w+)" = (.+)$/.exec(part) ?? []
      if (!column) throw new Error(`The fake database can't read: ${sql}`)
      return { column, value }
    })
    // Emptying a column that names something about to go is logged by that column: `locationNote.empty locationId`.
    const [first] = changes
    const emptied = changes.length === 1 && first?.value === 'NULL' && where.startsWith(`"${first.column}" =`)
    this.tables.write(`${tableOf(model)}.${emptied ? `empty ${first.column}` : 'sql update'}`)
    const rows = this.tables.rows(tableOf(model)).filter((row) => this.holds(where, [{ name: model, row }]))
    for (const row of rows) {
      for (const { column, value } of changes) {
        const read = this.value(value, [{ name: model, row }])
        row[column] = read !== null && value.startsWith('NOW()') ? new Date(read as number) : read
      }
    }
    return rows.length
  }

  remove(sql: string): number {
    const [, model = '', where = ''] = /^DELETE FROM "(\w+)" WHERE (.+)$/.exec(sql) ?? []
    this.tables.write(`${tableOf(model)}.sql delete`)
    const rows = this.tables.rows(tableOf(model)).filter((row) => this.holds(where, [{ name: model, row }]))
    rows.forEach((row) => this.tables.remove(tableOf(model), row))
    return rows.length
  }
}

// `query.text` numbers the values ($1, $2, …), pieces of SQL put inside pieces included.
function plainText(query: Prisma.Sql): string {
  return query.text
    .replace(/--[^\n]*/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\( /g, '(')
    .replace(/ \)/g, ')')
    .trim()
}

export function readSql(tables: SqlTables, query: Prisma.Sql): Record<string, unknown>[] {
  const sql = plainText(query)
  if (!sql.startsWith('SELECT ')) throw new Error(`Unknown SQL: ${sql}`)
  return new Statement(tables, query.values).select(sql, [])
}

export function writeSql(tables: SqlTables, query: Prisma.Sql): number {
  const sql = plainText(query)
  const statement = new Statement(tables, query.values)
  if (sql.startsWith('UPDATE ')) return statement.update(sql)
  if (sql.startsWith('DELETE ')) return statement.remove(sql)
  throw new Error(`Unknown SQL: ${sql}`)
}
