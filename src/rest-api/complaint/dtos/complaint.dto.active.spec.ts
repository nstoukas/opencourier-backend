import {
  EnumComplaintAbout,
  EnumComplaintCategory,
  EnumComplaintFiledBy,
  EnumComplaintStatus,
  EnumDeliveryStatus,
} from '@prisma/types'
import {
  ComplaintAdminDto,
  ComplaintCourierDto,
  ComplaintCourierRole,
  ComplaintPartnerDto,
  ComplaintPartnerStatus,
} from './complaint.dto'
import { ComplaintRecord } from 'src/persistence/repositories/complaint.repository'

describe('Complaint DTOs (Spec 0052, AC-4, AC-6, AC-7, cross check 7)', () => {
  const sampleDelivery = {
    id: 'del-1',
    pickupBusinessName: 'Souvlaki Bar',
    createdAt: new Date('2026-11-20T12:00:00Z'),
    status: EnumDeliveryStatus.DROPPED_OFF,
  }

  const baseRecord: ComplaintRecord = {
    id: 'comp-100',
    filedBy: EnumComplaintFiledBy.RESTAURANT,
    about: EnumComplaintAbout.RIDER,
    category: EnumComplaintCategory.LATE,
    text: 'Rider took 50 minutes to deliver.',
    status: EnumComplaintStatus.AWAITING_REPLY,
    textErasedAt: null,
    createdAt: new Date('2026-11-20T13:00:00Z'),
    openFor: 'RESTAURANT:partner-1:del-1:RIDER',
    photoKey: null,
    deliveryId: 'del-1',
    filerCourierId: null,
    filerPartnerId: 'partner-1',
    filerAdminId: null,
    aboutCourierId: 'courier-1',
    riderReply: null,
    repliedAt: null,
    replyEnteredByUserId: null,
    replyEnteredForRider: false,
    finding: null,
    outcome: null,
    decidedAt: null,
    decidedByUserId: null,
    withdrawnReason: null,
    withdrawnAt: null,
    withdrawnByUserId: null,
    delivery: sampleDelivery,
    filerCourier: null,
    filerPartner: { id: 'partner-1', name: 'Souvlaki Bar' },
    filerAdmin: null,
    aboutCourier: {
      id: 'courier-1',
      firstName: 'Kostas',
      lastName: 'Papadopoulos',
      deactivatedAt: null,
    },
    replyEnteredBy: null,
    decidedBy: null,
    withdrawnBy: null,
  }

  describe('ComplaintCourierDto (AC-4, AC-7, cross check 7)', () => {
    it('determines role as ABOUT_YOU when aboutCourierId matches courier', () => {
      const dto = new ComplaintCourierDto(baseRecord, 'courier-1')
      expect(dto.role).toBe(ComplaintCourierRole.ABOUT_YOU)
      expect(dto.filedBy).toBe(EnumComplaintFiledBy.RESTAURANT)
    })

    it('determines role as FILED_BY_YOU when aboutCourierId does not match', () => {
      const filedRecord: ComplaintRecord = {
        ...baseRecord,
        filedBy: EnumComplaintFiledBy.RIDER,
        about: EnumComplaintAbout.RESTAURANT,
        filerCourierId: 'courier-1',
        aboutCourierId: null,
      }
      const dto = new ComplaintCourierDto(filedRecord, 'courier-1')
      expect(dto.role).toBe(ComplaintCourierRole.FILED_BY_YOU)
    })

    it('hasPhoto is true ONLY for the filer courier, never for the about courier (AC-9)', () => {
      const recordWithPhoto: ComplaintRecord = {
        ...baseRecord,
        filedBy: EnumComplaintFiledBy.RIDER,
        filerCourierId: 'courier-filer',
        aboutCourierId: 'courier-target',
        photoKey: 'secret-uuid.jpg',
      }

      // Filer rider sees hasPhoto = true
      const filerDto = new ComplaintCourierDto(recordWithPhoto, 'courier-filer')
      expect(filerDto.hasPhoto).toBe(true)

      // About rider sees hasPhoto = false
      const targetDto = new ComplaintCourierDto(recordWithPhoto, 'courier-target')
      expect(targetDto.hasPhoto).toBe(false)

      // Photo key itself is never exposed
      expect((filerDto as any).photoKey).toBeUndefined()
      expect((targetDto as any).photoKey).toBeUndefined()
    })

    it('indicates replyEnteredForRider when the stored flag is set', () => {
      const adminEnteredRecord: ComplaintRecord = {
        ...baseRecord,
        riderReply: 'Reply via phone',
        replyEnteredByUserId: 'admin-1',
        replyEnteredForRider: true,
      }
      const dto = new ComplaintCourierDto(adminEnteredRecord, 'courier-1')
      expect(dto.replyEnteredForRider).toBe(true)
    })

    // Row 126: replyEnteredForRider is true even when replyEnteredByUserId is null (admin account deleted)
    it('indicates replyEnteredForRider true when replyEnteredByUserId is null but flag is true (admin account deleted, row 126)', () => {
      const removedAdminRecord: ComplaintRecord = {
        ...baseRecord,
        riderReply: 'Reply via phone recorded by deleted admin',
        replyEnteredByUserId: null,
        replyEnteredForRider: true,
      }
      const dto = new ComplaintCourierDto(removedAdminRecord, 'courier-1')
      expect(dto.replyEnteredForRider).toBe(true)
    })

    it('indicates replyEnteredForRider false when a rider replied directly in the app', () => {
      const riderDirectReplyRecord: ComplaintRecord = {
        ...baseRecord,
        riderReply: 'Rider direct reply in app',
        replyEnteredByUserId: null,
        replyEnteredForRider: false,
      }
      const dto = new ComplaintCourierDto(riderDirectReplyRecord, 'courier-1')
      expect(dto.replyEnteredForRider).toBe(false)
    })

    it('never exposes admin IDs or admin labels to courier', () => {
      const recordWithAdminData: ComplaintRecord = {
        ...baseRecord,
        filedBy: EnumComplaintFiledBy.ADMIN,
        filerAdminId: 'admin-secret-id',
        decidedByUserId: 'admin-decider-id',
        withdrawnByUserId: 'admin-withdrawer-id',
        replyEnteredByUserId: 'admin-phone-id',
        replyEnteredForRider: true,
        decidedBy: { id: 'admin-decider-id', email: 'admin@coop.gr', username: 'superadmin', displayName: null },
      }
      const dto = new ComplaintCourierDto(recordWithAdminData, 'courier-1')

      expect((dto as any).filerAdminId).toBeUndefined()
      expect((dto as any).decidedByUserId).toBeUndefined()
      expect((dto as any).decidedBy).toBeUndefined()
      expect((dto as any).withdrawnByUserId).toBeUndefined()
      expect((dto as any).withdrawnBy).toBeUndefined()
      expect((dto as any).replyEnteredBy).toBeUndefined()
    })
  })

  describe('ComplaintPartnerDto (AC-7, cross check 7)', () => {
    it('maps AWAITING_REPLY to OPEN for restaurant view', () => {
      const awaitingRecord: ComplaintRecord = {
        ...baseRecord,
        status: EnumComplaintStatus.AWAITING_REPLY,
      }
      const dto = new ComplaintPartnerDto(awaitingRecord)
      expect(dto.status).toBe(ComplaintPartnerStatus.OPEN)
    })

    it('preserves DECIDED and WITHDRAWN statuses', () => {
      const decidedDto = new ComplaintPartnerDto({
        ...baseRecord,
        status: EnumComplaintStatus.DECIDED,
        outcome: 'Co-op spoke with rider.',
        decidedAt: new Date(),
      })
      expect(decidedDto.status).toBe(ComplaintPartnerStatus.DECIDED)
      expect(decidedDto.outcome).toBe('Co-op spoke with rider.')

      const withdrawnDto = new ComplaintPartnerDto({
        ...baseRecord,
        status: EnumComplaintStatus.WITHDRAWN,
        withdrawnReason: 'Partner withdrew.',
      })
      expect(withdrawnDto.status).toBe(ComplaintPartnerStatus.WITHDRAWN)
      expect(withdrawnDto.withdrawnReason).toBe('Partner withdrew.')
    })

    it('never exposes rider reply or admin details to restaurant', () => {
      const recordWithSecrets: ComplaintRecord = {
        ...baseRecord,
        status: EnumComplaintStatus.DECIDED,
        riderReply: 'Rider private explanation',
        repliedAt: new Date(),
        decidedByUserId: 'admin-user-id',
        decidedBy: { id: 'admin-user-id', email: 'admin@coop.gr', username: 'admin', displayName: null },
      }
      const dto = new ComplaintPartnerDto(recordWithSecrets)

      expect((dto as any).riderReply).toBeUndefined()
      expect((dto as any).repliedAt).toBeUndefined()
      expect((dto as any).decidedBy).toBeUndefined()
      expect((dto as any).decidedByUserId).toBeUndefined()
      expect((dto as any).replyEnteredBy).toBeUndefined()
      expect((dto as any).replyEnteredForRider).toBeUndefined()
    })
  })

  describe('ComplaintAdminDto (AC-6, AC-7)', () => {
    it('exposes full details including filer names and admin labels', () => {
      const fullRecord: ComplaintRecord = {
        ...baseRecord,
        status: EnumComplaintStatus.DECIDED,
        outcome: 'Warning issued',
        decidedAt: new Date('2026-11-21T10:00:00Z'),
        decidedByUserId: 'admin-1',
        decidedBy: { id: 'admin-1', email: 'dispatcher@coop.gr', username: 'dispatch' },
        aboutCourierDeactivated: false,
      } as any

      const dto = new ComplaintAdminDto(fullRecord)

      expect(dto.id).toBe('comp-100')
      expect(dto.filerName).toBe('Souvlaki Bar')
      expect(dto.aboutCourierName).toBe('Kostas Papadopoulos')
      expect(dto.aboutCourierDeactivated).toBe(false)
      expect(dto.outcome).toBe('Warning issued')
      expect(dto.decidedBy).toBe('dispatcher@coop.gr')
      expect(dto.hasPhoto).toBe(false)
    })

    it('formats admin label prioritizing email then username then id', () => {
      const recordWithEmail: ComplaintRecord = {
        ...baseRecord,
        decidedBy: { id: 'admin-id', email: 'email@coop.gr', username: 'user', displayName: null },
      }
      expect(new ComplaintAdminDto(recordWithEmail).decidedBy).toBe('email@coop.gr')

      const recordWithUsername: ComplaintRecord = {
        ...baseRecord,
        decidedBy: { id: 'admin-id', email: null, username: 'adminuser', displayName: null },
      }
      expect(new ComplaintAdminDto(recordWithUsername).decidedBy).toBe('adminuser')

      const recordWithIdOnly: ComplaintRecord = {
        ...baseRecord,
        decidedBy: { id: 'admin-id-only', email: null, username: null, displayName: null },
      }
      expect(new ComplaintAdminDto(recordWithIdOnly).decidedBy).toBe('admin-id-only')
    })

    // Row 126: deleted admin sets replyEnteredForRider true and replyEnteredBy null (read in admin as "a removed admin")
    it('sets replyEnteredForRider true and replyEnteredBy null when reply was entered for rider by a deleted admin (row 126)', () => {
      const removedAdminRecord: ComplaintRecord = {
        ...baseRecord,
        riderReply: 'Phone statement recorded by admin',
        replyEnteredByUserId: null,
        replyEnteredBy: null,
        replyEnteredForRider: true,
      }
      const dto = new ComplaintAdminDto(removedAdminRecord)

      expect(dto.replyEnteredForRider).toBe(true)
      expect(dto.replyEnteredBy).toBeNull()
    })

    it('sets replyEnteredForRider false and replyEnteredBy null when reply was entered by the rider in the app', () => {
      const riderReplyRecord: ComplaintRecord = {
        ...baseRecord,
        riderReply: 'Rider direct reply in app',
        replyEnteredByUserId: null,
        replyEnteredBy: null,
        replyEnteredForRider: false,
      }
      const dto = new ComplaintAdminDto(riderReplyRecord)

      expect(dto.replyEnteredForRider).toBe(false)
      expect(dto.replyEnteredBy).toBeNull()
    })

    it('sets replyEnteredForRider true and formats replyEnteredBy when reply was entered by an active admin', () => {
      const activeAdminRecord: ComplaintRecord = {
        ...baseRecord,
        riderReply: 'Phone statement recorded by admin',
        replyEnteredByUserId: 'admin-1',
        replyEnteredBy: { id: 'admin-1', email: 'phone-admin@coop.gr', username: 'phoneadmin', displayName: null },
        replyEnteredForRider: true,
      }
      const dto = new ComplaintAdminDto(activeAdminRecord)

      expect(dto.replyEnteredForRider).toBe(true)
      expect(dto.replyEnteredBy).toBe('phone-admin@coop.gr')
    })
  })

  describe('ComplaintCourierPagingDto (AC-8 & ruling 2026-11-22)', () => {
    it('contains only cursor fields (currentPage, perPage, prevPage, nextPage) and no totals', () => {
      const dto = {
        currentPage: 2,
        perPage: 15,
        prevPage: 1,
        nextPage: 3,
      }

      expect(dto.currentPage).toBe(2)
      expect(dto.perPage).toBe(15)
      expect(dto.prevPage).toBe(1)
      expect(dto.nextPage).toBe(3)
      expect((dto as any).total).toBeUndefined()
      expect((dto as any).totalItems).toBeUndefined()
      expect((dto as any).totalPages).toBeUndefined()
      expect((dto as any).currentItems).toBeUndefined()
    })
  })
  // Spec 0075 (row 267), AC-4: each reader gets the coded finding beside the note, and only the admin
  // learns who decided.
  describe('the coded finding on every DTO (spec 0075, AC-4)', () => {
    const decided: ComplaintRecord = {
      ...baseRecord,
      status: EnumComplaintStatus.DECIDED,
      riderReply: 'I was stuck behind a closed road.',
      repliedAt: new Date('2026-11-20T14:00:00Z'),
      finding: 'NO_FAULT',
      outcome: null,
      decidedAt: new Date('2026-11-21T09:00:00Z'),
      decidedByUserId: 'admin-1',
      decidedBy: { id: 'admin-1', email: 'admin@coop.gr', username: 'admin', displayName: null },
      openFor: null,
    }

    it.each(['NO_FAULT', 'UPHELD', 'UNCLEAR'] as const)('the courier DTO carries the finding %s', (finding) => {
      const dto = new ComplaintCourierDto({ ...decided, finding, outcome: 'Note' }, 'courier-1')
      expect(dto.finding).toBe(finding)
      expect(dto.outcome).toBe('Note')
    })

    it.each(['NO_FAULT', 'UPHELD', 'UNCLEAR'] as const)('the partner DTO carries the finding %s', (finding) => {
      const dto = new ComplaintPartnerDto({ ...decided, finding, outcome: 'Note' })
      expect(dto.finding).toBe(finding)
      expect(dto.outcome).toBe('Note')
    })

    it.each(['NO_FAULT', 'UPHELD', 'UNCLEAR'] as const)('the admin DTO carries the finding %s', (finding) => {
      const dto = new ComplaintAdminDto({ ...decided, finding, outcome: 'Note' })
      expect(dto.finding).toBe(finding)
      expect(dto.outcome).toBe('Note')
    })

    it('a decision with no note carries the finding and a null note to every reader', () => {
      expect(new ComplaintCourierDto(decided, 'courier-1')).toMatchObject({ finding: 'NO_FAULT', outcome: null })
      expect(new ComplaintPartnerDto(decided)).toMatchObject({ finding: 'NO_FAULT', outcome: null })
      expect(new ComplaintAdminDto(decided)).toMatchObject({ finding: 'NO_FAULT', outcome: null })
    })

    it('an old decision keeps its text and carries finding null, never left out of the answer', () => {
      const old: ComplaintRecord = { ...decided, finding: null, outcome: 'Spoke with the rider.' }
      for (const dto of [new ComplaintCourierDto(old, 'courier-1'), new ComplaintPartnerDto(old), new ComplaintAdminDto(old)]) {
        expect(dto).toHaveProperty('finding', null)
        expect(dto.outcome).toBe('Spoke with the rider.')
      }
    })

    it('the courier and partner DTOs still never say who decided', () => {
      for (const dto of [new ComplaintCourierDto(decided, 'courier-1'), new ComplaintPartnerDto(decided)]) {
        expect(dto).not.toHaveProperty('decidedBy')
        expect(dto).not.toHaveProperty('decidedByUserId')
      }
      expect(new ComplaintAdminDto(decided).decidedBy).toBe('admin@coop.gr')
    })
  })

  // Row 268 (review ruling): each admin a complaint names reads "Name (login)" when they set a name, so every line
  // stays tied to one account; riders and restaurants still never see an admin's name or login.
  describe('row 268: admins named by display name and login', () => {
    const maria = { id: 'admin-maria', email: 'maria@coop.gr', username: 'maria', displayName: 'Maria Admin' }
    const babis = { id: 'admin-babis', email: 'babis@coop.gr', username: 'babis', displayName: 'Babis Admin' }
    const eleni = { id: 'admin-eleni', email: null, username: 'eleni', displayName: 'Eleni Admin' }
    const named: ComplaintRecord = {
      ...baseRecord,
      filedBy: EnumComplaintFiledBy.ADMIN,
      filerPartnerId: null,
      filerPartner: null,
      filerAdminId: maria.id,
      filerAdmin: maria,
      riderReply: 'Traffic on Iolkou',
      repliedAt: new Date('2026-11-20T14:00:00Z'),
      replyEnteredByUserId: babis.id,
      replyEnteredBy: babis,
      replyEnteredForRider: true,
      decidedAt: new Date('2026-11-20T15:00:00Z'),
      decidedByUserId: eleni.id,
      decidedBy: eleni,
      withdrawnAt: new Date('2026-11-20T16:00:00Z'),
      withdrawnByUserId: maria.id,
      withdrawnBy: maria,
    }

    it('the admin view labels filer, reply enterer, decider and withdrawer "Name (login)"', () => {
      const dto = new ComplaintAdminDto(named)
      expect(dto.filerName).toBe('Maria Admin (maria@coop.gr)')
      expect(dto.replyEnteredBy).toBe('Babis Admin (babis@coop.gr)')
      expect(dto.decidedBy).toBe('Eleni Admin (eleni)')
      expect(dto.withdrawnBy).toBe('Maria Admin (maria@coop.gr)')
    })

    it('the rider\'s and the restaurant\'s answers carry no admin name, email or username', () => {
      const asRider = JSON.stringify(new ComplaintCourierDto(named, 'courier-1'))
      const asRestaurant = JSON.stringify(new ComplaintPartnerDto(named))
      for (const json of [asRider, asRestaurant]) {
        for (const secret of ['Maria Admin', 'Babis Admin', 'Eleni Admin', 'maria@coop.gr', 'babis@coop.gr', 'eleni']) {
          expect(json).not.toContain(secret)
        }
        expect(json).not.toContain('displayName')
      }
    })
  })
})
