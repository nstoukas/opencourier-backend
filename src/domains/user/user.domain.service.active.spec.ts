import { UserDomainService } from './user.domain.service'
import { UserRepository } from 'src/persistence/repositories/user.repository'
import { BadRequestException } from '@nestjs/common'
import { ADMIN_DISPLAY_NAME_LENGTH_MESSAGE } from './admin-label'

describe('UserDomainService (Row 153)', () => {
  let service: UserDomainService
  let mockUserRepository: {
    setPasswordAndRemoveApiKey: jest.Mock
    setDisplayName: jest.Mock
    findAdminLogins: jest.Mock
  }

  beforeEach(() => {
    mockUserRepository = {
      setPasswordAndRemoveApiKey: jest.fn(),
      setDisplayName: jest.fn().mockResolvedValue(undefined),
      findAdminLogins: jest.fn(),
    }
    service = new UserDomainService(mockUserRepository as unknown as UserRepository)
  })

  describe('setPasswordAndRemoveApiKey', () => {
    test('delegates to userRepository.setPasswordAndRemoveApiKey and returns result', async () => {
      const changedAt = new Date('2026-11-24T12:00:00Z')
      const login = { partnerId: 'partner-1', userId: 'user-1' }
      mockUserRepository.setPasswordAndRemoveApiKey.mockResolvedValue({ apiKeyRemoved: true })

      const result = await service.setPasswordAndRemoveApiKey(login, 'hashed-pw', changedAt)

      expect(mockUserRepository.setPasswordAndRemoveApiKey).toHaveBeenCalledWith(login, 'hashed-pw', changedAt)
      expect(result).toEqual({ apiKeyRemoved: true })
    })

    test('returns null when userRepository.setPasswordAndRemoveApiKey answers null (row 323)', async () => {
      const changedAt = new Date('2026-11-24T12:00:00Z')
      const login = { partnerId: 'partner-1', userId: 'user-1' }
      mockUserRepository.setPasswordAndRemoveApiKey.mockResolvedValue(null)

      const result = await service.setPasswordAndRemoveApiKey(login, 'hashed-pw', changedAt)

      expect(mockUserRepository.setPasswordAndRemoveApiKey).toHaveBeenCalledWith(login, 'hashed-pw', changedAt)
      expect(result).toBeNull()
    })
  })

  // Row 268: an admin's display name, and the labels row 255's admin-labels route answers.
  describe('setDisplayName (row 268)', () => {
    test('stores the name folded and trimmed, and answers what was stored', async () => {
      const stored = await service.setDisplayName('admin-1', '  Maria \n Papa  ')

      expect(stored).toBe('Maria Papa')
      expect(mockUserRepository.setDisplayName).toHaveBeenCalledWith('admin-1', 'Maria Papa')
    })

    test('an empty name clears it (null stored)', async () => {
      expect(await service.setDisplayName('admin-1', '')).toBeNull()
      expect(mockUserRepository.setDisplayName).toHaveBeenCalledWith('admin-1', null)
    })

    test('a name over 60 characters is refused before anything is written', async () => {
      await expect(service.setDisplayName('admin-1', 'x'.repeat(61))).rejects.toThrow(BadRequestException)
      await expect(service.setDisplayName('admin-1', 'x'.repeat(61))).rejects.toThrow(
        ADMIN_DISPLAY_NAME_LENGTH_MESSAGE
      )
      expect(mockUserRepository.setDisplayName).not.toHaveBeenCalled()
    })
  })

  describe('adminLabels (row 255, row 268)', () => {
    test('labels an admin with a name "Name (login)", and one without by the login alone', async () => {
      mockUserRepository.findAdminLogins.mockResolvedValue([
        { id: 'admin-1', email: 'maria@coop.gr', username: 'maria', displayName: 'Maria' },
        { id: 'admin-2', email: 'babis@coop.gr', username: 'babis', displayName: null },
        { id: 'admin-3', email: null, username: 'eleni', displayName: 'Eleni' },
      ])

      const labels = await service.adminLabels(['admin-1', 'admin-2', 'admin-3'])

      expect(mockUserRepository.findAdminLogins).toHaveBeenCalledWith(['admin-1', 'admin-2', 'admin-3'])
      expect(labels).toEqual([
        { id: 'admin-1', label: 'Maria (maria@coop.gr)' },
        { id: 'admin-2', label: 'babis@coop.gr' },
        { id: 'admin-3', label: 'Eleni (eleni)' },
      ])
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
