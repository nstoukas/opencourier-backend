import 'reflect-metadata'
import { INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { EnumPrivacyNoticeAudience } from '@prisma/types'
import request from 'supertest'
import { IS_PUBLIC_KEY } from 'src/decorators/public.decorator'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { FakePrivacyDatabase } from 'src/domains/privacy/privacy-notice-fake-table.spec'
import { PrivacyNoticeService } from 'src/domains/privacy/privacy-notice.service'
import { PrivacyNoticeRepository } from 'src/persistence/repositories/privacy-notice.repository'
import { PrivacyNoticePublicRestApiController } from './privacy-notice.public.rest-api.controller'

// Spec 0078 (AC-21, AC-22): /privacy, /privacy-policy and /privacy/{riders,restaurants,customers} over HTTP, with the
// real controller, service, repository and sanitizer, on an in-memory table. No sign in is sent on any request.
describe('the public privacy pages (spec 0078, AC-21, AC-22)', () => {
  let app: INestApplication
  let database: FakePrivacyDatabase
  const HTML = { Accept: 'text/html' }

  // The updatedAt of the draft the server wrote at startup, as the admin page would have read it.
  async function draftUpdatedAt(audience: EnumPrivacyNoticeAudience): Promise<Date | null> {
    const draft = (await database.prisma.privacyNoticeVersion.findFirst({ where: { audience, approvedAt: null } })) as {
      updatedAt: Date
    } | null
    return draft ? draft.updatedAt : null
  }

  // Puts text into a notice's draft, then optionally approves it.
  async function writeNotice(audience: EnumPrivacyNoticeAudience, el: string, en: string, approve = false) {
    const service = app.get(PrivacyNoticeService)
    const draft = await service.saveDraft(
      audience,
      { contentEl: el, contentEn: en },
      await draftUpdatedAt(audience),
      'admin-1'
    )
    if (approve)
      await service.approve(
        audience,
        { draftId: draft.id, readUpdatedAt: draft.updatedAt, showAgain: false },
        'admin-1'
      )
  }

  beforeEach(async () => {
    database = new FakePrivacyDatabase()
    const instanceConfig = {
      getDetails: async () => ({ name: 'Volos Co-op', imageUrl: '', link: 'http://localhost:3000' }),
      getCustomerDetailsRetentionMonths: async () => 1,
      getUnusedQuoteRetentionDays: async () => 7,
      getCaseTextRetentionMonths: async () => 24,
      getOfferComparisonRetentionMonths: async () => 24,
      getRecordsRetentionYears: async () => 5,
      getLivePositionRetentionMinutes: async () => 60,
      getChatRetentionDays: async () => 90,
      getAddressNoteRetentionDays: async () => 182,
      getSavedCustomerRetentionMonths: async () => 12,
      getSosLocationRetentionDays: async () => 30,
      getPrivacyDetails: async () => ({
        privacyControllerName: 'Coop',
        privacyControllerAddress: 'Volos',
        privacyEmail: 'privacy@coop.gr',
        privacyPhone: '+302421012345',
      }),
    }
    const moduleRef = await Test.createTestingModule({
      controllers: [PrivacyNoticePublicRestApiController],
      providers: [
        PrivacyNoticeService,
        { provide: PrivacyNoticeRepository, useValue: new PrivacyNoticeRepository(database.prisma as never) },
        { provide: ConfigDomainService, useValue: { instanceConfig } },
      ],
    }).compile()
    app = moduleRef.createNestApplication()
    await app.init()
  })

  afterEach(async () => {
    await app.close()
  })

  test('every one of the five pages is marked public: no sign in is needed', () => {
    const proto = PrivacyNoticePublicRestApiController.prototype
    for (const handler of [proto.index, proto.oldIndex, proto.notice]) {
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBe(true)
    }
  })

  describe.each([
    ['riders', EnumPrivacyNoticeAudience.RIDER],
    ['restaurants', EnumPrivacyNoticeAudience.RESTAURANT],
    ['customers', EnumPrivacyNoticeAudience.CUSTOMER],
  ] as const)('/privacy/%s', (path, audience) => {
    test('is Greek by default, as HTML with lang="el", labelled «Προσχέδιο» while it is a draft', async () => {
      await writeNotice(audience, 'Ελληνικό κείμενο', 'English text')
      const res = await request(app.getHttpServer()).get(`/privacy/${path}`).set(HTML)
      expect(res.status).toBe(200)
      expect(res.headers['content-type']).toMatch(/text\/html/)
      expect(res.text).toContain('<html lang="el">')
      expect(res.text).toContain('Ελληνικό κείμενο')
      expect(res.text).not.toContain('English text')
      expect(res.text).toContain('Προσχέδιο')
    })

    test('?lang=en gives the English text with lang="en" and the label "Draft"', async () => {
      await writeNotice(audience, 'Ελληνικό κείμενο', 'English text')
      const res = await request(app.getHttpServer()).get(`/privacy/${path}?lang=en`).set(HTML)
      expect(res.text).toContain('<html lang="en">')
      expect(res.text).toContain('English text')
      expect(res.text).not.toContain('Ελληνικό κείμενο')
      expect(res.text).toContain('Draft')
    })

    test('an unknown ?lang= falls back to Greek', async () => {
      await writeNotice(audience, 'Ελληνικό κείμενο', 'English text')
      const res = await request(app.getHttpServer()).get(`/privacy/${path}?lang=fr`).set(HTML)
      expect(res.text).toContain('Ελληνικό κείμενο')
    })

    test('once approved: no draft label, the approval day is shown, a later draft stays private', async () => {
      await writeNotice(audience, 'Εγκεκριμένο', 'Approved', true)
      await app
        .get(PrivacyNoticeService)
        .saveDraft(
          audience,
          { contentEl: 'Νεότερο', contentEn: 'Newer secret' },
          await draftUpdatedAt(audience),
          'admin-1'
        )
      const el = await request(app.getHttpServer()).get(`/privacy/${path}`).set(HTML)
      expect(el.text).toContain('Εγκεκριμένο')
      expect(el.text).toContain('Εγκρίθηκε')
      expect(el.text).not.toContain('Προσχέδιο')
      expect(el.text).not.toContain('Νεότερο')
      const en = await request(app.getHttpServer()).get(`/privacy/${path}?lang=en`).set(HTML)
      expect(en.text).toContain('Approved:')
      expect(en.text).not.toContain('Draft')
      expect(en.text).not.toContain('Newer secret')
    })
  })

  describe('the notice goes through the sanitizer (spec, Security model)', () => {
    test('a <script> in a draft never reaches the page', async () => {
      await writeNotice(
        EnumPrivacyNoticeAudience.RIDER,
        'Καλημέρα <script>alert(1)</script> τέλος',
        'Hello <script>alert(1)</script> end'
      )
      for (const query of ['', '?lang=en']) {
        const res = await request(app.getHttpServer()).get(`/privacy/riders${query}`).set(HTML)
        expect(res.text).not.toMatch(/<script/i)
        expect(res.text).not.toContain('alert(1)</script>')
      }
    })

    test('event handlers and javascript: links in a draft are stripped', async () => {
      await writeNotice(
        EnumPrivacyNoticeAudience.RIDER,
        'x',
        'Hi <img src="a.png" onerror="alert(2)"> [click](javascript:alert(3)) <a href="javascript:alert(4)" onclick="alert(5)">z</a>'
      )
      const res = await request(app.getHttpServer()).get('/privacy/riders?lang=en').set(HTML)
      expect(res.text).not.toMatch(/onerror|onclick|javascript:/i)
    })

    test('pictures are dropped: a markdown picture and a raw <img> make no img tag, in either language', async () => {
      const picture =
        'Hi ![x](https://tracker.example/p.png) there <img src="https://tracker.example/q.png" alt="q"> end'
      await writeNotice(EnumPrivacyNoticeAudience.RIDER, picture, picture)
      for (const query of ['', '?lang=en']) {
        const res = await request(app.getHttpServer()).get(`/privacy/riders${query}`).set(HTML)
        expect(res.text).not.toMatch(/<img/i)
        expect(res.text).not.toContain('tracker.example')
        expect(res.text).toContain('Hi')
        expect(res.text).toContain('end')
      }
    })

    test('markers are filled before the page is made: a live setting shows in the page', async () => {
      await writeNotice(
        EnumPrivacyNoticeAudience.RIDER,
        'x',
        'We keep it {{customerDetailsRetentionMonths}}. Write {{privacyEmail}}'
      )
      const res = await request(app.getHttpServer()).get('/privacy/riders?lang=en').set(HTML)
      expect(res.text).toContain('We keep it 1 month.')
      expect(res.text).toContain('privacy@coop.gr')
    })
  })

  describe('as JSON, for anything that does not ask for HTML', () => {
    test('answers the text, isDraft and approvedAt', async () => {
      await writeNotice(EnumPrivacyNoticeAudience.CUSTOMER, 'Ελ', 'En')
      const draft = await request(app.getHttpServer()).get('/privacy/customers?lang=en')
      expect(draft.status).toBe(200)
      expect(draft.body).toEqual({
        audience: 'CUSTOMER',
        language: 'en',
        content: 'En',
        isDraft: true,
        approvedAt: null,
      })
    })

    test('after an approval, isDraft is false and approvedAt is a date; showVersion is not sent', async () => {
      await writeNotice(EnumPrivacyNoticeAudience.CUSTOMER, 'Ελ', 'En', true)
      const res = await request(app.getHttpServer()).get('/privacy/customers')
      expect(res.body.isDraft).toBe(false)
      expect(new Date(res.body.approvedAt).getTime()).not.toBeNaN()
      expect(res.body).not.toHaveProperty('showVersion')
    })
  })

  describe('a path that is not one of the three', () => {
    test.each(['/privacy/foo', '/privacy/rider', '/privacy/RIDERS', '/privacy/admins'])('%s is 404', async (path) => {
      expect((await request(app.getHttpServer()).get(path).set(HTML)).status).toBe(404)
      expect((await request(app.getHttpServer()).get(path)).status).toBe(404)
    })
  })

  describe.each(['/privacy', '/privacy-policy'])('%s', (path) => {
    test('is a short page linking all three notices, Greek by default', async () => {
      const res = await request(app.getHttpServer()).get(path).set(HTML)
      expect(res.status).toBe(200)
      expect(res.text).toContain('<html lang="el">')
      for (const notice of ['riders', 'restaurants', 'customers']) {
        expect(res.text).toContain(`href="/privacy/${notice}?lang=el"`)
      }
    })

    test('?lang=en links the English versions', async () => {
      const res = await request(app.getHttpServer()).get(`${path}?lang=en`).set(HTML)
      expect(res.text).toContain('<html lang="en">')
      for (const notice of ['riders', 'restaurants', 'customers']) {
        expect(res.text).toContain(`href="/privacy/${notice}?lang=en"`)
      }
    })

    test('as JSON it lists the three notices', async () => {
      const res = await request(app.getHttpServer()).get(`${path}?lang=en`)
      expect(res.body.notices.map((n: { audience: string }) => n.audience).sort()).toEqual([
        'CUSTOMER',
        'RESTAURANT',
        'RIDER',
      ])
    })
  })

  test('the instance name on the page is escaped, never markup', async () => {
    const config = app.get(ConfigDomainService) as unknown as { instanceConfig: { getDetails: () => Promise<unknown> } }
    config.instanceConfig.getDetails = async () => ({ name: 'A <b>Co</b>', imageUrl: '' })
    const res = await request(app.getHttpServer()).get('/privacy').set(HTML)
    expect(res.text).not.toContain('<b>Co</b>')
    expect(res.text).toContain('A &lt;b&gt;Co&lt;/b&gt;')
  })
})
