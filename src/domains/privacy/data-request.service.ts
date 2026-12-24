import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common'
import {
  DataRequest,
  EnumDataRequestActionKind,
  EnumDataRequestKind,
  EnumDataRequestOutcome,
  EnumDataRequestRefusalReason,
  EnumDataRequestStatus,
  EnumDataRequestSubjectKind,
  EnumErasedRecordType,
  Prisma,
} from '@prisma/types'
import { INSTANCE_TIMEZONE } from 'src/constants'
import { dayjs } from 'src/core/utils/time'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { languageOf, translate } from 'src/localization/translate'
import { DataCopyRepository } from 'src/persistence/repositories/data-copy.repository'
import {
  ActionCounts,
  DataRequestActionRow,
  DataRequestRepository,
  DataRequestRow,
  ErasedRecordKey,
} from 'src/persistence/repositories/data-request.repository'
import { CustomerMatch, DataSubjectRepository } from 'src/persistence/repositories/data-subject.repository'
import { normalisePhone } from 'src/utils/phone'
import {
  DATA_REQUEST_SENTENCES,
  DataRequestSubject,
  DUE_SOON_DAYS,
  dueAtOf,
  isOpen,
  namesOnePerson,
  outcomeFits,
  reasonIsRuledOut,
  receivedAtOf,
} from './data-request-rules'
import { CopyFormat, CopyLanguage, copyCounts, copyFileName, copyJson, DataCopy } from './data-copy'
import { dataCopyPdf } from './data-copy-pdf'
import { RequestedErasureService } from './requested-erasure.service'

// A look at the same request by the same admin within this time is one look on record, not one per page load (AC-13).
export const SEARCH_RECORDED_ONCE_PER_MINUTES = 60

// Writing a customer's list reads and writes one row per record; give it more than Prisma's 5 seconds.
const LISTING_TIMEOUT_MS = 60_000

export interface DataRequestOpenInput extends DataRequestSubject {
  kind: EnumDataRequestKind
  receivedDay: string
}

// Why something can't be erased yet. Codes only; each app words them (spec 0054).
export type DataRequestBlock = 'UNDER_WAY' | 'OPEN_CASE' | 'MEMBERSHIP_ACTIVE' | 'RESTAURANT_ENABLED'

export interface DataRequestDetails {
  request: DataRequestRow
  actions: DataRequestActionRow[]
  // AC-14: a customer's matching rows, counted. Null for a rider or a restaurant, and once the request is closed.
  matches: {
    deliveries: number
    quotes: number
    savedCustomers: number
    complaintsAboutThem: number
  } | null
  blocked: { reason: DataRequestBlock; count: number }[]
  records: { erased: number; waiting: number }
}

export interface DataRequestErased {
  erased: number
  waiting: number
}

export interface DataCopyFile {
  body: Buffer
  contentType: string
  filename: string
}

// Spec 0078 (AC-13 to AC-15, AC-17 to AC-20): a person's request about their data, from the day it arrived to its
// close. Every act on it is recorded with the admin and the time; the record holds numbers, never a name or a phone.
@Injectable()
export class DataRequestService {
  constructor(
    private readonly dataRequestRepository: DataRequestRepository,
    private readonly dataSubjectRepository: DataSubjectRepository,
    private readonly requestedErasureService: RequestedErasureService,
    private readonly dataCopyRepository: DataCopyRepository,
    private readonly configDomainService: ConfigDomainService
  ) {}

  // ---- Open (AC-13) ----

  async open(input: DataRequestOpenInput, adminUserId: string, now: Date = new Date()): Promise<DataRequestRow> {
    if (!namesOnePerson(input)) throw new BadRequestException(DATA_REQUEST_SENTENCES.subject)
    const receivedAt = receivedAtOf(input.receivedDay, now)
    if (!receivedAt) throw new BadRequestException(DATA_REQUEST_SENTENCES.receivedDay)

    let phone: string | null = null
    if (input.subjectKind === EnumDataRequestSubjectKind.CUSTOMER) {
      phone = normalisePhone(input.phone ?? '')
      if (!phone) throw new BadRequestException(DATA_REQUEST_SENTENCES.phone)
    } else if (!(await this.dataRequestRepository.subjectExists(input))) {
      throw new BadRequestException(DATA_REQUEST_SENTENCES.subject)
    }

    return this.dataRequestRepository.create(
      {
        kind: input.kind,
        subjectKind: input.subjectKind,
        phone,
        courierId: input.subjectKind === EnumDataRequestSubjectKind.RIDER ? input.courierId : null,
        partnerId: input.subjectKind === EnumDataRequestSubjectKind.RESTAURANT ? input.partnerId : null,
        receivedAt,
        dueAt: dueAtOf(receivedAt),
        status: EnumDataRequestStatus.OPEN,
      },
      adminUserId
    )
  }

  // ---- The list and the sidebar count (AC-13) ----

  async list(
    status: EnumDataRequestStatus,
    page: number,
    perPage: number
  ): Promise<{ rows: DataRequestRow[]; total: number }> {
    return this.dataRequestRepository.list(status, page, perPage)
  }

  async countDue(now: Date = new Date()): Promise<{ dueSoon: number; overdue: number }> {
    return this.dataRequestRepository.countDue(now, dayjs(now).add(DUE_SOON_DAYS, 'day').toDate())
  }

  // ---- One request (AC-14) ----

  // Reading an open customer request searches for them, so the look is recorded (once an hour per admin, with the
  // counts it found).
  async details(id: string, adminUserId: string, now: Date = new Date()): Promise<DataRequestDetails> {
    const request = await this.findOr404(id)
    const { matches, blocked } = isOpen(request)
      ? await this.lookUp(request, adminUserId, now)
      : { matches: null, blocked: [] }
    return {
      request,
      actions: await this.dataRequestRepository.findActions(id),
      matches,
      blocked,
      records: await this.dataRequestRepository.countRecords(id),
    }
  }

  // What the open request finds about its person, and what can't be erased yet and why. A customer is searched for, and
  // the search recorded.
  private async lookUp(
    request: DataRequestRow,
    adminUserId: string,
    now: Date
  ): Promise<Pick<DataRequestDetails, 'matches' | 'blocked'>> {
    // What blocks an erase is said only on a request to erase: a rider asking for a copy is never told to leave.
    const erasing = request.kind === EnumDataRequestKind.ERASURE
    if (request.courier) {
      const active = erasing && !request.courier.deactivatedAt
      return { matches: null, blocked: active ? [{ reason: 'MEMBERSHIP_ACTIVE', count: 1 }] : [] }
    }
    if (request.partner) {
      const enabled = erasing && !request.partner.disabledAt
      return { matches: null, blocked: enabled ? [{ reason: 'RESTAURANT_ENABLED', count: 1 }] : [] }
    }
    if (!request.phone) return { matches: null, blocked: [] }
    const match = await this.dataSubjectRepository.findCustomer(request.phone)
    const matches = {
      deliveries: match.deliveryIds.length,
      quotes: match.quoteIds.length,
      savedCustomers: match.savedCustomers.length,
      complaintsAboutThem: match.complaintsAboutThem,
    }
    await this.recordSearch(request.id, adminUserId, matches, now)
    const blocked: DataRequestDetails['blocked'] = []
    if (!erasing) return { matches, blocked }
    if (match.underWay > 0) blocked.push({ reason: 'UNDER_WAY', count: match.underWay })
    if (match.onOpenCase > 0) blocked.push({ reason: 'OPEN_CASE', count: match.onOpenCase })
    return { matches, blocked }
  }

  // ---- Confirm who is asking (AC-15) ----

  async confirmIdentity(id: string, adminUserId: string, now: Date = new Date()): Promise<DataRequestRow> {
    await this.dataRequestRepository.inTransaction(async (tx) => {
      const request = await this.lockedOpen(id, tx)
      if (!request.identityConfirmedAt) {
        await this.dataRequestRepository.confirmIdentity(id, now, tx)
        await this.dataRequestRepository.record(id, adminUserId, EnumDataRequestActionKind.IDENTITY_CONFIRMED, null, tx)
      }
    })
    return this.findOr404(id)
  }

  // ---- Erase (AC-17 to AC-19) ----

  // A rider or a restaurant is erased in one transaction with the checks, so the request stays locked until it is done:
  // another admin who closes or refuses it goes either before (and nobody is erased) or after (row 296).
  // For a customer that transaction writes the list of what to erase; then each record is erased. A run that is cut off
  // leaves the rest on the list, and the nightly job finishes it.
  async erase(id: string, confirm: unknown, adminUserId: string, now: Date = new Date()): Promise<DataRequestErased> {
    if (confirm !== true) throw new BadRequestException(DATA_REQUEST_SENTENCES.confirm)

    const subjectKind = await this.dataRequestRepository.inTransaction(async (tx) => {
      await this.dataRequestRepository.lockPersonOf(id, tx)
      const request = await this.lockedOpen(id, tx)
      if (!request.identityConfirmedAt) throw new ConflictException(DATA_REQUEST_SENTENCES.identity)
      if (request.kind !== EnumDataRequestKind.ERASURE) throw new ConflictException(DATA_REQUEST_SENTENCES.notErasure)
      if (request.subjectKind === EnumDataRequestSubjectKind.CUSTOMER && request.phone) {
        const records = customerRecords(await this.dataSubjectRepository.findCustomer(request.phone))
        await this.dataRequestRepository.addRecords(id, records, tx)
        // The act is on record with the list, before anything is erased.
        await this.recordErase(id, adminUserId, { listed: records.length }, tx)
      }
      if (request.courierId) await this.eraseRider(id, request.courierId, adminUserId, now, tx)
      if (request.partnerId) await this.eraseRestaurant(id, request.partnerId, adminUserId, now, tx)
      return request.subjectKind
    }, LISTING_TIMEOUT_MS)

    if (subjectKind === EnumDataRequestSubjectKind.CUSTOMER) {
      // A record that fails stays on the list for the nightly job, whose run is then recorded as failed; the answer below
      // counts it as waiting.
      await this.requestedErasureService.eraseWaiting(id, now).catch(() => undefined)
    }
    return this.dataRequestRepository.countRecords(id)
  }

  // AC-18. A throw here undoes the whole transaction. The record the nightly job finishes from (AC-11) goes on the list,
  // waiting; when their name had already gone, nothing is left to wait for, so it is there as erased and the request can be
  // closed as done (row 296).
  private async eraseRider(
    requestId: string,
    courierId: string,
    adminUserId: string,
    now: Date,
    tx: Prisma.TransactionClient
  ): Promise<void> {
    const result = await this.dataSubjectRepository.eraseRiderNow(courierId, now, tx)
    if (result === 'ACTIVE') throw new ConflictException(DATA_REQUEST_SENTENCES.riderActive)
    if (result === 'MISSING') throw new NotFoundException(DATA_REQUEST_SENTENCES.notFound)
    const record = { recordType: EnumErasedRecordType.COURIER, recordId: courierId }
    await this.dataRequestRepository.addRecords(requestId, [record], tx, result.nameGone ? now : null)
    await this.recordErase(requestId, adminUserId, { ...result.counts }, tx)
  }

  // AC-19. The same for a restaurant.
  private async eraseRestaurant(
    requestId: string,
    partnerId: string,
    adminUserId: string,
    now: Date,
    tx: Prisma.TransactionClient
  ): Promise<void> {
    const result = await this.dataSubjectRepository.eraseRestaurantNow(partnerId, now, tx)
    if (result === 'OPEN') throw new ConflictException(DATA_REQUEST_SENTENCES.restaurantOpen)
    if (result === 'MISSING') throw new NotFoundException(DATA_REQUEST_SENTENCES.notFound)
    const record = { recordType: EnumErasedRecordType.PARTNER, recordId: partnerId }
    await this.dataRequestRepository.addRecords(requestId, [record], tx, result.nameGone ? now : null)
    await this.recordErase(requestId, adminUserId, { ...result.counts }, tx)
  }

  private async recordErase(
    requestId: string,
    adminUserId: string,
    counts: ActionCounts,
    tx: Prisma.TransactionClient
  ): Promise<void> {
    await this.dataRequestRepository.record(requestId, adminUserId, EnumDataRequestActionKind.ERASED, counts, tx)
  }

  // ---- The copy (AC-16) ----

  // Made on demand and never stored. The language is the admin's pick, else the person's own, else Greek.
  async copy(
    id: string,
    format: unknown,
    language: unknown,
    adminUserId: string,
    now: Date = new Date()
  ): Promise<DataCopyFile> {
    if (format !== 'pdf' && format !== 'json') throw new BadRequestException(DATA_REQUEST_SENTENCES.format)
    if (language !== undefined && language !== 'el' && language !== 'en') {
      throw new BadRequestException(DATA_REQUEST_SENTENCES.format)
    }
    const request = await this.findForCopy(id)
    const copy = await this.readCopy(request)
    const lang: CopyLanguage = (language as CopyLanguage | undefined) ?? languageOf(copy.language)
    const day = dayjs(now).tz(INSTANCE_TIMEZONE).format('YYYY-MM-DD')
    const body =
      format === 'json' ? copyJson(copy, now) : await dataCopyPdf(copy, lang, await this.coopName(lang), now)
    await this.recordDownload(id, adminUserId, copyCounts(copy))
    return {
      body,
      // The data file goes as a file to save, not as an answer: the admin site passes a JSON answer through its own
      // reader, which would leave nothing of it. The name still ends in .json.
      contentType: format === 'json' ? 'application/octet-stream' : 'application/pdf',
      filename: copyFileName(copy, format as CopyFormat, day),
    }
  }

  private async readCopy(request: DataRequestRow): Promise<DataCopy> {
    if (request.courierId) return this.dataCopyRepository.riderCopy(request.courierId)
    if (request.partnerId) return this.dataCopyRepository.restaurantCopy(request.partnerId)
    const match = await this.dataSubjectRepository.findCustomer(request.phone ?? '')
    return this.dataCopyRepository.customerCopy({
      deliveryIds: match.deliveryIds,
      quoteIds: match.quoteIds,
      savedCustomerIds: match.savedCustomers.map((saved) => saved.id),
    })
  }

  private async coopName(language: CopyLanguage): Promise<string> {
    const stored = (await this.configDomainService.instanceConfig.getDetails()).name as string | undefined
    return (stored ?? '').trim() || translate(language, 'server.mail.coopFallback')
  }

  // ---- Close (AC-20) ----

  // The customer's phone goes with the closing. What stays: the kind, the dates, the outcome, the counts and the admin.
  async close(
    id: string,
    outcome: EnumDataRequestOutcome,
    refusalReason: EnumDataRequestRefusalReason | null,
    adminUserId: string,
    now: Date = new Date()
  ): Promise<DataRequestRow> {
    if (!outcomeFits(outcome, refusalReason)) throw new BadRequestException(DATA_REQUEST_SENTENCES.outcome)
    await this.dataRequestRepository.inTransaction(async (tx) => {
      const request = await this.lockedOpen(id, tx)
      if (reasonIsRuledOut(refusalReason, request)) {
        throw new ConflictException(DATA_REQUEST_SENTENCES.identityWasConfirmed)
      }
      const { waiting } = await this.dataRequestRepository.countRecords(id, tx)
      if (waiting > 0 && outcome === EnumDataRequestOutcome.DONE) {
        throw new ConflictException(DATA_REQUEST_SENTENCES.stillWaiting)
      }
      await this.dataRequestRepository.close(id, { outcome, refusalReason, closedAt: now, closedByUserId: adminUserId }, tx)
      await this.dataRequestRepository.record(id, adminUserId, EnumDataRequestActionKind.CLOSED, { waiting }, tx)
    })
    return this.findOr404(id)
  }

  // ---- Shared ----

  // The request ready for a download (AC-15, AC-16): open, and who is asking was checked.
  async findForCopy(id: string): Promise<DataRequestRow> {
    const request = await this.findOr404(id)
    if (!isOpen(request)) throw new ConflictException(DATA_REQUEST_SENTENCES.closed)
    if (!request.identityConfirmedAt) throw new ConflictException(DATA_REQUEST_SENTENCES.identity)
    return request
  }

  async recordDownload(id: string, adminUserId: string, counts: ActionCounts): Promise<void> {
    await this.dataRequestRepository.record(id, adminUserId, EnumDataRequestActionKind.DOWNLOADED, counts)
  }

  async findOr404(id: string): Promise<DataRequestRow> {
    const request = await this.dataRequestRepository.findById(id)
    if (!request) throw new NotFoundException(DATA_REQUEST_SENTENCES.notFound)
    return request
  }

  // Locks the request for the rest of the transaction, so two admins acting on it go one after the other.
  private async lockedOpen(
    id: string,
    tx: Prisma.TransactionClient
  ): Promise<DataRequest> {
    const request = await this.dataRequestRepository.findLocked(id, tx)
    if (!request) throw new NotFoundException(DATA_REQUEST_SENTENCES.notFound)
    if (!isOpen(request)) throw new ConflictException(DATA_REQUEST_SENTENCES.closed)
    return request
  }

  private async recordSearch(
    id: string,
    adminUserId: string,
    matches: NonNullable<DataRequestDetails['matches']>,
    now: Date
  ): Promise<void> {
    const since = dayjs(now).subtract(SEARCH_RECORDED_ONCE_PER_MINUTES, 'minute').toDate()
    const searched = EnumDataRequestActionKind.SEARCHED
    if (await this.dataRequestRepository.hasActionSince(id, adminUserId, searched, since)) return
    await this.dataRequestRepository.record(id, adminUserId, searched, matches)
  }
}

// AC-17: every record that holds the customer. A delivery under way or with an open case is listed too, and waits.
function customerRecords(match: CustomerMatch): ErasedRecordKey[] {
  return [
    ...match.deliveryIds.map((recordId) => ({ recordType: EnumErasedRecordType.DELIVERY, recordId })),
    ...match.quoteIds.map((recordId) => ({ recordType: EnumErasedRecordType.QUOTE, recordId })),
    ...match.savedCustomers.map(({ id }) => ({ recordType: EnumErasedRecordType.SAVED_CUSTOMER, recordId: id })),
  ]
}
