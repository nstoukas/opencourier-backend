import { Injectable } from '@nestjs/common'
import {
  DataRequest,
  DataRequestAction,
  EnumDataRequestActionKind,
  EnumDataRequestKind,
  EnumDataRequestOutcome,
  EnumDataRequestRefusalReason,
  EnumDataRequestStatus,
  EnumErasedRecordType,
  ErasedRecord,
  Prisma,
} from '@prisma/types'
import { ADMIN_LABEL_SELECT, AdminLabelSource } from 'src/domains/user/admin-label'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'

// Numbers only, by what they count. Never a name, a phone or an id (spec 0078, AC-20).
export type ActionCounts = Record<string, number>

const REQUEST_INCLUDE = {
  courier: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      deactivatedAt: true,
      personalErasedAt: true,
      user: { select: { language: true } },
    },
  },
  partner: {
    select: { id: true, name: true, disabledAt: true, personalErasedAt: true, user: { select: { language: true } } },
  },
  closedBy: { select: ADMIN_LABEL_SELECT },
} satisfies Prisma.DataRequestInclude

// `GetPayload` is the row with the relations the include above reads.
export type DataRequestRow = Prisma.DataRequestGetPayload<{ include: typeof REQUEST_INCLUDE }>
export type DataRequestActionRow = DataRequestAction & { adminUser: AdminLabelSource | null }

export type ErasedRecordKey = { recordType: EnumErasedRecordType; recordId: string }
// `&` joins two types: a record's key, and the day it was erased.
export type ErasedRecordEntry = ErasedRecordKey & { erasedAt: Date }

// A rider's login, chat and notes, and a restaurant's login, chat and saved customers, are erased the moment an admin
// runs the request, but their record gets its `erasedAt` only when the name goes too, years later (AC-11, AC-19).
const PERSON_RECORDS: EnumErasedRecordType[] = [EnumErasedRecordType.COURIER, EnumErasedRecordType.PARTNER]

// What `lastErasedAt` needs: the record's own date, and the last time an admin ran the erase of its request.
const ERASE_DATES_SELECT = {
  recordType: true,
  recordId: true,
  erasedAt: true,
  request: {
    select: {
      actions: {
        where: { action: EnumDataRequestActionKind.ERASED },
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { createdAt: true },
      },
    },
  },
} satisfies Prisma.ErasedRecordSelect

type EraseDatesRow = Prisma.ErasedRecordGetPayload<{ select: typeof ERASE_DATES_SELECT }>

// Spec 0078 (AC-13 to AC-20): people's requests about their data, every act on them, and the list of records each one
// asked to erase. No log line here: a Prisma error can repeat a customer's phone.
@Injectable()
export class DataRequestRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  // `timeoutMs`: a customer's list can hold many records, more than Prisma's 5 seconds allow.
  async inTransaction<T>(work: (tx: Prisma.TransactionClient) => Promise<T>, timeoutMs?: number): Promise<T> {
    return this.prisma.$transaction(work, timeoutMs ? { timeout: timeoutMs } : undefined)
  }

  async create(data: Prisma.DataRequestUncheckedCreateInput, adminUserId: string): Promise<DataRequestRow> {
    return this.prisma.dataRequest.create({
      data: { ...data, actions: { create: { adminUserId, action: EnumDataRequestActionKind.OPENED } } },
      include: REQUEST_INCLUDE,
    })
  }

  async findById(id: string): Promise<DataRequestRow | null> {
    return this.prisma.dataRequest.findUnique({ where: { id }, include: REQUEST_INCLUDE })
  }

  // Locks the request until the transaction ends, so two admins acting on it at once go one after the other, and the
  // second one sees what the first one did.
  async findLocked(id: string, tx: Prisma.TransactionClient): Promise<DataRequest | null> {
    await tx.$queryRaw`SELECT "id" FROM "DataRequest" WHERE "id" = ${id} FOR UPDATE`
    return tx.dataRequest.findUnique({ where: { id } })
  }

  async subjectExists(subject: { courierId?: string | null; partnerId?: string | null }): Promise<boolean> {
    if (subject.courierId) return (await this.prisma.courier.count({ where: { id: subject.courierId } })) > 0
    if (subject.partnerId) return (await this.prisma.partner.count({ where: { id: subject.partnerId } })) > 0
    return false
  }

  // Open requests by due date, the most urgent first; closed ones by the day they closed, the newest first.
  async list(
    status: EnumDataRequestStatus,
    page: number,
    perPage: number
  ): Promise<{ rows: DataRequestRow[]; total: number }> {
    const where = { status }
    const rows = await this.prisma.dataRequest.findMany({
      where,
      include: REQUEST_INCLUDE,
      orderBy:
        status === EnumDataRequestStatus.OPEN
          ? [{ dueAt: 'asc' }, { id: 'asc' }]
          : [{ closedAt: 'desc' }, { id: 'asc' }],
      take: perPage,
      skip: (page - 1) * perPage,
    })
    return { rows, total: await this.prisma.dataRequest.count({ where }) }
  }

  // AC-13: what the sidebar counts.
  async countDue(now: Date, soon: Date): Promise<{ dueSoon: number; overdue: number }> {
    const status = EnumDataRequestStatus.OPEN
    return {
      dueSoon: await this.prisma.dataRequest.count({ where: { status, dueAt: { gte: now, lte: soon } } }),
      overdue: await this.prisma.dataRequest.count({ where: { status, dueAt: { lt: now } } }),
    }
  }

  // ---- The acts (AC-20) ----

  async record(
    requestId: string,
    adminUserId: string,
    action: EnumDataRequestActionKind,
    counts: ActionCounts | null = null,
    tx: Prisma.TransactionClient = this.prisma
  ): Promise<void> {
    await tx.dataRequestAction.create({
      data: { requestId, adminUserId, action, ...(counts ? { counts } : {}) },
    })
  }

  async findActions(requestId: string): Promise<DataRequestActionRow[]> {
    return this.prisma.dataRequestAction.findMany({
      where: { requestId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: { adminUser: { select: ADMIN_LABEL_SELECT } },
    })
  }

  async hasActionSince(
    requestId: string,
    adminUserId: string,
    action: EnumDataRequestActionKind,
    since: Date
  ): Promise<boolean> {
    const where = { requestId, adminUserId, action, createdAt: { gte: since } }
    return (await this.prisma.dataRequestAction.count({ where })) > 0
  }

  // Row 296: locks the rider or the restaurant a request is about, before the request itself is locked. A return
  // (reactivate, enable) holds the person and then closes their requests, so every path takes the two in this order; if one
  // took them the other way round, each could wait for the other for ever. Whom a request is about never changes.
  async lockPersonOf(id: string, tx: Prisma.TransactionClient): Promise<void> {
    const request = await tx.dataRequest.findUnique({ where: { id }, select: { courierId: true, partnerId: true } })
    if (request?.courierId) await tx.$queryRaw`SELECT "id" FROM "Courier" WHERE "id" = ${request.courierId} FOR UPDATE`
    if (request?.partnerId) await tx.$queryRaw`SELECT "id" FROM "Partner" WHERE "id" = ${request.partnerId} FOR UPDATE`
  }

  async confirmIdentity(id: string, now: Date, tx: Prisma.TransactionClient): Promise<void> {
    await tx.dataRequest.update({ where: { id }, data: { identityConfirmedAt: now } })
  }

  // The customer's phone goes with the closing (a CHECK in the database refuses a closed request that holds one).
  async close(
    id: string,
    end: {
      outcome: EnumDataRequestOutcome
      refusalReason: EnumDataRequestRefusalReason | null
      closedAt: Date
      closedByUserId: string
    },
    tx: Prisma.TransactionClient
  ): Promise<void> {
    await tx.dataRequest.update({
      where: { id },
      data: { ...end, status: EnumDataRequestStatus.CLOSED, phone: null },
    })
  }

  // ---- The records a request asked to erase (AC-17) ----

  // Puts these records on the request's list, waiting. One that an earlier request already named moves to this one and
  // waits again: a person who came back and asks once more is erased once more. `erasedAt` is given when nothing is left to
  // wait for; then the records are on the list as erased.
  async addRecords(
    requestId: string,
    records: ErasedRecordKey[],
    tx: Prisma.TransactionClient,
    erasedAt: Date | null = null
  ): Promise<void> {
    // Always in the same order, so two requests listing the same records at once wait for each other, never deadlock.
    const ordered = [...records].sort((a, b) =>
      a.recordType === b.recordType ? a.recordId.localeCompare(b.recordId) : a.recordType.localeCompare(b.recordType)
    )
    for (const { recordType, recordId } of ordered) {
      await tx.erasedRecord.upsert({
        where: { recordType_recordId: { recordType, recordId } },
        create: { requestId, recordType, recordId, erasedAt },
        update: { requestId, erasedAt },
      })
    }
  }

  // The next records still waiting, by id after `afterId`; of one request, or of all of them (the nightly job).
  async findWaiting(
    types: EnumErasedRecordType[],
    requestId: string | null,
    afterId: string | null,
    take: number
  ): Promise<ErasedRecord[]> {
    return this.prisma.erasedRecord.findMany({
      where: {
        erasedAt: null,
        recordType: { in: types },
        ...(requestId ? { requestId } : {}),
        ...(afterId ? { id: { gt: afterId } } : {}),
      },
      orderBy: { id: 'asc' },
      take,
    })
  }

  // AC-28: every record erased since `since`: its type, its id and when. A rider or a restaurant counts from the moment
  // the admin ran the request, not from the last step years later.
  async findErasedSince(since: Date): Promise<ErasedRecordEntry[]> {
    const runSince = { action: EnumDataRequestActionKind.ERASED, createdAt: { gte: since } }
    const rows = await this.prisma.erasedRecord.findMany({
      where: {
        OR: [
          { erasedAt: { gte: since } },
          { recordType: { in: PERSON_RECORDS }, request: { actions: { some: runSince } } },
        ],
      },
      select: ERASE_DATES_SELECT,
      orderBy: [{ recordType: 'asc' }, { recordId: 'asc' }],
    })
    return rows.flatMap((row) => {
      const erasedAt = lastErasedAt(row)
      // The condition leaves no empty date; this only tells TypeScript so.
      return erasedAt ? [{ recordType: row.recordType, recordId: row.recordId, erasedAt }] : []
    })
  }

  // When this record was last erased on request, as this database knows it (the same date as on the list). Null: never,
  // or it waits again.
  async findErasedAt({ recordType, recordId }: ErasedRecordKey): Promise<Date | null> {
    const row = await this.prisma.erasedRecord.findUnique({
      where: { recordType_recordId: { recordType, recordId } },
      select: ERASE_DATES_SELECT,
    })
    return row ? lastErasedAt(row) : null
  }

  // Answers false when another run had marked it first.
  async markErased(id: string, now: Date): Promise<boolean> {
    const { count } = await this.prisma.erasedRecord.updateMany({
      where: { id, erasedAt: null },
      data: { erasedAt: now },
    })
    return count > 0
  }

  async countRecords(
    requestId: string,
    tx: Prisma.TransactionClient = this.prisma
  ): Promise<{ erased: number; waiting: number }> {
    return {
      erased: await tx.erasedRecord.count({ where: { requestId, erasedAt: { not: null } } }),
      waiting: await tx.erasedRecord.count({ where: { requestId, erasedAt: null } }),
    }
  }
}

// Row 296: a rider or a restaurant came back, so what they asked to erase before is over (operator, 19 December).
// The record that waits for their name is settled: the later step must not take the name if they leave again without
// asking. It stays, dated by the run that erased them, because the erased list and erase again read it to know that the
// erase happened (decisions 46.73, 46.78).
// Every erase request of theirs still open is closed as withdrawn, run or not, in the name of the admin who brought them
// back: none of them can be run later, and nobody reads one as done (AC-20). Other kinds of request stay open.
// Called with the person's row already locked; a request is only ever locked after it (see `lockPersonOf`).
export async function settleErasedPerson(
  tx: Prisma.TransactionClient,
  recordType: 'COURIER' | 'PARTNER',
  recordId: string,
  adminUserId: string,
  now: Date
): Promise<void> {
  const waiting = await tx.erasedRecord.findFirst({
    where: { recordType, recordId, erasedAt: null },
    select: { id: true, createdAt: true, ...ERASE_DATES_SELECT },
  })
  if (waiting) {
    // The run is recorded in the same transaction as the record, so there always is one; `createdAt` only satisfies the type.
    const erasedAt = lastErasedAt(waiting) ?? waiting.createdAt
    await tx.erasedRecord.update({ where: { id: waiting.id }, data: { erasedAt } })
  }
  const open = await tx.dataRequest.findMany({
    where: {
      status: EnumDataRequestStatus.OPEN,
      kind: EnumDataRequestKind.ERASURE,
      ...(recordType === 'COURIER' ? { courierId: recordId } : { partnerId: recordId }),
    },
    orderBy: { id: 'asc' },
    select: { id: true },
  })
  for (const { id } of open) await withdrawIfOpen(tx, id, adminUserId, now)
}

// Closes one request as withdrawn, with its act on record. Nothing happens when another admin closed it meanwhile.
async function withdrawIfOpen(tx: Prisma.TransactionClient, id: string, adminUserId: string, now: Date): Promise<void> {
  const { count } = await tx.dataRequest.updateMany({
    where: { id, status: EnumDataRequestStatus.OPEN },
    data: {
      status: EnumDataRequestStatus.CLOSED,
      outcome: EnumDataRequestOutcome.WITHDRAWN,
      closedAt: now,
      closedByUserId: adminUserId,
    },
  })
  if (count === 0) return
  await tx.dataRequestAction.create({
    data: { requestId: id, adminUserId, action: EnumDataRequestActionKind.CLOSED, counts: { waiting: 0 } },
  })
}

// A delivery, a quote or a saved customer: its own date, empty while it waits. A rider or a restaurant: the later of
// that date and the admin's last run.
function lastErasedAt({ recordType, erasedAt, request }: EraseDatesRow): Date | null {
  if (!PERSON_RECORDS.includes(recordType)) return erasedAt
  const lastRun = request.actions[0]?.createdAt ?? null
  if (!erasedAt || !lastRun) return erasedAt ?? lastRun
  return erasedAt > lastRun ? erasedAt : lastRun
}
