import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import fs from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { EnumErasedRecordType } from '@prisma/types'
import { Prisma } from '@prisma/types'
import { ErasedRecordEntry } from 'src/persistence/repositories/data-request.repository'
import { erasedListJson, parseErasedList } from './erased-list'

// Spec 0078 (row 46 slice 5), AC-27 and AC-28: the three scripts (scripts/privacyCleanedCopy.ts, privacyErasedList.ts,
// privacyEraseAgain.ts), run with EVERY repository, service and PrismaService stood in for. No database, Redis or
// MinIO is reached, and the scripts are only ever run here, never for real. A script runs its `main()` the moment it
// is loaded, so each test loads a fresh copy and waits for it to finish, then reads what it printed, how it exited,
// what it did to its file and whether it disconnected.
//
// Exit codes: `process.exit(n)` ends the script on the spot; `process.exitCode = 1` lets it finish and then exits 1.
// The tests record both.

// `mock` in the name is what lets jest.mock factories below read it.
const mockState = {
  disconnects: 0,
  // Lets a test make $disconnect fail after the work has finished.
  disconnect: jest.fn(),
  // True once a script has called process.exit: after that it must not reach the database.
  exited: false,
  databaseRecords: [] as { recordType: string; recordId: string }[],
  refuseUnlessOnUtc: jest.fn(),
  findErasedSince: jest.fn(),
  eraseAgain: jest.fn(),
  make: jest.fn(),
  // The refusal class the script loaded: each script run has its own copy of the modules, so the test asks it here.
  Refused: Error as new (message: string) => Error,
}

jest.mock('src/services/prisma/prisma.service', () => ({
  PrismaService: function () {
    if (mockState.exited) throw new Error('The script went on to the database after process.exit')
    return {
      refuseUnlessOnUtc: () => mockState.refuseUnlessOnUtc(),
      $disconnect: async () => {
        mockState.disconnects++
        await mockState.disconnect()
      },
    }
  },
}))
jest.mock('src/persistence/repositories/data-request.repository', () => ({
  DataRequestRepository: function () {
    return { findErasedSince: (...args: unknown[]) => mockState.findErasedSince(...args) }
  },
}))
jest.mock('src/domains/privacy/erase-again.service', () => ({
  EraseAgainService: function () {
    return { eraseAgain: (...args: unknown[]) => mockState.eraseAgain(...args) }
  },
}))
jest.mock('src/domains/privacy/cleaned-copy.service', () => {
  class CleanedCopyRefused extends Error {}
  mockState.Refused = CleanedCopyRefused
  return {
    CleanedCopyRefused,
    CleanedCopyService: function () {
      return { make: () => mockState.make() }
    },
  }
})
jest.mock('src/persistence/repositories/cleaned-copy.repository', () => ({ CleanedCopyRepository: function () {} }))
jest.mock('src/persistence/repositories/case-text-erasure.repository', () => ({
  CaseTextErasureRepository: function () {},
}))
jest.mock('src/persistence/repositories/customer-erasure.repository', () => ({
  CustomerErasureRepository: function () {},
}))
jest.mock('src/persistence/repositories/data-subject.repository', () => ({ DataSubjectRepository: function () {} }))
jest.mock('src/persistence/repositories/location.repository', () => ({ LocationRepository: function () {} }))
jest.mock('src/persistence/repositories/config.repository', () => ({ ConfigRepository: function () {} }))
jest.mock('src/domains/config/config.domain.service', () => ({ ConfigDomainService: function () {} }))
jest.mock('src/domains/config/instance-config.domain.service', () => ({ InstanceConfigDomainService: function () {} }))
jest.mock('src/integrations/minioStorage/minioStorage.service', () => ({ MinioStorageService: function () {} }))
jest.mock('@nestjs/config', () => ({ ConfigService: function () {} }))

// What the end of a script looks like from outside.
interface Outcome {
  // The code of the first process.exit(n), or null when the script never called it.
  exit: number | null
  // process.exitCode when the script finished.
  exitCode: number | undefined
  out: string
  err: string
}

class ExitSignal extends Error {}

async function runScript(name: string, args: string[]): Promise<Outcome> {
  const exits: number[] = []
  const out: string[] = []
  const err: string[] = []
  jest.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => void out.push(parts.join(' ')))
  jest.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => void err.push(parts.map(String).join(' ')))
  // process.exit(2) (a wrong call) stops the script there, as for real. Any other exit only records, because the last
  // .catch calls it with nobody to catch a throw; a script that goes on after such an exit would touch the database, and
  // the PrismaService stand-in below turns that into an error the test sees.
  jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exits.push(code ?? 0)
    mockState.exited = true
    if (exits.length === 1 && code === 2) throw new ExitSignal('exit 2')
    return undefined as never
  }) as typeof process.exit)
  const argvBefore = process.argv
  process.argv = ['node', name, ...args]
  process.exitCode = undefined
  try {
    // `require`, not `import`: it must run inside isolateModules, which a deferred import() would not.
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
      require(`../../../scripts/${name}`)
    })
    // Its main() is async; it only awaits mocks, so a pass through the event loop lets it finish.
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    const exitCode = process.exitCode as number | undefined
    return { exit: exits[0] ?? null, exitCode, out: out.join('\n'), err: err.join('\n') }
  } finally {
    process.argv = argvBefore
    process.exitCode = undefined
  }
}

const { DELIVERY, QUOTE, COURIER, PARTNER } = EnumErasedRecordType
const NOW = new Date('2026-12-18T10:00:00Z')
const DAY_MS = 24 * 60 * 60 * 1000
// The erased list script reads the real clock, so its records are dated from it.
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS)
const entry = (recordType: EnumErasedRecordType, recordId: string, erasedAt: Date): ErasedRecordEntry => ({
  recordType,
  recordId,
  erasedAt,
})

// A database error as Prisma raises it: its message repeats the call's data, a customer's name and phone included.
function prismaErrorWithACustomer(): Error {
  return new Prisma.PrismaClientKnownRequestError('Invalid call: name "Eleni Papadaki", phone "+306912345678"', {
    code: 'P2002',
    clientVersion: 'test',
  })
}
const THE_CUSTOMER = /Eleni|Papadaki|6912345678/

describe('The privacy scripts (spec 0078, AC-27, AC-28)', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'privacy-scripts-'))
    mockState.disconnects = 0
    mockState.disconnect.mockReset().mockResolvedValue(undefined)
    mockState.exited = false
    mockState.refuseUnlessOnUtc.mockReset().mockResolvedValue(undefined)
    mockState.findErasedSince.mockReset()
    mockState.eraseAgain.mockReset()
    mockState.make.mockReset()
  })

  afterEach(() => {
    jest.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  })

  describe('privacyCleanedCopy (AC-27)', () => {
    // Fixed line printed before the error when CleanedCopyService.make() fails on a fault (row 425).
    const STOPPED_ON_A_FAULT = 'The cleaning stopped on a fault. Nothing was saved. You can run the command again.'

    test('a clean copy: prints each step, exits 0, prints no complaint, and disconnects', async () => {
      mockState.make.mockResolvedValue({ changed: [{ step: 'Delivery cleared', rows: 4 }], left: [] })

      const outcome = await runScript('privacyCleanedCopy', [])

      expect(outcome.out).toContain('Delivery cleared: 4')
      expect(outcome.err).toBe('')
      expect(outcome.exit).toBeNull()
      expect(outcome.exitCode).toBeUndefined()
      expect(mockState.disconnects).toBe(1)
    })

    test('anything left: names it, says not to keep the copy, and exits 1', async () => {
      mockState.make.mockResolvedValue({
        changed: [],
        left: [{ what: 'Delivery.orderReference: an email address', rows: 2 }],
      })

      const outcome = await runScript('privacyCleanedCopy', [])

      expect(outcome.err).toContain('NOT CLEAN')
      expect(outcome.err).toContain('  Delivery.orderReference: an email address: 2')
      expect(outcome.err).not.toContain('2 rows')
      // The changes were saved even when NOT CLEAN, so the "nothing was saved" sentence must not appear.
      expect(outcome.err).not.toContain(STOPPED_ON_A_FAULT)
      expect(outcome.exitCode).toBe(1)
      expect(mockState.disconnects).toBe(1)
    })

    test('a refusal prints its sentence only, exits 1, and still disconnects', async () => {
      mockState.make.mockImplementation(async () => {
        throw new mockState.Refused('Refused: the database is called live, not *_cleancopy')
      })

      const outcome = await runScript('privacyCleanedCopy', [])

      // Strict equality also guarantees the "stopped on a fault" sentence is not printed for a refusal.
      expect(outcome.err).toBe('Refused: the database is called live, not *_cleancopy')
      expect(outcome.exit).toBe(1)
      expect(mockState.disconnects).toBe(1)
    })

    test('any other fault prints the "nothing was saved" sentence before the error, exits 1, and still disconnects (row 425)', async () => {
      mockState.make.mockRejectedValue(new Error('connection lost'))

      const outcome = await runScript('privacyCleanedCopy', [])

      const lines = outcome.err.split('\n')
      expect(lines[0]).toBe(STOPPED_ON_A_FAULT)
      expect(lines[1]).toContain('connection lost')
      expect(outcome.out).toBe('')
      expect(outcome.exit).toBe(1)
      expect(mockState.disconnects).toBe(1)
    })

    test('a database error that repeats a customer prints the fault sentence before the safe error line and never customer data (clause H, row 425)', async () => {
      mockState.make.mockRejectedValue(prismaErrorWithACustomer())

      const outcome = await runScript('privacyCleanedCopy', [])

      const lines = outcome.err.split('\n')
      expect(lines[0]).toBe(STOPPED_ON_A_FAULT)
      expect(lines[1]).toContain('P2002')
      expect(outcome.out + outcome.err).not.toMatch(THE_CUSTOMER)
      expect(outcome.exit).toBe(1)
      expect(mockState.disconnects).toBe(1)
    })

    test('a non-Error thrown by make prints the fault sentence before the safe error line and never customer data (row 425)', async () => {
      mockState.make.mockRejectedValue('Eleni Papadaki 6912345678')

      const outcome = await runScript('privacyCleanedCopy', [])

      const lines = outcome.err.split('\n')
      expect(lines[0]).toBe(STOPPED_ON_A_FAULT)
      expect(lines[1]).toContain('not an Error')
      expect(outcome.out + outcome.err).not.toMatch(THE_CUSTOMER)
      expect(outcome.exit).toBe(1)
      expect(mockState.disconnects).toBe(1)
    })

    test('a fault after make has answered ($disconnect rejects) does not print the "nothing was saved" sentence (row 425)', async () => {
      mockState.make.mockResolvedValue({ changed: [{ step: 'Delivery cleared', rows: 4 }], left: [] })
      mockState.disconnect.mockRejectedValue(new Error('disconnect failed'))

      const outcome = await runScript('privacyCleanedCopy', [])

      expect(outcome.out).toContain('Delivery cleared: 4')
      expect(outcome.err).not.toContain(STOPPED_ON_A_FAULT)
      expect(outcome.err).toContain('disconnect failed')
      expect(outcome.exit).toBe(1)
      expect(mockState.disconnects).toBe(1)
    })

    test('a fault in $disconnect after a NOT CLEAN copy does not print the "nothing was saved" sentence either (row 425)', async () => {
      mockState.make.mockResolvedValue({
        changed: [{ step: 'Delivery cleared', rows: 4 }],
        left: [{ what: 'Delivery.orderReference: an email address', rows: 2 }],
      })
      mockState.disconnect.mockRejectedValue(new Error('disconnect failed'))

      const outcome = await runScript('privacyCleanedCopy', [])

      expect(outcome.err).toContain('NOT CLEAN')
      expect(outcome.err).toContain('disconnect failed')
      expect(outcome.err).not.toContain(STOPPED_ON_A_FAULT)
      expect(outcome.exit).toBe(1)
      expect(mockState.disconnects).toBe(1)
    })

    test('calls refuseUnlessOnUtc before CleanedCopyService.make runs (row 303)', async () => {
      const order: string[] = []
      mockState.refuseUnlessOnUtc.mockImplementation(async () => {
        order.push('refuseUnlessOnUtc')
      })
      mockState.make.mockImplementation(async () => {
        order.push('make')
        return { changed: [], left: [] }
      })

      const outcome = await runScript('privacyCleanedCopy', [])

      expect(outcome.exit).toBeNull()
      expect(order).toEqual(['refuseUnlessOnUtc', 'make'])
    })

    test('when refuseUnlessOnUtc rejects: changes nothing, still disconnects, and exits 1 (row 303)', async () => {
      mockState.refuseUnlessOnUtc.mockRejectedValue(new Error('The database connection is on Europe/Athens, not UTC'))
      mockState.make.mockResolvedValue({ changed: [{ step: 'Delivery cleared', rows: 1 }], left: [] })

      const outcome = await runScript('privacyCleanedCopy', [])

      expect(mockState.make).not.toHaveBeenCalled()
      expect(outcome.out).toBe('')
      expect(outcome.err).not.toContain(STOPPED_ON_A_FAULT)
      expect(outcome.err).toContain('The database connection is on Europe/Athens, not UTC')
      expect(outcome.exit).toBe(1)
      expect(mockState.disconnects).toBe(1)
    })
  })

  describe('privacyErasedList (AC-28)', () => {
    const FILE = 'erased-list.json'
    const writeList = (records: ErasedRecordEntry[], writtenAt: Date = daysAgo(1)) => {
      writeFileSync(join(dir, FILE), erasedListJson(records, writtenAt))
      return join(dir, FILE)
    }
    const listedNow = () => parseErasedList(readFileSync(join(dir, FILE), 'utf8')).records
    const keys = (records: ErasedRecordEntry[]) => records.map((r) => `${r.recordType} ${r.recordId}`)

    test.each([[[]], [['--old']], [['list.json', '--first']], [['--new']]])(
      'bad arguments %j: usage, exit 2, and the database is never touched',
      async (args) => {
        const outcome = await runScript('privacyErasedList', args)

        expect(outcome.exit).toBe(2)
        expect(outcome.err).toContain('Usage')
        expect(mockState.findErasedSince).not.toHaveBeenCalled()
      }
    )

    describe('with no file there (clause A)', () => {
      test('refuses without --new: exit 1, nothing written, the database not even asked', async () => {
        const file = join(dir, FILE)

        const outcome = await runScript('privacyErasedList', [file])

        expect(outcome.exit).toBe(1)
        expect(outcome.err).toContain('--new')
        expect(existsSync(file)).toBe(false)
        expect(existsSync(`${file}.partial`)).toBe(false)
        expect(mockState.findErasedSince).not.toHaveBeenCalled()
      })

      test('with --new it is the first list: what the database knows is written', async () => {
        const file = join(dir, FILE)
        mockState.findErasedSince.mockResolvedValue([entry(DELIVERY, 'd-1', daysAgo(2))])

        const outcome = await runScript('privacyErasedList', [file, '--new'])

        expect(outcome.exit).toBeNull()
        expect(keys(listedNow())).toEqual(['DELIVERY d-1'])
        expect(outcome.out).toContain('Wrote 1 erased records')
      })
    })

    test('writes the list whole to <file>.partial and renames it, so nobody reads half a list', async () => {
      const file = writeList([])
      mockState.findErasedSince.mockResolvedValue([entry(DELIVERY, 'd-1', daysAgo(2)), entry(QUOTE, 'q-1', daysAgo(2))])
      // At the moment of the rename, the partial file must hold the whole list and the old one is still the old one.
      const atRename: { partialText: string; finalText: string }[] = []
      // Taken before the spy, or the spy would call itself.
      const realRename = fs.renameSync
      jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        atRename.push({ partialText: readFileSync(String(from), 'utf8'), finalText: readFileSync(String(to), 'utf8') })
        realRename(from, to)
      })

      const outcome = await runScript('privacyErasedList', [file])

      expect(atRename).toHaveLength(1)
      expect(keys(parseErasedList(atRename[0]?.partialText ?? '').records)).toEqual(['DELIVERY d-1', 'QUOTE q-1'])
      expect(parseErasedList(atRename[0]?.finalText ?? '').records).toEqual([])
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ format: 'opencourier-erased-list/2' })
      expect(existsSync(`${file}.partial`)).toBe(false)
      expect(outcome.out).toContain('Wrote 2 erased records')
      expect(outcome.exit).toBeNull()
      expect(mockState.disconnects).toBe(1)
    })

    test('asks the database for the last 90 days only', async () => {
      mockState.findErasedSince.mockResolvedValue([])
      const before = Date.now()

      await runScript('privacyErasedList', [writeList([])])

      const since = mockState.findErasedSince.mock.calls[0]?.[0] as Date
      expect(Math.abs(before - since.getTime() - 90 * DAY_MS)).toBeLessThan(60_000)
    })

    describe('what the new list holds (clause A)', () => {
      test('a person the restored database forgot stays on the list, with the day they were erased', async () => {
        const erasedAfterTheBackup = daysAgo(3)
        const file = writeList([entry(COURIER, 'rider-1', erasedAfterTheBackup), entry(DELIVERY, 'd-old', daysAgo(40))])
        mockState.findErasedSince.mockResolvedValue([entry(DELIVERY, 'd-old', daysAgo(40))])

        await runScript('privacyErasedList', [file])

        expect(listedNow()).toEqual(
          [entry(COURIER, 'rider-1', erasedAfterTheBackup), entry(DELIVERY, 'd-old', daysAgo(40))].map((record) => ({
            ...record,
            erasedAt: expect.any(Date),
          }))
        )
        expect(keys(listedNow())).toEqual(['COURIER rider-1', 'DELIVERY d-old'])
        expect(listedNow()[0]?.erasedAt.getTime()).toBe(erasedAfterTheBackup.getTime())
      })

      test('a record in both the file and the database keeps the LATER erase, whichever holds it', async () => {
        const earlier = daysAgo(20)
        const later = daysAgo(2)
        const file = writeList([entry(DELIVERY, 'in-file-later', later), entry(DELIVERY, 'in-db-later', earlier)])
        mockState.findErasedSince.mockResolvedValue([
          entry(DELIVERY, 'in-file-later', earlier),
          entry(DELIVERY, 'in-db-later', later),
        ])

        await runScript('privacyErasedList', [file])

        const byId = Object.fromEntries(listedNow().map((r) => [r.recordId, r.erasedAt.getTime()]))
        expect(byId).toEqual({ 'in-file-later': later.getTime(), 'in-db-later': later.getTime() })
      })

      test('a record leaves the list only when it is 90 days old', async () => {
        const file = writeList([entry(DELIVERY, 'fresh', daysAgo(89)), entry(DELIVERY, 'too-old', daysAgo(91))])
        mockState.findErasedSince.mockResolvedValue([])

        await runScript('privacyErasedList', [file])

        expect(keys(listedNow())).toEqual(['DELIVERY fresh'])
      })

      test('each record in the file has its type, its id and its erase moment, and no other key', async () => {
        const file = writeList([])
        mockState.findErasedSince.mockResolvedValue([entry(DELIVERY, 'd-1', daysAgo(2))])

        await runScript('privacyErasedList', [file])

        const written = JSON.parse(readFileSync(file, 'utf8')) as { records: object[] }
        for (const record of written.records)
          expect(Object.keys(record).sort()).toEqual(['erasedAt', 'recordId', 'recordType'])
      })
    })

    describe('a file it cannot read is never written over (clause A)', () => {
      test.each([
        ['text that is not JSON', 'the earlier list, not JSON'],
        [
          'another format',
          JSON.stringify({ format: 'opencourier-erased-list/1', writtenAt: NOW.toISOString(), records: [] }),
        ],
        [
          'a record with a bad id',
          JSON.stringify({
            format: 'opencourier-erased-list/2',
            writtenAt: NOW.toISOString(),
            records: [{ recordType: 'DELIVERY', recordId: 'bad id', erasedAt: NOW.toISOString() }],
          }),
        ],
      ])('%s: exit 1, the same bytes, no partial file, the database not asked', async (_name, text) => {
        const file = join(dir, FILE)
        writeFileSync(file, text)
        mockState.findErasedSince.mockResolvedValue([entry(DELIVERY, 'd-1', daysAgo(2))])

        const outcome = await runScript('privacyErasedList', [file])

        expect(outcome.exit).toBe(1)
        expect(readFileSync(file, 'utf8')).toBe(text)
        expect(existsSync(`${file}.partial`)).toBe(false)
        expect(mockState.findErasedSince).not.toHaveBeenCalled()
      })

      test('--new with a list already there is refused: exit 1, the file unchanged, the database not asked', async () => {
        const file = writeList([entry(COURIER, 'rider-1', daysAgo(3))])
        const before = readFileSync(file, 'utf8')
        mockState.findErasedSince.mockResolvedValue([])

        const outcome = await runScript('privacyErasedList', [file, '--new'])

        expect(outcome.exit).toBe(1)
        expect(outcome.err).toContain('already')
        expect(readFileSync(file, 'utf8')).toBe(before)
        expect(existsSync(`${file}.partial`)).toBe(false)
        expect(mockState.findErasedSince).not.toHaveBeenCalled()
      })
    })

    test('a failed read leaves an earlier list as it was, writes nothing, exits 1, and disconnects', async () => {
      const file = writeList([entry(COURIER, 'rider-1', daysAgo(3))])
      const before = readFileSync(file, 'utf8')
      mockState.findErasedSince.mockRejectedValue(new Error('database went away'))

      const outcome = await runScript('privacyErasedList', [file])

      expect(readFileSync(file, 'utf8')).toBe(before)
      expect(existsSync(`${file}.partial`)).toBe(false)
      expect(outcome.exit).toBe(1)
      expect(mockState.disconnects).toBe(1)
    })

    test('a database error that repeats a customer is never printed, on stdout or stderr (clause H)', async () => {
      const file = writeList([])
      mockState.findErasedSince.mockRejectedValue(prismaErrorWithACustomer())

      const outcome = await runScript('privacyErasedList', [file])

      expect(outcome.exit).toBe(1)
      expect(outcome.err).toContain('P2002')
      expect(outcome.out + outcome.err).not.toMatch(THE_CUSTOMER)
    })

    test('calls refuseUnlessOnUtc before DataRequestRepository.findErasedSince reads anything (row 303)', async () => {
      const order: string[] = []
      const file = writeList([])
      mockState.refuseUnlessOnUtc.mockImplementation(async () => {
        order.push('refuseUnlessOnUtc')
      })
      mockState.findErasedSince.mockImplementation(async () => {
        order.push('findErasedSince')
        return []
      })

      const outcome = await runScript('privacyErasedList', [file])

      expect(outcome.exit).toBeNull()
      expect(order).toEqual(['refuseUnlessOnUtc', 'findErasedSince'])
    })

    test('when refuseUnlessOnUtc rejects with --new: reads nothing, writes no file, disconnects, and exits 1 (row 303)', async () => {
      const file = join(dir, FILE)
      mockState.refuseUnlessOnUtc.mockRejectedValue(new Error('The database connection is on Europe/Athens, not UTC'))
      mockState.findErasedSince.mockResolvedValue([entry(DELIVERY, 'd-1', daysAgo(2))])

      const outcome = await runScript('privacyErasedList', [file, '--new'])

      expect(mockState.findErasedSince).not.toHaveBeenCalled()
      expect(existsSync(file)).toBe(false)
      expect(existsSync(`${file}.partial`)).toBe(false)
      expect(outcome.err).toContain('The database connection is on Europe/Athens, not UTC')
      expect(outcome.exit).toBe(1)
      expect(mockState.disconnects).toBe(1)
    })

    test('when refuseUnlessOnUtc rejects with an existing file: leaves the file untouched, disconnects, and exits 1 (row 303)', async () => {
      const file = writeList([entry(COURIER, 'rider-1', daysAgo(3))])
      const before = readFileSync(file, 'utf8')
      mockState.refuseUnlessOnUtc.mockRejectedValue(new Error('The database connection is on Europe/Athens, not UTC'))
      mockState.findErasedSince.mockResolvedValue([entry(DELIVERY, 'd-1', daysAgo(2))])

      const outcome = await runScript('privacyErasedList', [file])

      expect(mockState.findErasedSince).not.toHaveBeenCalled()
      expect(readFileSync(file, 'utf8')).toBe(before)
      expect(existsSync(`${file}.partial`)).toBe(false)
      expect(outcome.exit).toBe(1)
      expect(mockState.disconnects).toBe(1)
    })
  })

  describe('privacyEraseAgain (AC-28)', () => {
    const WRITTEN = new Date('2026-12-10T08:30:00Z')
    const list = [entry(DELIVERY, 'd-1', daysAgo(5)), entry(QUOTE, 'q-1', daysAgo(5))]
    const listFile = (text: string = erasedListJson(list, WRITTEN)) => {
      const file = join(dir, 'erased-list.json')
      writeFileSync(file, text)
      return file
    }
    const result = (changes: Record<string, unknown> = {}) => ({
      erased: 0,
      alreadyErased: 0,
      gone: 0,
      left: [],
      failed: [],
      restaurantsToAskAgain: [],
      ...changes,
    })

    test('no file name: usage, exit 2, and nothing is erased', async () => {
      const outcome = await runScript('privacyEraseAgain', [])

      expect(outcome.exit).toBe(2)
      expect(outcome.err).toContain('Usage')
      expect(mockState.eraseAgain).not.toHaveBeenCalled()
    })

    test('everything went well: prints the counts, exits 0, and disconnects', async () => {
      mockState.eraseAgain.mockResolvedValue(result({ erased: 1, gone: 1 }))

      const outcome = await runScript('privacyEraseAgain', [listFile()])

      expect(mockState.eraseAgain).toHaveBeenCalledWith(list)
      expect(outcome.out).toContain(
        '2 records on the list: 1 erased again, 0 already erased in this backup, 1 not in this database'
      )
      expect(outcome.out).not.toContain('Restaurants erased again')
      expect(outcome.exit).toBeNull()
      expect(outcome.exitCode).toBeUndefined()
      expect(mockState.disconnects).toBe(1)
    })

    test('prints when the list was written (clause B)', async () => {
      mockState.eraseAgain.mockResolvedValue(result({ erased: 2 }))

      const outcome = await runScript('privacyEraseAgain', [listFile()])

      // Printed as UTC, and it says so.
      expect(outcome.out).toContain('2026-12-10 08:30 UTC')
      expect(outcome.out).not.toContain(WRITTEN.toISOString())
    })

    test('prints how many the backup already held, and exits 0 for them (clause B)', async () => {
      mockState.eraseAgain.mockResolvedValue(result({ erased: 1, alreadyErased: 1 }))

      const outcome = await runScript('privacyEraseAgain', [listFile()])

      expect(outcome.out).toContain('1 already erased in this backup')
      expect(outcome.exitCode).toBeUndefined()
    })

    describe('exit code 1 when the list names records and none is in the database (clause B)', () => {
      test('every record gone: exit 1, and it says to check the database', async () => {
        mockState.eraseAgain.mockResolvedValue(result({ gone: 2 }))

        const outcome = await runScript('privacyEraseAgain', [listFile()])

        expect(outcome.exitCode).toBe(1)
        expect(outcome.out).toContain('None of them is in this database')
        expect(mockState.disconnects).toBe(1)
      })

      test('some gone and some found: exit 0', async () => {
        mockState.eraseAgain.mockResolvedValue(result({ erased: 1, gone: 1 }))

        const outcome = await runScript('privacyEraseAgain', [listFile()])

        expect(outcome.exitCode).toBeUndefined()
        expect(outcome.out).not.toContain('None of them')
      })

      test('all already erased in the backup is not "none found": exit 0', async () => {
        mockState.eraseAgain.mockResolvedValue(result({ alreadyErased: 2 }))

        const outcome = await runScript('privacyEraseAgain', [listFile()])

        expect(outcome.exitCode).toBeUndefined()
      })

      test('an empty list exits 0', async () => {
        mockState.eraseAgain.mockResolvedValue(result())

        const outcome = await runScript('privacyEraseAgain', [listFile(erasedListJson([], WRITTEN))])

        expect(outcome.exitCode).toBeUndefined()
        expect(outcome.exit).toBeNull()
        expect(outcome.out).toContain('0 records on the list')
      })
    })

    test('a rider or restaurant left: names its type, id and erase day, and exits 1', async () => {
      const erasedAt = daysAgo(4)
      mockState.eraseAgain.mockResolvedValue(result({ erased: 1, left: [entry(COURIER, 'rider-9', erasedAt)] }))

      const outcome = await runScript('privacyEraseAgain', [listFile()])

      expect(outcome.out).toContain('COURIER rider-9')
      expect(outcome.out).toContain(`${erasedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`)
      expect(outcome.exitCode).toBe(1)
      expect(mockState.disconnects).toBe(1)
    })

    test('a record that failed: names its type and id, and exits 1', async () => {
      mockState.eraseAgain.mockResolvedValue(result({ erased: 1, failed: [entry(DELIVERY, 'd-7', daysAgo(1))] }))

      const outcome = await runScript('privacyEraseAgain', [listFile()])

      expect(outcome.out).toContain('DELIVERY d-7')
      expect(outcome.exitCode).toBe(1)
    })

    test('restaurants erased again: prints the sentence with type, id and date, and keeps exit code 0 (decision 46.77)', async () => {
      const erasedAt = daysAgo(4)
      mockState.eraseAgain.mockResolvedValue(
        result({ erased: 2, restaurantsToAskAgain: [entry(PARTNER, 'partner-9', erasedAt)] })
      )

      const outcome = await runScript('privacyEraseAgain', [listFile()])

      expect(outcome.out).toContain('Restaurants erased again')
      expect(outcome.out).toContain('Data requests')
      expect(outcome.out).toContain('PARTNER partner-9')
      expect(outcome.out).toContain(`${erasedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`)
      expect(outcome.exit).toBeNull()
      expect(outcome.exitCode).toBeUndefined()
      expect(mockState.disconnects).toBe(1)
    })

    test('restaurants erased again alongside a failure still prints the restaurant sentence and exits 1', async () => {
      const erasedAt = daysAgo(3)
      mockState.eraseAgain.mockResolvedValue(
        result({
          erased: 1,
          failed: [entry(DELIVERY, 'd-7', erasedAt)],
          restaurantsToAskAgain: [entry(PARTNER, 'partner-9', erasedAt)],
        })
      )

      const outcome = await runScript('privacyEraseAgain', [listFile()])

      expect(outcome.out).toContain('Restaurants erased again')
      expect(outcome.out).toContain('PARTNER partner-9')
      expect(outcome.out).toContain('DELIVERY d-7')
      expect(outcome.exitCode).toBe(1)
    })

    test('the file is read whole before anything is erased: one bad record erases nothing, exits 1', async () => {
      const bad = JSON.stringify({
        format: 'opencourier-erased-list/2',
        writtenAt: WRITTEN.toISOString(),
        records: [
          { recordType: 'DELIVERY', recordId: 'd-1', erasedAt: daysAgo(5).toISOString() },
          { recordType: 'DELIVERY', recordId: 'bad id with spaces', erasedAt: daysAgo(5).toISOString() },
        ],
      })

      const outcome = await runScript('privacyEraseAgain', [listFile(bad)])

      expect(mockState.eraseAgain).not.toHaveBeenCalled()
      expect(outcome.exit).toBe(1)
      expect(outcome.err).toContain('Record 2')
      expect(outcome.err).not.toContain('bad id with spaces')
    })

    test('a file that is not a list erases nothing and exits 1', async () => {
      const outcome = await runScript('privacyEraseAgain', [listFile('not json at all')])

      expect(mockState.eraseAgain).not.toHaveBeenCalled()
      expect(outcome.exit).toBe(1)
    })

    test('a file that does not exist erases nothing and exits 1', async () => {
      const outcome = await runScript('privacyEraseAgain', [join(dir, 'missing.json')])

      expect(mockState.eraseAgain).not.toHaveBeenCalled()
      expect(outcome.exit).toBe(1)
    })

    test('an error while erasing exits 1, and the database is disconnected anyway', async () => {
      mockState.eraseAgain.mockRejectedValue(new Error('boom'))

      const outcome = await runScript('privacyEraseAgain', [listFile()])

      expect(outcome.exit).toBe(1)
      expect(mockState.disconnects).toBe(1)
    })

    test('a database error that repeats a customer is never printed, on stdout or stderr (clause H)', async () => {
      mockState.eraseAgain.mockRejectedValue(prismaErrorWithACustomer())

      const outcome = await runScript('privacyEraseAgain', [listFile()])

      expect(outcome.exit).toBe(1)
      expect(outcome.err).toContain('P2002')
      expect(outcome.out + outcome.err).not.toMatch(THE_CUSTOMER)
      expect(mockState.disconnects).toBe(1)
    })

    test('calls refuseUnlessOnUtc before EraseAgainService.eraseAgain runs (row 303)', async () => {
      const order: string[] = []
      mockState.refuseUnlessOnUtc.mockImplementation(async () => {
        order.push('refuseUnlessOnUtc')
      })
      mockState.eraseAgain.mockImplementation(async () => {
        order.push('eraseAgain')
        return result({ erased: 2 })
      })

      const outcome = await runScript('privacyEraseAgain', [listFile()])

      expect(outcome.exit).toBeNull()
      expect(order).toEqual(['refuseUnlessOnUtc', 'eraseAgain'])
    })

    test('when refuseUnlessOnUtc rejects: erases nothing, still disconnects, and exits 1 (row 303)', async () => {
      mockState.refuseUnlessOnUtc.mockRejectedValue(new Error('The database connection is on Europe/Athens, not UTC'))
      mockState.eraseAgain.mockResolvedValue(result({ erased: 2 }))

      const outcome = await runScript('privacyEraseAgain', [listFile()])

      expect(mockState.eraseAgain).not.toHaveBeenCalled()
      expect(outcome.err).toContain('The database connection is on Europe/Athens, not UTC')
      expect(outcome.exit).toBe(1)
      expect(mockState.disconnects).toBe(1)
    })
  })
})
