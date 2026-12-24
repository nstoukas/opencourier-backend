import { ConflictException } from '@nestjs/common'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { EnumCountryCode, Prisma } from '@prisma/types'
import { RESTAURANT_ERASED_SENTENCE } from 'src/domains/partner/partner-availability'
import { codeForSentence } from 'src/localization/error-sentences'
import { PartnerRepository } from './partner.repository'

describe('PartnerRepository.findPickupPoints (Spec 0018 AC-4)', () => {
  let repository: PartnerRepository
  let mockPrisma: any

  beforeEach(() => {
    mockPrisma = {
      partner: {
        findMany: jest.fn(),
      },
    }

    repository = new PartnerRepository(mockPrisma as unknown as PrismaService)
  })

  test('asks Prisma for partners whose pickupLocationId is not null, ordered by name asc, selecting id, name and location lat/lng', async () => {
    mockPrisma.partner.findMany.mockResolvedValueOnce([
      {
        id: 'partner-1',
        name: 'Alpha Pizza',
        pickupLocation: { latitude: 39.362, longitude: 22.942 },
      },
      {
        id: 'partner-2',
        name: 'Beta Burgers',
        pickupLocation: { latitude: 39.365, longitude: 22.945 },
      },
    ])

    const result = await repository.findPickupPoints()

    expect(mockPrisma.partner.findMany).toHaveBeenCalledWith({
      where: { pickupLocationId: { not: null } },
      select: {
        id: true,
        name: true,
        pickupLocation: { select: { latitude: true, longitude: true } },
      },
      orderBy: { name: 'asc' },
    })

    expect(result).toEqual([
      { id: 'partner-1', name: 'Alpha Pizza', latitude: 39.362, longitude: 22.942 },
      { id: 'partner-2', name: 'Beta Burgers', latitude: 39.365, longitude: 22.945 },
    ])
  })

  test('filters out partners whose pickupLocation resolves to null or missing', async () => {
    mockPrisma.partner.findMany.mockResolvedValueOnce([
      {
        id: 'partner-1',
        name: 'Alpha Pizza',
        pickupLocation: { latitude: 39.362, longitude: 22.942 },
      },
      {
        id: 'partner-orphan',
        name: 'Ghost Kitchen',
        pickupLocation: null,
      },
      {
        id: 'partner-2',
        name: 'Beta Burgers',
        pickupLocation: { latitude: 39.365, longitude: 22.945 },
      },
    ])

    const result = await repository.findPickupPoints()

    expect(result).toEqual([
      { id: 'partner-1', name: 'Alpha Pizza', latitude: 39.362, longitude: 22.942 },
      { id: 'partner-2', name: 'Beta Burgers', latitude: 39.365, longitude: 22.945 },
    ])
    expect(result.some((p) => p.id === 'partner-orphan')).toBe(false)
  })
})

// Spec 0023, AC-9: the usual prep time is written only when given (else the column default, 15, applies
// on create, and an update leaves it alone), and auth/me finds the restaurant by its user.
describe('PartnerRepository usualPrepMinutes (spec 0023, AC-9)', () => {
  let repository: PartnerRepository
  let mockPrisma: any
  const row = { id: 'partner-1', name: 'R73', usualPrepMinutes: 15, userId: 'user-1' }

  beforeEach(() => {
    mockPrisma = {
      user: { create: jest.fn().mockResolvedValue({ id: 'user-1', partner: row }) },
      location: { create: jest.fn() },
      partner: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue(row),
        findUnique: jest.fn().mockResolvedValue(row),
      },
      // Row 302: update runs inside $transaction so a refused write rolls back any new Location row too.
      $transaction: jest.fn().mockImplementation((work: (tx: typeof mockPrisma) => unknown) => work(mockPrisma)),
    }
    repository = new PartnerRepository(mockPrisma as unknown as PrismaService)
  })

  const login = { email: 'r73@volos.gr', hashedPassword: 'hash' }
  const partnerCreateData = () => mockPrisma.user.create.mock.calls[0][0].data.partner.create
  const userCreateData = () => mockPrisma.user.create.mock.calls[0][0].data

  test('createWithLogin writes no apiKey or apiKeyHash (spec 0037, AC-8)', async () => {
    await repository.createWithLogin({ name: 'R73', login })
    expect(userCreateData()).not.toHaveProperty('apiKey')
    expect(userCreateData()).not.toHaveProperty('apiKeyHash')
  })

  test('createWithLogin writes the usual prep time it was given, 0 included', async () => {
    await repository.createWithLogin({ name: 'R73', usualPrepMinutes: 0, login })
    expect(partnerCreateData().usualPrepMinutes).toBe(0)
  })

  test('createWithLogin without it leaves the column out, so the database default applies', async () => {
    await repository.createWithLogin({ name: 'R73', login })
    expect(partnerCreateData()).not.toHaveProperty('usualPrepMinutes')
  })

  test('update writes it when given and leaves it out when not', async () => {
    await repository.update('partner-1', { usualPrepMinutes: 30 })
    expect(mockPrisma.partner.updateMany.mock.calls[0][0]).toEqual({
      where: { id: 'partner-1', personalErasedAt: null },
      data: { usualPrepMinutes: 30 },
    })

    await repository.update('partner-1', { name: 'Renamed' })
    expect(mockPrisma.partner.updateMany.mock.calls[1][0]).toEqual({
      where: { id: 'partner-1', personalErasedAt: null },
      data: { name: 'Renamed' },
    })
    expect(mockPrisma.partner.updateMany.mock.calls[1][0].data.usualPrepMinutes).toBeUndefined()
  })

  test('findByUserId looks the restaurant up by userId, or answers null', async () => {
    const found = await repository.findByUserId('user-1')
    expect(mockPrisma.partner.findUnique).toHaveBeenCalledWith({ where: { userId: 'user-1' } })
    expect(found?.usualPrepMinutes).toBe(15)

    mockPrisma.partner.findUnique.mockResolvedValueOnce(null)
    expect(await repository.findByUserId('user-none')).toBeNull()
  })
})

// Row 106 (decision 106.1): the admin restaurants list search. One raw query finds the ids of the
// restaurants whose folded name, pickup address or sign in email holds every typed word, and the
// usual Prisma page is filtered by those ids. The SQL is tested as text: no test here runs SQL.
describe('PartnerRepository.findManyPaginated search (scope row 106)', () => {
  let repository: PartnerRepository
  let mockPrisma: { partner: { findMany: jest.Mock; count: jest.Mock }; $queryRaw: jest.Mock }

  // The exact list of fields the search folds, in order, as decision 106.1 names them.
  const SEARCHED_FIELDS = [
    'p."name"',
    'l."formattedAddress"',
    'l."addressLine1"',
    'l."street"',
    'l."houseNumber"',
    'l."city"',
    'u."email"',
  ]

  // The repository calls $queryRaw as a tagged template, so the mock receives the template strings
  // and then each interpolated value. Prisma.sql rebuilds the same query: `.text` is the PostgreSQL text sent to
  // the database (values as $1, $2…), `.values` the parameters sent beside it.
  const sentQuery = (): Prisma.Sql => {
    expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1)
    const [strings, ...values] = mockPrisma.$queryRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]]
    return Prisma.sql(strings, ...values)
  }
  const oneLine = (sql: string) => sql.replace(/\s+/g, ' ')
  const findManyArgs = () => mockPrisma.partner.findMany.mock.calls[0]?.[0]

  beforeEach(() => {
    mockPrisma = {
      partner: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
    }
    repository = new PartnerRepository(mockPrisma as unknown as PrismaService)
  })

  describe('no search', () => {
    test.each([[undefined], [''], ['   '], ['\t\n ']])('%p runs no raw query and puts no id rule in where', async (search) => {
      await repository.findManyPaginated(1, 10, search)

      expect(mockPrisma.$queryRaw).not.toHaveBeenCalled()
      expect(findManyArgs()?.where?.id).toBeUndefined()
      expect(mockPrisma.partner.count.mock.calls[0]?.[0]?.where?.id).toBeUndefined()
    })
  })

  describe('a search', () => {
    test('runs one $queryRaw and filters the page (rows and count) by the ids it returned', async () => {
      mockPrisma.$queryRaw.mockResolvedValueOnce([{ id: 'partner-nosh' }, { id: 'partner-iasonos' }])
      mockPrisma.partner.findMany.mockResolvedValueOnce([{ id: 'partner-nosh', name: 'Nosh' }])
      mockPrisma.partner.count.mockResolvedValueOnce(2)

      const result = await repository.findManyPaginated(1, 10, 'nosh')

      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1)
      expect(findManyArgs()).toEqual(
        expect.objectContaining({
          where: { id: { in: ['partner-nosh', 'partner-iasonos'] } },
          orderBy: { createdAt: 'desc' },
          take: 10,
          skip: 0,
        }),
      )
      expect(mockPrisma.partner.count.mock.calls[0]?.[0]?.where).toEqual({ id: { in: ['partner-nosh', 'partner-iasonos'] } })
      expect(result.data.map((partner) => partner.id)).toEqual(['partner-nosh'])
      expect(result.pagination?.totalItems).toBe(2)
    })

    test('no matching restaurant filters by an empty id list and returns an empty page', async () => {
      mockPrisma.$queryRaw.mockResolvedValueOnce([])

      const result = await repository.findManyPaginated(1, 10, 'nothing-matches')

      expect(findManyArgs()?.where).toEqual({ id: { in: [] } })
      expect(result.data).toEqual([])
      expect(result.pagination?.totalItems).toBe(0)
    })

    test('folds through oc_search_fold over the name, the five pickup address fields and the email, joined by chr(10)', async () => {
      await repository.findManyPaginated(1, 10, 'nosh')

      const sql = oneLine(sentQuery().text)
      expect(sql).toContain(`oc_search_fold(concat_ws(chr(10), ${SEARCHED_FIELDS.join(', ')})) LIKE $1`)
      expect(sql).toContain('FROM "Partner" p')
      expect(sql).toContain('LEFT JOIN "Location" l ON l."id" = p."pickupLocationId"')
      expect(sql).toContain('LEFT JOIN "User" u ON u."id" = p."userId"')
    })

    test.each(SEARCHED_FIELDS)('the folded text includes %s', async (field) => {
      await repository.findManyPaginated(1, 10, 'nosh')

      const concat = oneLine(sentQuery().text).match(/concat_ws\(chr\(10\), ([^)]*)\)/)
      expect(concat).not.toBeNull()
      expect(concat?.[1]?.split(', ')).toContain(field)
    })

    // Spec 0108 (AC-6): a dispatcher may not learn a login email by searching for it.
    test('with searchLoginEmails false the folded text holds the other fields and not the email', async () => {
      await repository.findManyPaginated(1, 10, 'nosh', false)

      const concat = oneLine(sentQuery().text).match(/concat_ws\(chr\(10\), ([^)]*)\)/)
      expect(concat?.[1]?.split(', ')).toEqual(SEARCHED_FIELDS.filter((field) => field !== 'u."email"'))
    })

    test('one word gives one LIKE condition', async () => {
      await repository.findManyPaginated(1, 10, 'nosh')

      const query = sentQuery()
      expect(query.text.match(/ LIKE /g)).toHaveLength(1)
      expect(query.values).toEqual(['%nosh%'])
    })

    test('two words give two LIKE conditions joined by AND, never OR', async () => {
      await repository.findManyPaginated(1, 10, 'Νόσης  Ιάσονος')

      const query = sentQuery()
      const sql = oneLine(query.text)
      expect(sql.match(/ LIKE \$\d/g)).toEqual([' LIKE $1', ' LIKE $2'])
      expect(sql).toMatch(/LIKE \$1 AND oc_search_fold\(/)
      expect(sql).not.toMatch(/\bOR\b/i)
      expect(query.values).toEqual(['%νοσησ%', '%ιασονοσ%'])
    })

    test.each([
      ['ΝΟΣΗ', '%νοση%'],
      ['Νόσης', '%νοσησ%'],
      ['ΙΆΣΟΝΟΣ', '%ιασονοσ%'],
      ['Café', '%cafe%'],
      ['NOSH@Volos.GR', '%nosh@volos.gr%'],
    ])('folds the typed word %p to the parameter %p', async (search, parameter) => {
      await repository.findManyPaginated(1, 10, search)

      expect(sentQuery().values).toEqual([parameter])
    })

    test.each([
      ['50%', '%50\\%%'],
      ['a_b', '%a\\_b%'],
      ['back\\slash', '%back\\\\slash%'],
    ])('LIKE escapes %p to the parameter %p', async (search, parameter) => {
      await repository.findManyPaginated(1, 10, search)

      expect(sentQuery().values).toEqual([parameter])
    })

    test('the typed text reaches the database only as a parameter, never inside the SQL text', async () => {
      const typed = `zqxmarker'); DELETE FROM "Partner"; --`
      await repository.findManyPaginated(1, 10, typed)

      const query = sentQuery()
      const rawStrings = (mockPrisma.$queryRaw.mock.calls[0]?.[0] as TemplateStringsArray).join('')
      for (const text of [query.text, query.sql, rawStrings]) {
        expect(text).not.toContain('zqxmarker')
        expect(text).not.toContain('DELETE')
      }
      expect(query.values.join(' ')).toContain('zqxmarker')
    })
  })
})

describe('PartnerRepository (Spec 0037, AC-5; Row 162)', () => {
  let repository: PartnerRepository
  let mockPrisma: any

  beforeEach(() => {
    mockPrisma = {
      location: { create: jest.fn() },
      partner: {
        findUniqueOrThrow: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn(),
        count: jest.fn(),
      },
      $transaction: jest.fn().mockImplementation((work: (tx: typeof mockPrisma) => unknown) => work(mockPrisma)),
    }
    repository = new PartnerRepository(mockPrisma as unknown as PrismaService)
  })

  test('selects user email, apiKeyCreatedAt, and apiKeyRemovedByResetAt in findByIdOrThrow', async () => {
    const row = {
      id: 'partner-1',
      name: 'R73',
      usualPrepMinutes: 15,
      userId: 'user-1',
      user: { email: 'r73@volos.gr', apiKeyCreatedAt: new Date('2026-11-18T10:00:00Z'), apiKeyRemovedByResetAt: null },
      pickupLocation: null,
    }
    mockPrisma.partner.findUniqueOrThrow.mockResolvedValue(row)

    const result = await repository.findByIdOrThrow('partner-1')

    expect(mockPrisma.partner.findUniqueOrThrow).toHaveBeenCalledWith({
      where: { id: 'partner-1' },
      include: {
        user: { select: { email: true, apiKeyCreatedAt: true, apiKeyRemovedByResetAt: true } },
        pickupLocation: true,
      },
    })
    expect(result.userApiKeyCreatedAt).toEqual(new Date('2026-11-18T10:00:00Z'))
    expect(result.userApiKeyRemovedByResetAt).toBeNull()
  })

  test('Row 162 Clause 1: findByIdOrThrow hydrates userApiKeyRemovedByResetAt when reset switched key off', async () => {
    const resetDate = new Date('2026-11-25T14:05:00Z')
    const row = {
      id: 'partner-2',
      name: 'To Steki',
      usualPrepMinutes: 15,
      userId: 'user-2',
      user: {
        email: 'steki@volos.gr',
        apiKeyCreatedAt: null,
        apiKeyRemovedByResetAt: resetDate,
      },
      pickupLocation: null,
    }
    mockPrisma.partner.findUniqueOrThrow.mockResolvedValue(row)

    const result = await repository.findByIdOrThrow('partner-2')

    expect(result.userApiKeyRemovedByResetAt).toEqual(resetDate)
    expect(result.userApiKeyCreatedAt).toBeNull()
  })

  test('Row 162 Clause 1 & 3: partner.update includes apiKeyRemovedByResetAt in user select and hydrates it', async () => {
    const resetDate = new Date('2026-11-25T14:05:00Z')
    const row = {
      id: 'partner-3',
      name: 'Updated Name',
      usualPrepMinutes: 20,
      userId: 'user-3',
      user: {
        email: 'up@volos.gr',
        apiKeyCreatedAt: null,
        apiKeyRemovedByResetAt: resetDate,
      },
      pickupLocation: null,
    }
    mockPrisma.partner.findUniqueOrThrow.mockResolvedValue(row)

    const result = await repository.update('partner-3', { name: 'Updated Name' })

    expect(mockPrisma.partner.updateMany).toHaveBeenCalledWith({
      where: { id: 'partner-3', personalErasedAt: null },
      data: { name: 'Updated Name' },
    })
    expect(mockPrisma.partner.findUniqueOrThrow).toHaveBeenCalledWith({
      where: { id: 'partner-3' },
      include: {
        user: { select: { email: true, apiKeyCreatedAt: true, apiKeyRemovedByResetAt: true } },
        pickupLocation: true,
      },
    })
    expect(result.userApiKeyRemovedByResetAt).toEqual(resetDate)
  })
})

// Spec 0079 AC-8, spec 0078 AC-19: makeSecret reads findWebhookTarget to decide whether the restaurant's name was
// erased (personalErasedAt) before checking the address or key. Without personalErasedAt in the select, that refusal
// can never trigger.
describe('PartnerRepository.findWebhookTarget (spec 0079, AC-8; spec 0078, AC-19)', () => {
  let repository: PartnerRepository
  let mockPrisma: { partner: { findUnique: jest.Mock } }

  beforeEach(() => {
    mockPrisma = {
      partner: {
        findUnique: jest.fn(),
      },
    }
    repository = new PartnerRepository(mockPrisma as unknown as PrismaService)
  })

  test('selects personalErasedAt alongside the webhook address and encrypted secret columns', async () => {
    const erasedAt = new Date('2026-12-01T10:00:00Z')
    const row = {
      personalErasedAt: erasedAt,
      webhookUrl: null,
      webhookSecretEncrypted: null,
      webhookSecretCreatedAt: null,
      webhookPreviousSecretEncrypted: null,
      webhookPreviousSecretUntil: null,
    }
    mockPrisma.partner.findUnique.mockResolvedValueOnce(row)

    const result = await repository.findWebhookTarget('partner-erased')

    expect(mockPrisma.partner.findUnique).toHaveBeenCalledWith({
      where: { id: 'partner-erased' },
      select: {
        personalErasedAt: true,
        webhookUrl: true,
        webhookSecretEncrypted: true,
        webhookSecretCreatedAt: true,
        webhookPreviousSecretEncrypted: true,
        webhookPreviousSecretUntil: true,
      },
    })
    expect(result).toEqual(row)
    expect(result?.personalErasedAt).toEqual(erasedAt)
  })

  test('returns personalErasedAt as null for a live restaurant, and null for an unknown id', async () => {
    const row = {
      personalErasedAt: null,
      webhookUrl: 'https://own.example/hook',
      webhookSecretEncrypted: 'v1:iv:tag:cipher',
      webhookSecretCreatedAt: new Date('2026-12-10T10:00:00Z'),
      webhookPreviousSecretEncrypted: null,
      webhookPreviousSecretUntil: null,
    }
    mockPrisma.partner.findUnique.mockResolvedValueOnce(row).mockResolvedValueOnce(null)

    const live = await repository.findWebhookTarget('partner-live')
    expect(live?.personalErasedAt).toBeNull()
    expect(live?.webhookUrl).toBe('https://own.example/hook')

    const missing = await repository.findWebhookTarget('partner-missing')
    expect(missing).toBeNull()
  })
})

// Spec 0079 AC-8: a new secret is written only if, at the write itself, the restaurant still has a webhook address,
// its name has not been erased, and its stored secret is still the one being replaced (null when there was none).
// Using `updateMany` with all three conditions stops a concurrent erase, address removal, or another admin's new
// secret from being overwritten blindly.
describe('PartnerRepository.saveNewWebhookSecret (spec 0079, AC-8)', () => {
  let repository: PartnerRepository
  let mockPrisma: { partner: { updateMany: jest.Mock; update: jest.Mock } }
  const createdAt = new Date('2026-12-22T01:00:00Z')
  const previousUntil = new Date('2026-12-23T01:00:00Z')

  beforeEach(() => {
    mockPrisma = {
      partner: {
        updateMany: jest.fn(),
        update: jest.fn(),
      },
    }
    repository = new PartnerRepository(mockPrisma as unknown as PrismaService)
  })

  test('writes all four secret columns only while personalErasedAt is null, webhookUrl is not null, and webhookSecretEncrypted is still null, returning true when 1 row matched', async () => {
    mockPrisma.partner.updateMany.mockResolvedValueOnce({ count: 1 })
    const secret = {
      webhookSecretEncrypted: 'v1:iv-new:tag-new:cipher-new',
      webhookSecretCreatedAt: createdAt,
      webhookPreviousSecretEncrypted: null,
      webhookPreviousSecretUntil: null,
    }

    const saved = await repository.saveNewWebhookSecret('partner-1', secret)

    expect(saved).toBe(true)
    expect(mockPrisma.partner.updateMany).toHaveBeenCalledTimes(1)
    expect(mockPrisma.partner.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'partner-1',
        personalErasedAt: null,
        webhookUrl: { not: null },
        webhookSecretEncrypted: null,
      },
      data: {
        webhookSecretEncrypted: 'v1:iv-new:tag-new:cipher-new',
        webhookSecretCreatedAt: createdAt,
        webhookPreviousSecretEncrypted: null,
        webhookPreviousSecretUntil: null,
      },
    })
    expect(mockPrisma.partner.update).not.toHaveBeenCalled()
  })

  test('writes the previous secret and its expiry date alongside the new secret on rotation, requiring webhookSecretEncrypted to still hold the replaced secret', async () => {
    mockPrisma.partner.updateMany.mockResolvedValueOnce({ count: 1 })
    const secret = {
      webhookSecretEncrypted: 'v1:iv-next:tag-next:cipher-next',
      webhookSecretCreatedAt: createdAt,
      webhookPreviousSecretEncrypted: 'v1:iv-old:tag-old:cipher-old',
      webhookPreviousSecretUntil: previousUntil,
    }

    const saved = await repository.saveNewWebhookSecret('partner-1', secret)

    expect(saved).toBe(true)
    expect(mockPrisma.partner.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'partner-1',
        personalErasedAt: null,
        webhookUrl: { not: null },
        webhookSecretEncrypted: 'v1:iv-old:tag-old:cipher-old',
      },
      data: {
        webhookSecretEncrypted: 'v1:iv-next:tag-next:cipher-next',
        webhookSecretCreatedAt: createdAt,
        webhookPreviousSecretEncrypted: 'v1:iv-old:tag-old:cipher-old',
        webhookPreviousSecretUntil: previousUntil,
      },
    })
  })

  test('returns false when no row matched (erased, address removed, secret changed by another admin, or restaurant gone at write time)', async () => {
    mockPrisma.partner.updateMany.mockResolvedValueOnce({ count: 0 })

    const saved = await repository.saveNewWebhookSecret('partner-1', {
      webhookSecretEncrypted: 'v1:iv-new:tag-new:cipher-new',
      webhookSecretCreatedAt: createdAt,
      webhookPreviousSecretEncrypted: null,
      webhookPreviousSecretUntil: null,
    })

    expect(saved).toBe(false)
    expect(mockPrisma.partner.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'partner-1',
        personalErasedAt: null,
        webhookUrl: { not: null },
        webhookSecretEncrypted: null,
      },
      data: {
        webhookSecretEncrypted: 'v1:iv-new:tag-new:cipher-new',
        webhookSecretCreatedAt: createdAt,
        webhookPreviousSecretEncrypted: null,
        webhookPreviousSecretUntil: null,
      },
    })
  })
})

// Scope row 302 (spec 0078, AC-19): the restaurant edit's write itself refuses an erased restaurant with
// 409 RESTAURANT_ERASED, and creates any new pickup Location inside the same transaction so a refusal rolls it back.
describe('PartnerRepository.update erase guard (row 302, spec 0078 AC-19)', () => {
  const newPickup = {
    street: 'Ermou',
    houseNumber: '5',
    city: 'Volos',
    state: 'Magnesia',
    stateCode: 'Magnesia',
    zipCode: '38221',
    countryCode: EnumCountryCode.GR,
    latitude: 39.363,
    longitude: 22.945,
    formattedAddress: 'Ermou 5, Volos',
  }

  let tx: {
    location: { create: jest.Mock }
    partner: { updateMany: jest.Mock; findUniqueOrThrow: jest.Mock }
  }
  let mockPrisma: {
    location: { create: jest.Mock }
    partner: { updateMany: jest.Mock; findUniqueOrThrow: jest.Mock }
    $transaction: jest.Mock
  }
  let repository: PartnerRepository

  beforeEach(() => {
    tx = {
      location: { create: jest.fn().mockResolvedValue({ id: 'loc-new' }) },
      partner: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 'partner-1',
          name: 'Renamed',
          pickupLocationId: 'loc-new',
          user: { email: 'r@volos.gr', apiKeyCreatedAt: null, apiKeyRemovedByResetAt: null },
          pickupLocation: { id: 'loc-new', street: 'Ermou' },
        }),
      },
    }
    mockPrisma = {
      // Top-level location.create must NEVER be called: creating outside tx would leave an orphan row on refusal.
      location: { create: jest.fn() },
      partner: { updateMany: jest.fn(), findUniqueOrThrow: jest.fn() },
      $transaction: jest.fn().mockImplementation((work: (client: typeof tx) => unknown) => work(tx)),
    }
    repository = new PartnerRepository(mockPrisma as unknown as PrismaService)
  })

  test('creates newPickup inside the transaction and guards updateMany with personalErasedAt: null', async () => {
    const result = await repository.update('partner-1', { name: 'Renamed' }, newPickup)

    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1)
    expect(mockPrisma.location.create).not.toHaveBeenCalled()
    expect(tx.location.create).toHaveBeenCalledWith({ data: newPickup })
    expect(tx.partner.updateMany).toHaveBeenCalledWith({
      where: { id: 'partner-1', personalErasedAt: null },
      data: expect.objectContaining({ name: 'Renamed', pickupLocationId: 'loc-new' }),
    })
    expect(result.pickupLocationId).toBe('loc-new')
  })

  test('throws 409 RESTAURANT_ERASED inside the transaction when updateMany matches 0 rows (erased between read and write)', async () => {
    tx.partner.updateMany.mockResolvedValueOnce({ count: 0 })

    let caught: unknown
    try {
      await repository.update('partner-1', { name: 'Back From Erased' }, newPickup)
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(ConflictException)
    expect((caught as ConflictException).getStatus()).toBe(409)
    expect((caught as ConflictException).message).toBe(RESTAURANT_ERASED_SENTENCE)
    expect(codeForSentence((caught as ConflictException).message)).toBe('RESTAURANT_ERASED')
    expect(mockPrisma.location.create).not.toHaveBeenCalled()
    expect(tx.partner.findUniqueOrThrow).not.toHaveBeenCalled()
  })
})
