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
    closedAt: null,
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
    expect(answer[2]).toEqual({ id: '6', label: 'αννέτα', closedAt: null })
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { role: { hasSome: [EnumUserRole.ADMIN, EnumUserRole.DISPATCHER] } } }))
  })

  // Spec 0108 (AC-12): a closed login stays in the list, with the date it was closed.
  test('a closed login is listed and carries its closing date', async () => {
    const closedAt = new Date('2026-12-01T10:00:00Z')
    const findMany = jest.fn().mockResolvedValue([{ ...admin('7', 'Δήμητρα'), closedAt }])
    const repository = new UserRepository({ user: { findMany } } as unknown as PrismaService)

    const answer = await new UserAdminRestApiController(new UserDomainService(repository)).getAdmins()

    expect(answer).toEqual([{ id: '7', label: 'Δήμητρα (7)', closedAt }])
    // Nothing in the query leaves closed logins out.
    expect(findMany.mock.calls[0][0].where).not.toHaveProperty('closedAt')
    expect(findMany.mock.calls[0][0].select).toMatchObject({ closedAt: true })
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
