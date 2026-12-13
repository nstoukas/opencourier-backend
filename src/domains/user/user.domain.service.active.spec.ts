import { UserDomainService } from './user.domain.service'
import { UserRepository } from 'src/persistence/repositories/user.repository'

describe('UserDomainService (Row 153)', () => {
  let service: UserDomainService
  let mockUserRepository: {
    setPasswordAndRemoveApiKey: jest.Mock
  }

  beforeEach(() => {
    mockUserRepository = {
      setPasswordAndRemoveApiKey: jest.fn(),
    }
    service = new UserDomainService(mockUserRepository as unknown as UserRepository)
  })

  describe('setPasswordAndRemoveApiKey', () => {
    test('delegates to userRepository.setPasswordAndRemoveApiKey and returns result', async () => {
      const changedAt = new Date('2026-11-24T12:00:00Z')
      mockUserRepository.setPasswordAndRemoveApiKey.mockResolvedValue({ apiKeyRemoved: true })

      const result = await service.setPasswordAndRemoveApiKey('user-1', 'hashed-pw', changedAt)

      expect(mockUserRepository.setPasswordAndRemoveApiKey).toHaveBeenCalledWith('user-1', 'hashed-pw', changedAt)
      expect(result).toEqual({ apiKeyRemoved: true })
    })
  })
})

// Row 255: who an admin user id is, by the spec 0036 rule every admin record uses: email, else username, else id.
describe('UserDomainService.adminLabels (row 255)', () => {
  let service: UserDomainService
  let mockUserRepository: { findAdminLogins: jest.Mock }

  beforeEach(() => {
    mockUserRepository = { findAdminLogins: jest.fn() }
    service = new UserDomainService(mockUserRepository as unknown as UserRepository)
  })

  test('asks the repository for the admins among the ids', async () => {
    mockUserRepository.findAdminLogins.mockResolvedValue([])

    await service.adminLabels(['admin-1', 'rider-1'])

    expect(mockUserRepository.findAdminLogins).toHaveBeenCalledWith(['admin-1', 'rider-1'])
  })

  test('labels an admin by email first, even when a username is set', async () => {
    mockUserRepository.findAdminLogins.mockResolvedValue([{ id: 'admin-1', email: 'maria@coop.gr', username: 'maria' }])

    expect(await service.adminLabels(['admin-1'])).toEqual([{ id: 'admin-1', label: 'maria@coop.gr' }])
  })

  test('labels an admin with no email by username', async () => {
    mockUserRepository.findAdminLogins.mockResolvedValue([{ id: 'admin-2', email: null, username: 'nikos' }])

    expect(await service.adminLabels(['admin-2'])).toEqual([{ id: 'admin-2', label: 'nikos' }])
  })

  test('labels an admin with neither email nor username by the id', async () => {
    mockUserRepository.findAdminLogins.mockResolvedValue([{ id: 'admin-3', email: null, username: null }])

    expect(await service.adminLabels(['admin-3'])).toEqual([{ id: 'admin-3', label: 'admin-3' }])
  })

  test('answers only the admins the repository found (an id that is not an admin is left out)', async () => {
    mockUserRepository.findAdminLogins.mockResolvedValue([{ id: 'admin-1', email: 'maria@coop.gr', username: null }])

    const labels = await service.adminLabels(['admin-1', 'rider-1', 'partner-1'])

    expect(labels.map((l) => l.id)).toEqual(['admin-1'])
  })
})
