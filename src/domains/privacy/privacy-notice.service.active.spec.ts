import { BadRequestException, ConflictException, Logger } from '@nestjs/common'
import { EnumPrivacyNoticeAudience } from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { PrivacyNoticeRepository } from 'src/persistence/repositories/privacy-notice.repository'
import { FIRST_NOTICE_DRAFTS } from './first-notice-drafts'
import { FakePrivacyDatabase } from './privacy-notice-fake-table.spec'
import { PrivacyNoticeService } from './privacy-notice.service'

// Spec 0078 (AC-22, AC-23, AC-24): the real service and the real repository, on a small in-memory table that keeps
// the database's two rules (one draft per audience, updatedAt moving on every write). The settings are a plain object.
describe('PrivacyNoticeService (spec 0078)', () => {
  const RIDER = EnumPrivacyNoticeAudience.RIDER
  const RESTAURANT = EnumPrivacyNoticeAudience.RESTAURANT
  let database: FakePrivacyDatabase
  let service: PrivacyNoticeService
  let settings: {
    months: number
    details: {
      privacyControllerName: string
      privacyControllerAddress: string
      privacyEmail: string
      privacyPhone: string
    }
  }

  beforeEach(() => {
    database = new FakePrivacyDatabase()
    settings = {
      months: 6,
      details: {
        privacyControllerName: 'Coop',
        privacyControllerAddress: 'Volos',
        privacyEmail: 'privacy@coop.gr',
        privacyPhone: '+302421012345',
      },
    }
    // Every period getter answers a fixed number; the one the tests change reads `settings.months`.
    const fixed = (n: number) => async () => n
    const instanceConfig = {
      getCustomerDetailsRetentionMonths: async () => settings.months,
      getUnusedQuoteRetentionDays: fixed(7),
      getCaseTextRetentionMonths: fixed(24),
      getOfferComparisonRetentionMonths: fixed(24),
      getRecordsRetentionYears: fixed(5),
      getLivePositionRetentionMinutes: fixed(60),
      getChatRetentionDays: fixed(90),
      getAddressNoteRetentionDays: fixed(182),
      getSavedCustomerRetentionMonths: fixed(12),
      getSosLocationRetentionDays: fixed(30),
      getPrivacyDetails: async () => settings.details,
    }
    service = new PrivacyNoticeService(new PrivacyNoticeRepository(database.prisma as never), {
      instanceConfig,
    } as unknown as ConfigDomainService)
  })

  // Writes a draft the way the admin page does: with the updatedAt it last read (null when it had no draft).
  async function draftWith(audience: EnumPrivacyNoticeAudience, el: string, en: string) {
    const current = await database.prisma.privacyNoticeVersion.findFirst({ where: { audience, approvedAt: null } })
    return service.saveDraft(
      audience,
      { contentEl: el, contentEn: en },
      current && 'updatedAt' in current ? current.updatedAt : null,
      'admin-1'
    )
  }

  // Saves a draft and approves it, as an admin would, one minute after the last act.
  async function approveText(audience: EnumPrivacyNoticeAudience, text: string, showAgain = false, admin = 'admin-1') {
    // Real time passes between acts, so two approvals never share a millisecond (they would tie when sorted).
    await new Promise((resolve) => setTimeout(resolve, 5))
    const draft = await draftWith(audience, `${text} el`, `${text} en`)
    return service.approve(audience, { draftId: draft.id, readUpdatedAt: draft.updatedAt, showAgain }, admin)
  }

  describe('the first drafts at startup (AC-21)', () => {
    test('each of the three audiences with no notice gets its first draft, Greek and English', async () => {
      await service.addFirstDrafts()
      expect(database.rows.map((row) => row.audience).sort()).toEqual(['CUSTOMER', 'RESTAURANT', 'RIDER'])
      for (const row of database.rows) {
        expect(row.approvedAt).toBeNull()
        const expected = FIRST_NOTICE_DRAFTS[row.audience as EnumPrivacyNoticeAudience]
        expect(row.contentEl).toBe(expected.contentEl)
        expect(row.contentEn).toBe(expected.contentEn)
      }
    })

    test('running it again, or after an admin edited a draft, changes nothing', async () => {
      await service.addFirstDrafts()
      await draftWith(RIDER, 'edited el', 'edited en')
      await service.addFirstDrafts()
      expect(database.rows).toHaveLength(3)
      expect(database.rows.find((row) => row.audience === 'RIDER')?.contentEn).toBe('edited en')
    })

    test('an audience that already has an approved notice does not get a second draft', async () => {
      await approveText(RIDER, 'approved')
      await service.addFirstDrafts()
      expect(database.rows.filter((row) => row.audience === 'RIDER')).toHaveLength(1)
    })
  })

  describe('what a reader sees (AC-22)', () => {
    test('before the first approval: the draft, labelled as a draft, with no approval date', async () => {
      await draftWith(RIDER, 'Δοκιμή', 'Test')
      const notice = await service.forReader(RIDER, 'en')
      expect(notice).toMatchObject({ content: 'Test', isDraft: true, approvedAt: null, showVersion: null })
    })

    test('with no row at all, the first draft from the code, as a draft', async () => {
      const notice = await service.forReader(EnumPrivacyNoticeAudience.CUSTOMER, 'el')
      expect(notice.isDraft).toBe(true)
      expect(notice.content).toContain('Ενημέρωση')
    })

    test('after an approval: the approved text, not a draft, with the approval date', async () => {
      const approved = await approveText(RIDER, 'v1')
      const notice = await service.forReader(RIDER, 'el')
      expect(notice).toMatchObject({ content: 'v1 el', isDraft: false, approvedAt: approved.approvedAt })
      expect(approved.approvedAt).toBeInstanceOf(Date)
    })

    test('a newer draft stays invisible; readers keep the last approved text', async () => {
      await approveText(RIDER, 'approved')
      await draftWith(RIDER, 'newer el', 'newer en')
      expect((await service.forReader(RIDER, 'en')).content).toBe('approved en')
      expect((await service.forReader(RIDER, 'el')).content).toBe('approved el')
    })

    test('once the newer draft is approved, readers see it', async () => {
      await approveText(RIDER, 'one')
      await approveText(RIDER, 'two')
      expect((await service.forReader(RIDER, 'en')).content).toBe('two en')
    })

    test('the language picks the text', async () => {
      await draftWith(RIDER, 'ελληνικά', 'english')
      expect((await service.forReader(RIDER, 'el')).content).toBe('ελληνικά')
      expect((await service.forReader(RIDER, 'en')).content).toBe('english')
    })

    test('markers show the live setting, as it is now', async () => {
      await approveText(RIDER, '{{customerDetailsRetentionMonths}}')
      // The approved text is fixed; only the marker moves with the setting.
      settings.months = 1
      expect((await service.forReader(RIDER, 'el')).content).toBe('1 μήνα el')
      expect((await service.forReader(RIDER, 'en')).content).toBe('1 month en')
      settings.months = 12
      expect((await service.forReader(RIDER, 'el')).content).toBe('12 μήνες el')
      expect((await service.forReader(RIDER, 'en')).content).toBe('12 months en')
    })

    test('each audience has its own notice', async () => {
      await approveText(RIDER, 'rider')
      await approveText(RESTAURANT, 'restaurant')
      expect((await service.forReader(RIDER, 'en')).content).toBe('rider en')
      expect((await service.forReader(RESTAURANT, 'en')).content).toBe('restaurant en')
    })
  })

  describe('approving (AC-22)', () => {
    test('stamps the date and the approving admin', async () => {
      const approved = await approveText(RIDER, 'x', false, 'admin-2')
      expect(approved.approvedAt).not.toBeNull()
      expect(approved.approvedByUserId).toBe('admin-2')
      expect(approved.approvedBy?.email).toBe('nikos@coop.gr')
    })

    test('every approved version is kept with its date and approver, newest first, and listed for admins', async () => {
      const first = await approveText(RIDER, 'one', false, 'admin-1')
      const second = await approveText(RIDER, 'two', false, 'admin-2')
      const { notices } = await service.forAdmin()
      const rider = notices.find((notice) => notice.audience === RIDER)
      expect(rider?.versions.map((version) => version.id)).toEqual([second.id, first.id])
      expect(rider?.versions.map((version) => version.approvedBy?.email)).toEqual(['nikos@coop.gr', 'maria@coop.gr'])
      expect(rider?.versions.every((version) => version.approvedAt instanceof Date)).toBe(true)
      expect(rider?.draft).toBeNull()
    })

    test('an approved version is never changed: a later draft is a new row', async () => {
      const first = await approveText(RIDER, 'one')
      const snapshot = { ...database.stored(first.id)! }
      await approveText(RIDER, 'two')
      expect(database.stored(first.id)).toEqual(snapshot)
    })

    test('an approved row can not be saved over, even with its own updatedAt', async () => {
      const first = await approveText(RIDER, 'one')
      await expect(
        service.saveDraft(RIDER, { contentEl: 'hack el', contentEn: 'hack en' }, first.updatedAt, 'admin-1')
      ).rejects.toBeInstanceOf(ConflictException)
      expect(database.stored(first.id)?.contentEn).toBe('one en')
    })

    test('the same draft can not be approved twice', async () => {
      const draft = await draftWith(RIDER, 'x', 'y')
      const approval = { draftId: draft.id, readUpdatedAt: draft.updatedAt, showAgain: false }
      await service.approve(RIDER, approval, 'admin-1')
      await expect(service.approve(RIDER, approval, 'admin-1')).rejects.toBeInstanceOf(ConflictException)
    })

    test('approving takes the same lock a settings save takes', async () => {
      // Starting the draft takes the lock too, so count only what the approval itself takes.
      const draft = await draftWith(RIDER, 'x el', 'x en')
      database.lockTaken = 0
      await service.approve(RIDER, { draftId: draft.id, readUpdatedAt: draft.updatedAt, showAgain: false }, 'admin-1')
      expect(database.lockTaken).toBe(1)
    })

    test('a draft of another audience can not be approved through this one', async () => {
      const draft = await draftWith(RESTAURANT, 'x', 'y')
      await expect(
        service.approve(RIDER, { draftId: draft.id, readUpdatedAt: draft.updatedAt, showAgain: false }, 'admin-1')
      ).rejects.toBeInstanceOf(ConflictException)
    })

    test('an unknown draft id is a conflict, not a crash', async () => {
      await expect(
        service.approve(RIDER, { draftId: 'nope', readUpdatedAt: new Date(), showAgain: false }, 'admin-1')
      ).rejects.toBeInstanceOf(ConflictException)
    })
  })

  describe('two admins at once (AC-22, 409)', () => {
    test('saving with an old updatedAt is refused with a conflict, and the other admin text stays', async () => {
      const read = await draftWith(RIDER, 'start el', 'start en')
      // The other admin saves first.
      await service.saveDraft(RIDER, { contentEl: 'other el', contentEn: 'other en' }, read.updatedAt, 'admin-1')
      await expect(
        service.saveDraft(RIDER, { contentEl: 'late el', contentEn: 'late en' }, read.updatedAt, 'admin-1')
      ).rejects.toBeInstanceOf(ConflictException)
      expect(database.rows[0]!.contentEn).toBe('other en')
    })

    test('saving with the current updatedAt works, and moves updatedAt', async () => {
      const read = await draftWith(RIDER, 'a', 'b')
      const saved = await service.saveDraft(RIDER, { contentEl: 'c', contentEn: 'd' }, read.updatedAt, 'admin-1')
      expect(saved.contentEn).toBe('d')
      expect(saved.updatedAt.getTime()).toBeGreaterThan(read.updatedAt.getTime())
    })

    test('starting a draft when someone else already started one is a conflict', async () => {
      await draftWith(RIDER, 'a', 'b')
      await expect(
        service.saveDraft(RIDER, { contentEl: 'c', contentEn: 'd' }, null, 'admin-1')
      ).rejects.toBeInstanceOf(ConflictException)
      expect(database.rows).toHaveLength(1)
    })

    test('approving a draft that changed since the admin read it is a conflict, and nothing is approved', async () => {
      const read = await draftWith(RIDER, 'a', 'b')
      await service.saveDraft(RIDER, { contentEl: 'changed', contentEn: 'changed' }, read.updatedAt, 'admin-1')
      await expect(
        service.approve(RIDER, { draftId: read.id, readUpdatedAt: read.updatedAt, showAgain: false }, 'admin-1')
      ).rejects.toBeInstanceOf(ConflictException)
      expect(database.rows[0]!.approvedAt).toBeNull()
    })

    test('a draft changed between the read and the write is still caught (the approval is conditional)', async () => {
      const read = await draftWith(RIDER, 'a', 'b')
      // The settings lock is where the race would happen: change the draft while the approval waits for it.
      const original = database.prisma.$executeRaw
      database.prisma.$executeRaw = async () => {
        await service.saveDraft(RIDER, { contentEl: 'sneaky', contentEn: 'sneaky' }, read.updatedAt, 'admin-1')
        return original()
      }
      await expect(
        service.approve(RIDER, { draftId: read.id, readUpdatedAt: read.updatedAt, showAgain: false }, 'admin-1')
      ).rejects.toBeInstanceOf(ConflictException)
      expect(database.rows[0]!.approvedAt).toBeNull()
    })
  })

  describe('refusing an approval (AC-23)', () => {
    async function approvalOf(el: string, en: string) {
      const draft = await draftWith(RIDER, el, en)
      return service.approve(RIDER, { draftId: draft.id, readUpdatedAt: draft.updatedAt, showAgain: false }, 'admin-1')
    }

    test('an empty privacyEmail is a 400 that names the marker, and nothing is approved', async () => {
      settings.details.privacyEmail = ''
      const failure = await approvalOf('x {{privacyEmail}}', 'y {{privacyEmail}}').catch((error) => error)
      expect(failure).toBeInstanceOf(BadRequestException)
      const body = failure.getResponse()
      expect(body).toMatchObject({ statusCode: 400, code: 'NOTICE_MARKER_EMPTY', params: { marker: 'privacyEmail' } })
      expect(body.message).toContain('privacyEmail')
      expect(database.rows[0]!.approvedAt).toBeNull()
    })

    test('an unknown marker is a 400 that names it', async () => {
      const failure = await approvalOf('{{privacyEmial}}', 'y').catch((error) => error)
      expect(failure).toBeInstanceOf(BadRequestException)
      expect(failure.getResponse()).toMatchObject({ code: 'NOTICE_MARKER_UNKNOWN', params: { marker: 'privacyEmial' } })
    })

    test('a blank English text is a 400, and so is a blank Greek one', async () => {
      const english = await approvalOf('x', '   ').catch((error) => error)
      expect(english.getResponse()).toMatchObject({ statusCode: 400, code: 'NOTICE_ENGLISH_BLANK' })
      await database.prisma.privacyNoticeVersion.updateMany({
        where: { approvedAt: null },
        data: { contentEl: '', contentEn: 'y' },
      })
      const draft = database.rows[0]!
      const greek = await service
        .approve(RIDER, { draftId: draft.id, readUpdatedAt: draft.updatedAt, showAgain: false }, 'admin-1')
        .catch((error) => error)
      expect(greek.getResponse()).toMatchObject({ statusCode: 400, code: 'NOTICE_GREEK_BLANK' })
    })

    test('once the detail is filled in, the same draft can be approved', async () => {
      settings.details.privacyEmail = ''
      const draft = await draftWith(RIDER, '{{privacyEmail}}', '{{privacyEmail}}')
      const approval = { draftId: draft.id, readUpdatedAt: draft.updatedAt, showAgain: false }
      await expect(service.approve(RIDER, approval, 'admin-1')).rejects.toBeInstanceOf(BadRequestException)
      settings.details.privacyEmail = 'privacy@coop.gr'
      const approved = await service.approve(RIDER, approval, 'admin-1')
      expect(approved.approvedAt).not.toBeNull()
      expect((await service.forReader(RIDER, 'en')).content).toBe('privacy@coop.gr')
    })

    test('the editor list shows every marker with its value now', async () => {
      settings.details.privacyPhone = ''
      const { markers } = await service.forAdmin()
      expect(markers.find((marker) => marker.name === 'privacyEmail')?.en).toBe('privacy@coop.gr')
      expect(markers.find((marker) => marker.name === 'privacyPhone')?.en).toBe('')
    })
  })

  describe('showVersion (AC-24, server side)', () => {
    test('is null while only a draft exists, and a draft never produces one', async () => {
      await draftWith(RIDER, 'a', 'b')
      expect((await service.forReader(RIDER, 'en')).showVersion).toBeNull()
      expect((await service.forAdmin()).notices.find((n) => n.audience === RIDER)?.showVersion).toBeNull()
    })

    test('is null for an audience with nothing at all', async () => {
      expect((await service.forReader(RESTAURANT, 'en')).showVersion).toBeNull()
    })

    test('follows the verify sequence: 1 (first) stays 1, 2 no tick stays 1, 3 with tick moves to 3, 4 no tick stays 3', async () => {
      const v1 = await approveText(RESTAURANT, 'v1', false)
      expect((await service.forReader(RESTAURANT, 'en')).showVersion).toBe(v1.id)

      await approveText(RESTAURANT, 'v2', false)
      expect((await service.forReader(RESTAURANT, 'en')).showVersion).toBe(v1.id)

      const v3 = await approveText(RESTAURANT, 'v3', true)
      expect((await service.forReader(RESTAURANT, 'en')).showVersion).toBe(v3.id)

      await approveText(RESTAURANT, 'v4', false)
      expect((await service.forReader(RESTAURANT, 'en')).showVersion).toBe(v3.id)
    })

    test('a newer draft after an approval does not move it', async () => {
      const v1 = await approveText(RIDER, 'v1')
      await draftWith(RIDER, 'draft', 'draft')
      expect((await service.forReader(RIDER, 'en')).showVersion).toBe(v1.id)
    })

    test('the first approval is shown whether or not the tick was set', async () => {
      const v1 = await approveText(RIDER, 'v1', true)
      expect((await service.forReader(RIDER, 'en')).showVersion).toBe(v1.id)
    })

    test('the admin list carries the same answer, and each audience has its own', async () => {
      const rider = await approveText(RIDER, 'r')
      const restaurant = await approveText(RESTAURANT, 'q')
      const { notices } = await service.forAdmin()
      expect(notices.find((n) => n.audience === RIDER)?.showVersion).toBe(rider.id)
      expect(notices.find((n) => n.audience === RESTAURANT)?.showVersion).toBe(restaurant.id)
      expect(notices.find((n) => n.audience === EnumPrivacyNoticeAudience.CUSTOMER)?.showVersion).toBeNull()
    })

    test('reading a notice, however often, writes nothing: the server keeps no record of who read it', async () => {
      await approveText(RIDER, 'v1')
      const writesBefore = database.writes
      const rowsBefore = JSON.stringify(database.rows)
      for (let i = 0; i < 3; i++) {
        await service.forReader(RIDER, 'el')
        await service.forReader(RIDER, 'en')
      }
      expect(database.writes).toBe(writesBefore)
      expect(JSON.stringify(database.rows)).toBe(rowsBefore)
    })
  })

  // The review fix: a page left open can't start a draft from text a colleague has since replaced.
  describe('starting a draft from an approved version (basedOnVersionId, AC-22)', () => {
    const start = (basedOn?: string | null) =>
      service.saveDraft(RIDER, { contentEl: 'new el', contentEn: 'new en' }, null, 'admin-1', basedOn)

    test('naming the newest approved version starts the draft', async () => {
      await approveText(RIDER, 'old')
      const newest = await approveText(RIDER, 'new')
      const saved = await start(newest.id)
      expect(saved.approvedAt).toBeNull()
      expect(saved.contentEn).toBe('new en')
    })

    test('naming an older approved version is a conflict, and nothing is created', async () => {
      const older = await approveText(RIDER, 'old')
      await approveText(RIDER, 'new')
      const rowsBefore = database.rows.length
      await expect(start(older.id)).rejects.toBeInstanceOf(ConflictException)
      expect(database.rows).toHaveLength(rowsBefore)
      expect(database.rows.every((row) => row.approvedAt !== null)).toBe(true)
    })

    test('null when a version is approved is a conflict, and nothing is created', async () => {
      await approveText(RIDER, 'old')
      const rowsBefore = database.rows.length
      await expect(start(null)).rejects.toBeInstanceOf(ConflictException)
      expect(database.rows).toHaveLength(rowsBefore)
    })

    test('null when nothing was ever approved starts the draft', async () => {
      const saved = await start(null)
      expect(saved.approvedAt).toBeNull()
      expect(database.rows).toHaveLength(1)
    })

    test('naming a version when nothing was ever approved is a conflict', async () => {
      await expect(start('version-99')).rejects.toBeInstanceOf(ConflictException)
      expect(database.rows).toHaveLength(0)
    })

    test('a version of another audience is not the newest of this one', async () => {
      const restaurants = await approveText(RESTAURANT, 'other')
      await approveText(RIDER, 'mine')
      await expect(start(restaurants.id)).rejects.toBeInstanceOf(ConflictException)
    })

    test('left out, nothing is checked: the draft starts although versions are approved', async () => {
      await approveText(RIDER, 'old')
      await approveText(RIDER, 'new')
      const saved = await start(undefined)
      expect(saved.contentEn).toBe('new en')
    })

    test('the check and the new draft hold the settings lock', async () => {
      const newest = await approveText(RIDER, 'x')
      database.lockTaken = 0
      await start(newest.id)
      expect(database.lockTaken).toBe(1)
    })

    test('a refused start still took the lock before it looked', async () => {
      await approveText(RIDER, 'x')
      database.lockTaken = 0
      await expect(start(null)).rejects.toBeInstanceOf(ConflictException)
      expect(database.lockTaken).toBe(1)
    })

    test('an approval landing while the save waits for the lock refuses the save', async () => {
      const first = await approveText(RIDER, 'old')
      // The save waits at the lock; meanwhile a colleague approves a newer version.
      const original = database.prisma.$executeRaw
      database.prisma.$executeRaw = async () => {
        database.prisma.$executeRaw = original
        await approveText(RIDER, 'colleague')
        return original()
      }
      await expect(start(first.id)).rejects.toBeInstanceOf(ConflictException)
      expect(database.rows.filter((row) => row.approvedAt === null)).toHaveLength(0)
    })

    test('with a draft already there, the updatedAt decides: the right one saves, a wrong one conflicts', async () => {
      const first = await approveText(RIDER, 'old')
      const read = await draftWith(RIDER, 'a', 'b')
      // basedOnVersionId is not looked at once a draft exists, even a wrong one.
      const saved = await service.saveDraft(
        RIDER,
        { contentEl: 'c', contentEn: 'd' },
        read.updatedAt,
        'admin-1',
        'nope'
      )
      expect(saved.contentEn).toBe('d')
      await expect(
        service.saveDraft(RIDER, { contentEl: 'e', contentEn: 'f' }, read.updatedAt, 'admin-1', first.id)
      ).rejects.toBeInstanceOf(ConflictException)
    })
  })

  describe('a draft save is logged with the admin (the spec: each act recorded with the admin id)', () => {
    afterEach(() => jest.restoreAllMocks())

    test('the log line names the audience, the draft and the admin', async () => {
      // Logger is Nest's; its prototype is what `this.logger.log` reaches.
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
      const saved = await service.saveDraft(RIDER, { contentEl: 'a', contentEn: 'b' }, null, 'admin-42')
      const lines = log.mock.calls.map((call) => String(call[0]))
      expect(lines.some((line) => line.includes('admin-42') && line.includes(saved.id) && line.includes('RIDER'))).toBe(
        true
      )
    })

    test('a refused save is not logged as saved', async () => {
      await draftWith(RIDER, 'a', 'b')
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
      await expect(
        service.saveDraft(RIDER, { contentEl: 'c', contentEn: 'd' }, null, 'admin-42')
      ).rejects.toBeInstanceOf(ConflictException)
      expect(log.mock.calls.some((call) => String(call[0]).includes('admin-42'))).toBe(false)
    })
  })
})
