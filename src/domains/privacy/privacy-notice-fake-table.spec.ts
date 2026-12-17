// Test helper only (spec 0078): a small in-memory stand in for prisma.privacyNoticeVersion and $transaction, with the
// two database rules the notices rely on: at most one draft per audience (the partial unique index), and `updatedAt`
// that moves on every update. Only the query shapes PrivacyNoticeRepository uses are understood.
type Row = {
  id: string
  audience: string
  contentEl: string
  contentEn: string
  createdAt: Date
  updatedAt: Date
  approvedAt: Date | null
  approvedByUserId: string | null
  showAgain: boolean
}

type Where = Record<string, unknown>

export class FakePrivacyDatabase {
  rows: Row[] = []
  // Every write goes through here, so a test can see that a read wrote nothing.
  writes = 0
  admins: Record<string, { id: string; email: string; username: string | null; displayName: string | null }> = {
    'admin-1': { id: 'admin-1', email: 'maria@coop.gr', username: null, displayName: null },
    'admin-2': { id: 'admin-2', email: 'nikos@coop.gr', username: null, displayName: 'Nikos' },
  }
  lockTaken = 0
  private clock = Date.parse('2026-12-01T10:00:00.000Z')
  private counter = 0

  // Each call returns a later moment, as the database's clock would.
  private tick(): Date {
    this.clock += 1000
    return new Date(this.clock)
  }

  private matches(row: Row, where: Where): boolean {
    return Object.entries(where).every(([key, wanted]) => {
      const actual = (row as unknown as Record<string, unknown>)[key]
      if (wanted === null) return actual === null
      if (wanted instanceof Date) return actual instanceof Date && actual.getTime() === wanted.getTime()
      if (typeof wanted === 'object') {
        const condition = wanted as { not?: unknown }
        if ('not' in condition) return actual !== condition.not
      }
      return actual === wanted
    })
  }

  private insert(data: { audience: string; contentEl: string; contentEn: string }): Row {
    const row: Row = {
      id: `version-${++this.counter}`,
      audience: data.audience,
      contentEl: data.contentEl,
      contentEn: data.contentEn,
      createdAt: this.tick(),
      updatedAt: this.tick(),
      approvedAt: null,
      approvedByUserId: null,
      showAgain: false,
    }
    this.writes++
    this.rows.push(row)
    return { ...row }
  }

  private withAdmin(row: Row, include?: unknown): unknown {
    if (!include) return { ...row }
    return { ...row, approvedBy: row.approvedByUserId ? this.admins[row.approvedByUserId] ?? null : null }
  }

  private sorted(rows: Row[], orderBy?: { approvedAt?: 'asc' | 'desc' }): Row[] {
    if (!orderBy?.approvedAt) return rows
    const sign = orderBy.approvedAt === 'asc' ? 1 : -1
    return [...rows].sort((a, b) => sign * ((a.approvedAt?.getTime() ?? 0) - (b.approvedAt?.getTime() ?? 0)))
  }

  // The object the repository calls as `this.prisma`.
  readonly prisma = {
    privacyNoticeVersion: {
      count: async ({ where }: { where: Where }) => this.rows.filter((row) => this.matches(row, where)).length,
      createMany: async ({ data }: { data: { audience: string; contentEl: string; contentEn: string }[] }) => {
        let count = 0
        for (const item of data) {
          if (this.rows.some((row) => row.audience === item.audience && row.approvedAt === null)) continue
          this.insert(item)
          count++
        }
        return { count }
      },
      create: async ({ data }: { data: { audience: string; contentEl: string; contentEn: string } }) => {
        if (this.rows.some((row) => row.audience === data.audience && row.approvedAt === null)) {
          // The same name and code a real Prisma unique violation carries.
          throw Object.assign(new Error('Unique constraint failed'), {
            name: 'PrismaClientKnownRequestError',
            code: 'P2002',
          })
        }
        return this.insert(data)
      },
      findFirst: async (args: { where: Where; orderBy?: { approvedAt?: 'asc' | 'desc' }; select?: unknown }) => {
        const found = this.sorted(
          this.rows.filter((row) => this.matches(row, args.where)),
          args.orderBy
        )[0]
        if (!found) return null
        return args.select ? { id: found.id } : { ...found }
      },
      findMany: async (args: { where: Where; orderBy?: { approvedAt?: 'asc' | 'desc' }; include?: unknown }) =>
        this.sorted(
          this.rows.filter((row) => this.matches(row, args.where)),
          args.orderBy
        ).map((row) => this.withAdmin(row, args.include)),
      findUnique: async ({ where }: { where: { id: string } }) => {
        const found = this.rows.find((row) => row.id === where.id)
        return found ? { ...found } : null
      },
      findUniqueOrThrow: async ({ where, include }: { where: { id: string }; include?: unknown }) => {
        const found = this.rows.find((row) => row.id === where.id)
        if (!found) throw new Error('not found')
        return this.withAdmin(found, include)
      },
      updateMany: async ({ where, data }: { where: Where; data: Partial<Row> }) => {
        const hits = this.rows.filter((row) => this.matches(row, where))
        for (const row of hits) {
          Object.assign(row, data, { updatedAt: this.tick() })
          this.writes++
        }
        return { count: hits.length }
      },
    },
    $transaction: async (work: (tx: unknown) => Promise<unknown>) => work(this.prisma),
    $executeRaw: async () => {
      this.lockTaken++
      return 0
    },
  }

  // Read a row without going through the repository, to see what is really stored.
  stored(id: string): Row | undefined {
    return this.rows.find((row) => row.id === id)
  }
}
