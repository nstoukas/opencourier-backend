import { EnumUserRole } from '@prisma/types'
import { ROLES_KEY } from 'src/decorators/roles.decorator'
import { UserRepository } from 'src/persistence/repositories/user.repository'
import { DeliveryEventAdminRestApiController } from 'src/rest-api/delivery-event/admin/delivery-event.admin.rest-api.controller'
import { UserAdminRestApiController } from 'src/rest-api/user/admin/user.admin.rest-api.controller'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { UserDomainService } from './user.domain.service'

// Spec 0107 (AC-10, AC-12): the History page's admin picker.
describe('Every admin with their label (Spec 0107)', () => {
  const admin = (id: string, displayName: string | null, username: string | null = null) => ({
    id,
    email: null,
    username,
    displayName,
  })

  test('are sorted by the label people read, Greek rules, capitals and accents or not', async () => {
    const findMany = jest
      .fn()
      .mockResolvedValue([
        admin('1', 'ωμέγα'),
        admin('2', 'Άννα'),
        admin('3', 'βασίλης'),
        admin('4', 'ΑΛΕΞΗΣ'),
        admin('5', 'Γιώργος'),
        admin('6', null, 'αννέτα'),
      ])
    const repository = new UserRepository({ user: { findMany } } as unknown as PrismaService)
    const service = new UserDomainService(repository)

    const answer = await new UserAdminRestApiController(service).getAdmins()

    expect(answer.map(({ id }) => id)).toEqual(['4', '2', '6', '3', '5', '1'])
    expect(answer[2]).toEqual({ id: '6', label: 'αννέτα' })
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { role: { has: EnumUserRole.ADMIN } } }))
  })

  test('the picker and the History route are for the ADMIN role only', () => {
    for (const route of [
      UserAdminRestApiController.prototype.getAdmins,
      DeliveryEventAdminRestApiController.prototype.adminHistory,
    ]) {
      expect(Reflect.getMetadata(ROLES_KEY, route)).toEqual([EnumUserRole.ADMIN])
    }
  })
})
