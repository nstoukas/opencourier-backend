import { RequestMethod } from '@nestjs/common'
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants'
import { EnumUserRole } from '@prisma/types'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { ROLES_KEY } from 'src/decorators/roles.decorator'
import { UserDomainService } from 'src/domains/user/user.domain.service'
import { UserAdminRestApiController } from './user.admin.rest-api.controller'
import { AdminLabelDto } from './dtos/admin-label.dto'

// Row 255: `GET admin/v1/users/admin-labels?ids=` names the admins behind ids a record keeps
// (dispatch stops, shift slot changes, hand offers), so the dashboard shows a person, not a short id.
describe('UserAdminRestApiController admin-labels (row 255)', () => {
  let controller: UserAdminRestApiController
  let mockUserDomainService: { adminLabels: jest.Mock; countAll: jest.Mock }

  beforeEach(() => {
    mockUserDomainService = {
      adminLabels: jest.fn().mockResolvedValue([]),
      countAll: jest.fn(),
    }
    controller = new UserAdminRestApiController(mockUserDomainService as unknown as UserDomainService)
  })

  describe('route metadata', () => {
    const proto = UserAdminRestApiController.prototype

    test('sits in the admin namespace at users/admin-labels, as a GET', () => {
      expect(Reflect.getMetadata(PATH_METADATA, UserAdminRestApiController)).toBe(`${ADMIN_API_V1_PREFIX}/users`)
      expect(Reflect.getMetadata(PATH_METADATA, proto.getAdminLabels)).toBe('admin-labels')
      expect(Reflect.getMetadata(METHOD_METADATA, proto.getAdminLabels)).toBe(RequestMethod.GET)
    })

    test('is for admins and dispatchers (spec 0108, AC-1)', () => {
      expect(Reflect.getMetadata(ROLES_KEY, proto.getAdminLabels)).toEqual([EnumUserRole.ADMIN, EnumUserRole.DISPATCHER])
    })
  })

  describe('reading the ids', () => {
    test('trims each id, drops blanks and asks for each id once', async () => {
      await controller.getAdminLabels('a, ,b,a')

      expect(mockUserDomainService.adminLabels).toHaveBeenCalledTimes(1)
      expect(mockUserDomainService.adminLabels).toHaveBeenCalledWith(['a', 'b'])
    })

    test('asks for at most 100 ids when 150 are sent', async () => {
      const ids = Array.from({ length: 150 }, (_, i) => `admin-${i}`)

      await controller.getAdminLabels(ids.join(','))

      const asked: string[] = mockUserDomainService.adminLabels.mock.calls[0][0]
      expect(asked).toHaveLength(100)
      expect(asked).toEqual(ids.slice(0, 100))
    })

    test('with no ids answers [] and asks for no ids (never a 500)', async () => {
      const result = await controller.getAdminLabels(undefined)

      expect(result).toEqual([])
      expect(mockUserDomainService.adminLabels).toHaveBeenCalledWith([])
    })

    test('ids sent twice (?ids=a&ids=b,c) arrive as an array and are read like one comma list, not a 500', async () => {
      // Review ruling: a repeated `ids` reaches the method as an array; `.split` on it used to throw.
      await expect(controller.getAdminLabels(['a', 'b,c', 'a'])).resolves.toEqual([])

      expect(mockUserDomainService.adminLabels).toHaveBeenCalledWith(['a', 'b', 'c'])
    })
  })

  describe('the answer', () => {
    test('answers each admin the service names as an AdminLabelDto with id and label only', async () => {
      mockUserDomainService.adminLabels.mockResolvedValue([
        { id: 'admin-1', label: 'maria@coop.gr' },
        { id: 'admin-2', label: 'nikos' },
      ])

      const result = await controller.getAdminLabels('admin-1,admin-2,rider-1')

      expect(result).toHaveLength(2)
      expect(result[0]).toBeInstanceOf(AdminLabelDto)
      expect(result.map((r) => ({ ...r }))).toEqual([
        { id: 'admin-1', label: 'maria@coop.gr' },
        { id: 'admin-2', label: 'nikos' },
      ])
    })
  })
})
