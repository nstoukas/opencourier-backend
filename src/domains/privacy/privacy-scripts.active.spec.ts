import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import fs from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { EnumErasedRecordType } from '@prisma/types'
import { erasedListJson } from './erased-list'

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
  databaseRecords: [] as { recordType: string; recordId: string }[],
  findErasedSince: jest.fn(),
  eraseAgain: jest.fn(),
  make: jest.fn(),
  // The refusal class the script loaded: each script run has its own copy of the modules, so the test asks it here.
  Refused: Error as new (message: string) => Error,
}

jest.mock('src/services/prisma/prisma.service', () => ({
  PrismaService: function () {
    return { $disconnect: async () => void mockState.disconnects++ }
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
  // A script that exits for a missing argument must stop there, as it would for real; any later exit only records.
  jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exits.push(code ?? 0)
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

const { DELIVERY, QUOTE } = EnumErasedRecordType
const NOW = new Date('2026-12-18T10:00:00Z')

describe('The privacy scripts (spec 0078, AC-27, AC-28)', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'privacy-scripts-'))
    mockState.disconnects = 0
    mockState.findErasedSince.mockReset()
    mockState.eraseAgain.mockReset()
    mockState.make.mockReset()
  })

  afterEach(() => {
    jest.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  })

  describe('privacyCleanedCopy (AC-27)', () => {
    test('a clean copy: prints each step and the all clear, exits 0, and disconnects', async () => {
      mockState.make.mockResolvedValue({ changed: [{ step: 'Delivery cleared', rows: 4 }], left: [] })

      const outcome = await runScript('privacyCleanedCopy', [])

      expect(outcome.out).toContain('Delivery cleared: 4')
      expect(outcome.out).toContain('nothing personal is left')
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
      expect(outcome.err).toContain('Delivery.orderReference: an email address: 2 rows')
      expect(outcome.out).not.toContain('can be kept')
      expect(outcome.exitCode).toBe(1)
      expect(mockState.disconnects).toBe(1)
    })

    test('a refusal prints its sentence only, exits 1, and still disconnects', async () => {
      mockState.make.mockImplementation(async () => {
        throw new mockState.Refused('Refused: the database is called live, not *_cleancopy')
      })

      const outcome = await runScript('privacyCleanedCopy', [])

      expect(outcome.err).toBe('Refused: the database is called live, not *_cleancopy')
      expect(outcome.exit).toBe(1)
      expect(mockState.disconnects).toBe(1)
    })

    test('any other fault exits 1 too, and still disconnects', async () => {
      mockState.make.mockRejectedValue(new Error('connection lost'))

      const outcome = await runScript('privacyCleanedCopy', [])

      expect(outcome.exit).toBe(1)
      expect(outcome.err).toContain('connection lost')
      expect(mockState.disconnects).toBe(1)
    })
  })

  describe('privacyErasedList (AC-28)', () => {
    test('no file name: usage, exit 2, and the database is never touched', async () => {
      const outcome = await runScript('privacyErasedList', [])

      expect(outcome.exit).toBe(2)
      expect(outcome.err).toContain('Usage')
      expect(mockState.findErasedSince).not.toHaveBeenCalled()
    })

    test('writes the list whole to <file>.partial and renames it, so nobody reads half a list', async () => {
      const file = join(dir, 'erased-list.json')
      const records = [
        { recordType: DELIVERY, recordId: 'd-1' },
        { recordType: QUOTE, recordId: 'q-1' },
      ]
      mockState.findErasedSince.mockResolvedValue(records)
      // At the moment of the rename, the partial file must hold the whole list and the real one must not exist yet.
      const atRename: { partialText: string; finalExists: boolean }[] = []
      // Taken before the spy, or the spy would call itself.
      const realRename = fs.renameSync
      jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        atRename.push({ partialText: readFileSync(String(from), 'utf8'), finalExists: existsSync(String(to)) })
        realRename(from, to)
      })

      const outcome = await runScript('privacyErasedList', [file])

      expect(atRename).toHaveLength(1)
      expect(atRename[0]?.finalExists).toBe(false)
      expect(JSON.parse(atRename[0]?.partialText ?? '{}').records).toEqual(records)
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ format: 'opencourier-erased-list/1', records })
      expect(existsSync(`${file}.partial`)).toBe(false)
      expect(outcome.out).toContain('Wrote 2 erased records')
      expect(outcome.exit).toBeNull()
      expect(mockState.disconnects).toBe(1)
    })

    test('asks for the last 90 days only', async () => {
      mockState.findErasedSince.mockResolvedValue([])
      const before = Date.now()

      await runScript('privacyErasedList', [join(dir, 'list.json')])

      const since = mockState.findErasedSince.mock.calls[0]?.[0] as Date
      const ninetyDays = 90 * 24 * 60 * 60 * 1000
      expect(Math.abs(before - since.getTime() - ninetyDays)).toBeLessThan(60_000)
    })

    test('a failed read leaves an earlier list as it was, writes nothing, exits 1, and disconnects', async () => {
      const file = join(dir, 'erased-list.json')
      writeFileSync(file, 'the earlier list')
      mockState.findErasedSince.mockRejectedValue(new Error('database went away'))

      const outcome = await runScript('privacyErasedList', [file])

      expect(readFileSync(file, 'utf8')).toBe('the earlier list')
      expect(existsSync(`${file}.partial`)).toBe(false)
      expect(outcome.exit).toBe(1)
      expect(mockState.disconnects).toBe(1)
    })
  })

  describe('privacyEraseAgain (AC-28)', () => {
    const list = [
      { recordType: DELIVERY, recordId: 'd-1' },
      { recordType: QUOTE, recordId: 'q-1' },
    ]
    const listFile = (text: string = erasedListJson(list, NOW)) => {
      const file = join(dir, 'erased-list.json')
      writeFileSync(file, text)
      return file
    }

    test('no file name: usage, exit 2, and nothing is erased', async () => {
      const outcome = await runScript('privacyEraseAgain', [])

      expect(outcome.exit).toBe(2)
      expect(outcome.err).toContain('Usage')
      expect(mockState.eraseAgain).not.toHaveBeenCalled()
    })

    test('everything went well: prints the counts, exits 0, and disconnects', async () => {
      mockState.eraseAgain.mockResolvedValue({ erased: 1, gone: 1, left: [], failed: [] })

      const outcome = await runScript('privacyEraseAgain', [listFile()])

      expect(mockState.eraseAgain).toHaveBeenCalledWith(list)
      expect(outcome.out).toContain('2 records on the list: 1 erased again, 1 not in this database')
      expect(outcome.exit).toBeNull()
      expect(outcome.exitCode).toBeUndefined()
      expect(mockState.disconnects).toBe(1)
    })

    test('a rider or restaurant left: names its type and id, and exits 1', async () => {
      mockState.eraseAgain.mockResolvedValue({
        erased: 1,
        gone: 0,
        left: [{ recordType: 'COURIER', recordId: 'rider-9' }],
        failed: [],
      })

      const outcome = await runScript('privacyEraseAgain', [listFile()])

      expect(outcome.out).toContain('COURIER rider-9')
      expect(outcome.exitCode).toBe(1)
      expect(mockState.disconnects).toBe(1)
    })

    test('a record that failed: names its type and id, and exits 1', async () => {
      mockState.eraseAgain.mockResolvedValue({
        erased: 1,
        gone: 0,
        left: [],
        failed: [{ recordType: 'DELIVERY', recordId: 'd-7' }],
      })

      const outcome = await runScript('privacyEraseAgain', [listFile()])

      expect(outcome.out).toContain('DELIVERY d-7')
      expect(outcome.exitCode).toBe(1)
    })

    test('the file is read whole before anything is erased: one bad record erases nothing, exits 1', async () => {
      const bad = JSON.stringify({
        format: 'opencourier-erased-list/1',
        records: [list[0], { recordType: 'DELIVERY', recordId: 'bad id with spaces' }],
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
  })
})
