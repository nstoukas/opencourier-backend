import { CourierRepository } from './courier.repository'

// Row 261. Which riders a key finds is tested on a real Postgres: courier.repository.db.spec.ts (row 351).
describe('CourierRepository.findIdsByCrossScriptKey (row 261)', () => {
  let queryRaw: jest.Mock
  let repo: CourierRepository

  beforeEach(() => {
    queryRaw = jest.fn().mockResolvedValue([])
    repo = new CourierRepository({ $queryRaw: queryRaw } as any)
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
