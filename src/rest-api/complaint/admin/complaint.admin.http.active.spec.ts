import 'reflect-metadata'
import { INestApplication, ValidationPipe } from '@nestjs/common'
import { HttpAdapterHost } from '@nestjs/core'
import { Test, TestingModule } from '@nestjs/testing'
import {
  EnumComplaintAbout,
  EnumComplaintCategory,
  EnumComplaintFiledBy,
  EnumComplaintStatus,
  EnumDeliveryStatus,
} from '@prisma/types'
import { getMetadataStorage } from 'class-validator'
import { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import {
  COMPLAINT_FINDING_MESSAGE,
  COMPLAINT_NOTE_MESSAGE,
  COMPLAINT_UPHELD_NOTE_MESSAGE,
} from 'src/domains/complaint/complaint-rules'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { ComplaintRecord, ComplaintRepository } from 'src/persistence/repositories/complaint.repository'
import { ComplaintService } from 'src/services/complaint/complaint.service'
import { OfferPushService } from 'src/services/pushNotification/offer-push.service'
import { StorageProvider } from 'src/services/storage/models/StorageProvider'
import { ComplaintListAdminArgs } from '../dtos/complaint.inputs'
import { ComplaintAdminRestApiController } from './complaint.admin.rest-api.controller'

// Spec 0075 (row 267), AC-2, AC-6: the decide body and the list's finding filter, sent over HTTP through
// the same global ValidationPipe settings as main.ts and the real HttpExceptionFilter, into the real
// ComplaintService. Only the repository (the database) is a stand in. This is the path the admin app's
// request takes, so a pipe that dropped or converted `finding` would show here and nowhere else.
describe('Admin complaints over HTTP: the coded finding (spec 0075, AC-2, AC-6)', () => {
  let app: INestApplication
  let repository: { [K in 'findById' | 'decide' | 'findPageForAdmin']: jest.Mock }

  const admin = { id: 'admin-u1', email: 'admin@coop.gr', username: 'admin' } as unknown as UserEntity

  function record(overrides: Partial<ComplaintRecord> = {}): ComplaintRecord {
    return {
      id: 'comp-1',
      filedBy: EnumComplaintFiledBy.RESTAURANT,
      about: EnumComplaintAbout.RIDER,
      category: EnumComplaintCategory.LATE,
      text: 'The food came 50 minutes late.',
      status: EnumComplaintStatus.OPEN,
      createdAt: new Date('2026-12-01T10:00:00Z'),
      openFor: 'RESTAURANT:partner-1:del-1:RIDER',
      photoKey: null,
      deliveryId: 'del-1',
      filerCourierId: null,
      filerPartnerId: 'partner-1',
      filerAdminId: null,
      aboutCourierId: 'courier-1',
      riderReply: 'A road was closed.',
      repliedAt: new Date('2026-12-01T11:00:00Z'),
      replyEnteredByUserId: null,
      replyEnteredForRider: false,
      finding: null,
      outcome: null,
      decidedAt: null,
      decidedByUserId: null,
      withdrawnReason: null,
      withdrawnAt: null,
      withdrawnByUserId: null,
      delivery: {
        id: 'del-1',
        pickupBusinessName: 'Souvlaki Bar',
        createdAt: new Date('2026-12-01T09:00:00Z'),
        status: EnumDeliveryStatus.DROPPED_OFF,
      },
      filerCourier: null,
      filerPartner: { id: 'partner-1', name: 'Souvlaki Bar' },
      filerAdmin: null,
      aboutCourier: { id: 'courier-1', firstName: 'Kostas', lastName: 'Rider', deactivatedAt: null },
      replyEnteredBy: null,
      decidedBy: null,
      withdrawnBy: null,
      ...overrides,
    } as ComplaintRecord
  }

  beforeAll(async () => {
    repository = { findById: jest.fn(), decide: jest.fn(), findPageForAdmin: jest.fn() }
    const service = new ComplaintService(
      repository as unknown as ComplaintRepository,
      {} as ConfigDomainService,
      { complaintNeedsReply: jest.fn() } as unknown as OfferPushService,
      {} as StorageProvider
    )

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [ComplaintAdminRestApiController],
      providers: [{ provide: ComplaintService, useValue: service }],
    }).compile()

    app = moduleRef.createNestApplication()
    // @CurrentUser() reads req.currentUser, which AuthMiddleware attaches in production.
    app.use((req: Request & { currentUser?: UserEntity }, _res: Response, next: NextFunction) => {
      req.currentUser = admin
      next()
    })
    // The same pipe settings as main.ts.
    app.useGlobalPipes(new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }))
    const { httpAdapter } = app.get(HttpAdapterHost)
    app.useGlobalFilters(new HttpExceptionFilter(httpAdapter))
    await app.init()
  })

  beforeEach(() => {
    jest.clearAllMocks()
    repository.findById.mockResolvedValue(record())
    repository.decide.mockResolvedValue(true)
    repository.findPageForAdmin.mockResolvedValue({
      data: [],
      pagination: { total: 0, page: 1, perPage: 20, totalPages: 0 },
    })
  })

  afterAll(async () => {
    await app.close()
  })

  const decide = (body: unknown) =>
    request(app.getHttpServer())
      .post('/api/admin/v1/complaints/comp-1/decide')
      .send(body as object)

  describe('POST decide (AC-2)', () => {
    it.each([
      ['missing', { outcome: 'A note.' }],
      ['an unknown code', { finding: 'BOGUS', outcome: 'A note.' }],
      ['a number', { finding: 5, outcome: 'A note.' }],
      ['an array', { finding: ['UPHELD'], outcome: 'A note.' }],
      ['an object', { finding: { value: 'UPHELD' }, outcome: 'A note.' }],
      ['null', { finding: null, outcome: 'A note.' }],
    ])('a finding that is %s answers 400 with the code COMPLAINT_FINDING and stores nothing', async (_label, body) => {
      const res = await decide(body)

      expect(res.status).toBe(400)
      expect(res.body.code).toBe('COMPLAINT_FINDING')
      expect(res.body.message).toBe(COMPLAINT_FINDING_MESSAGE)
      expect(repository.decide).not.toHaveBeenCalled()
    })

    it.each([
      ['absent', {}],
      ['null', { outcome: null }],
      ['blank', { outcome: '   ' }],
    ])('UPHELD with a note that is %s answers 400 with the code COMPLAINT_UPHELD_NOTE', async (_label, note) => {
      const res = await decide({ finding: 'UPHELD', ...note })

      expect(res.status).toBe(400)
      expect(res.body.code).toBe('COMPLAINT_UPHELD_NOTE')
      expect(res.body.message).toBe(COMPLAINT_UPHELD_NOTE_MESSAGE)
      expect(repository.decide).not.toHaveBeenCalled()
    })

    it.each(['NO_FAULT', 'UPHELD', 'UNCLEAR'])(
      '%s with a note over 1000 characters answers 400 with the code COMPLAINT_NOTE_LENGTH',
      async (finding) => {
        const res = await decide({ finding, outcome: 'a'.repeat(1001) })

        expect(res.status).toBe(400)
        expect(res.body.code).toBe('COMPLAINT_NOTE_LENGTH')
        expect(res.body.message).toBe(COMPLAINT_NOTE_MESSAGE)
        expect(repository.decide).not.toHaveBeenCalled()
      }
    )

    it.each([
      ['absent', {}],
      ['null', { outcome: null }],
      ['blank', { outcome: '  ' }],
    ])('NO_FAULT with a note that is %s is decided, with the note stored as null', async (_label, note) => {
      repository.findById
        .mockResolvedValueOnce(record())
        .mockResolvedValueOnce(record({ status: EnumComplaintStatus.DECIDED, finding: 'NO_FAULT', outcome: null }))

      const res = await decide({ finding: 'NO_FAULT', ...note })

      expect(res.status).toBe(200)
      expect(repository.decide).toHaveBeenCalledWith('comp-1', 'NO_FAULT', null, 'admin-u1')
      expect(res.body.finding).toBe('NO_FAULT')
      expect(res.body.outcome).toBeNull()
    })

    it('UPHELD with a note is decided with the trimmed note, and the answer carries both', async () => {
      repository.findById
        .mockResolvedValueOnce(record())
        .mockResolvedValueOnce(
          record({ status: EnumComplaintStatus.DECIDED, finding: 'UPHELD', outcome: 'Late by 40 minutes.' })
        )

      const res = await decide({ finding: 'UPHELD', outcome: '  Late by 40 minutes.  ' })

      expect(res.status).toBe(200)
      expect(repository.decide).toHaveBeenCalledWith('comp-1', 'UPHELD', 'Late by 40 minutes.', 'admin-u1')
      expect(res.body).toMatchObject({ status: 'DECIDED', finding: 'UPHELD', outcome: 'Late by 40 minutes.' })
    })

    it('a note that is not text is refused by the pipe before the service', async () => {
      const res = await decide({ finding: 'UNCLEAR', outcome: 42 })

      expect(res.status).toBe(400)
      expect(repository.decide).not.toHaveBeenCalled()
    })

    it('a second decision on a decided complaint answers 409 and keeps the first finding', async () => {
      repository.findById.mockResolvedValue(record({ status: EnumComplaintStatus.DECIDED, finding: 'NO_FAULT' }))

      const res = await decide({ finding: 'UPHELD', outcome: 'Changed my mind.' })

      expect(res.status).toBe(409)
      expect(repository.decide).not.toHaveBeenCalled()
    })
  })

  describe('GET list with ?finding= (AC-6)', () => {
    const list = (query: string) => request(app.getHttpServer()).get(`/api/admin/v1/complaints${query}`)

    it.each(['NO_FAULT', 'UPHELD', 'UNCLEAR'])('?finding=%s reaches the query', async (finding) => {
      const res = await list(`?status=DECIDED&finding=${finding}`)

      expect(res.status).toBe(200)
      expect(repository.findPageForAdmin).toHaveBeenCalledWith(
        { status: 'DECIDED', about: undefined, finding, deliveryId: undefined },
        expect.anything()
      )
    })

    it('an unknown ?finding= is a plain validator 400 and runs no query', async () => {
      const res = await list('?finding=BOGUS')

      expect(res.status).toBe(400)
      expect(repository.findPageForAdmin).not.toHaveBeenCalled()
    })

    it('a rider id sent beside the finding never reaches the query (value 5)', async () => {
      const res = await list('?finding=UPHELD&aboutCourierId=courier-1&courierId=courier-1')

      expect(res.status).toBe(200)
      const [filters] = repository.findPageForAdmin.mock.calls[0]
      expect(Object.keys(filters).sort()).toEqual(['about', 'deliveryId', 'finding', 'status'])
    })

    it('the list takes exactly page, perPage, status, about, finding and deliveryId, and no rider argument (AC-6, row 413)', () => {
      const names = new Set(
        getMetadataStorage()
          .getTargetValidationMetadatas(ComplaintListAdminArgs, '', false, false)
          .map((rule) => rule.propertyName)
      )
      expect([...names].sort()).toEqual(['about', 'deliveryId', 'finding', 'page', 'perPage', 'status'])
    })
  })

  // Row 413: a delivery's page asks for the complaints about one order.
  describe('GET list with ?deliveryId= (row 413)', () => {
    const list = (query: string) => request(app.getHttpServer()).get(`/api/admin/v1/complaints${query}`)
    const askedFilters = () => repository.findPageForAdmin.mock.calls[0][0]

    it('reaches the query on its own, with the page asked for', async () => {
      const res = await list('?deliveryId=del-1&page=2&perPage=5')

      expect(res.status).toBe(200)
      expect(askedFilters()).toEqual({ deliveryId: 'del-1' })
      expect(repository.findPageForAdmin.mock.calls[0][1]).toMatchObject({ page: 2, perPage: 5 })
    })

    it('reaches the query beside status, about and finding', async () => {
      await list('?deliveryId=del-1&status=DECIDED&about=RIDER&finding=UPHELD')

      expect(askedFilters()).toEqual({ deliveryId: 'del-1', status: 'DECIDED', about: 'RIDER', finding: 'UPHELD' })
    })

    it('an empty one is passed on as empty, not dropped', async () => {
      await list('?deliveryId=')

      expect(askedFilters().deliveryId).toBe('')
    })

    it('sent twice is a 400 and runs no query', async () => {
      const res = await list('?deliveryId=del-1&deliveryId=del-2')

      expect(res.status).toBe(400)
      expect(repository.findPageForAdmin).not.toHaveBeenCalled()
    })

    it('a rider id sent beside it never reaches the query (value 5)', async () => {
      await list('?deliveryId=del-1&aboutCourierId=courier-1&courierId=courier-1&filerCourierId=courier-1')

      expect(askedFilters()).toEqual({ deliveryId: 'del-1' })
    })
  })
})
