import { Prisma } from '@prisma/types'
import { CROSS_SCRIPT_STEPS, crossScriptKeySql } from 'src/rest-api/common/cross-script'
import { CourierRepository } from './courier.repository'

// Row 261: CourierRepository.findIdsByCrossScriptKey finds riders whose folded column matches a
// cross-script key via LIKE, with every step parameterised and LIKE wildcards escaped.
describe('CourierRepository.findIdsByCrossScriptKey (row 261)', () => {
  let queryRaw: jest.Mock
  let repo: CourierRepository

  beforeEach(() => {
    queryRaw = jest.fn().mockResolvedValue([])
    repo = new CourierRepository({ $queryRaw: queryRaw } as any)
  })

  test('queries Courier ids using crossScriptKeySql("searchFold") LIKE %key% and returns the id list', async () => {
    queryRaw.mockResolvedValueOnce([{ id: 'courier-1' }, { id: 'courier-2' }])

    const ids = await repo.findIdsByCrossScriptKey('sovia')

    expect(ids).toEqual(['courier-1', 'courier-2'])
    expect(queryRaw).toHaveBeenCalledTimes(1)

    const query: Prisma.Sql = queryRaw.mock.calls[0][0]
    expect(query.sql).toContain('SELECT "id" FROM "Courier"')
    expect(query.sql).toContain(crossScriptKeySql(Prisma.sql`"searchFold"`).sql)
    expect(query.sql).toMatch(/LIKE \?/)

    // Values are the cross-script SQL parameters followed by the wrapped LIKE pattern.
    expect(query.values).toHaveLength(CROSS_SCRIPT_STEPS.length * 2 + 2)
    expect(query.values[query.values.length - 1]).toBe('%sovia%')
  })

  test('escapes % and _ (and backslash) in the key passed to LIKE so wildcards stay literal', async () => {
    await repo.findIdsByCrossScriptKey('a%b_c\\d')

    const query: Prisma.Sql = queryRaw.mock.calls[0][0]
    expect(query.values[query.values.length - 1]).toBe('%a\\%b\\_c\\\\d%')
  })

  test('returns an empty array when no riders match', async () => {
    queryRaw.mockResolvedValueOnce([])

    await expect(repo.findIdsByCrossScriptKey('sovia')).resolves.toEqual([])
  })

  test('propagates database errors from $queryRaw', async () => {
    queryRaw.mockRejectedValueOnce(new Error('connection lost'))

    await expect(repo.findIdsByCrossScriptKey('sovia')).rejects.toThrow('connection lost')
  })
})
