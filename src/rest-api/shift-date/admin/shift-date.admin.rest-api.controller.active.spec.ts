import { ExecutionContext } from '@nestjs/common'
import {
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  MODULE_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants'
import { RequestMethod } from '@nestjs/common/enums/request-method.enum'
import { Reflector } from '@nestjs/core'
import { EnumUserRole } from '@prisma/types'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { ROLES_KEY } from 'src/decorators/roles.decorator'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { RolesGuard } from 'src/guards/roles.guard'
import { ComingShifts, ShiftDateService, ShiftOnDate } from 'src/services/shift-date/shift-date.service'
import { AdminRestApiModule } from '../../admin.rest-api.module'
import { CourierRestApiModule } from '../../courier.rest-api.module'
import { PartnerRestApiModule } from '../../partner.rest-api.module'
import { ComingShiftsAdminDto, ShiftDateChangeAdminDto, ShiftOnDateAdminDto } from './dtos/shift-date.admin.dto'
import { ShiftDateAdminRestApiController } from './shift-date.admin.rest-api.controller'
import { ShiftDateAdminRestApiModule } from './shift-date.admin.rest-api.module'

// Spec 0111 (AC-1 to AC-3, AC-12): the admin routes for coming shifts and date changes, their exact DTO key sets
// (no phone, no booking time, no per-rider count), and role enforcement for admins vs dispatchers.
describe('ShiftDateAdminRestApiController (spec 0111)', () => {
  let controller: ShiftDateAdminRestApiController
  let service: jest.Mocked<Pick<ShiftDateService, 'coming' | 'onDate' | 'change' | 'undo'>>

  const admin = { id: 'admin-user-7' } as UserEntity
  const serverNow = new Date('2026-12-20T10:00:00.000Z')
  const updatedAt = new Date('2026-12-19T12:00:00.000Z')

  const storedChange = {
    id: 'change-1',
    shiftSlotId: 'slot-1',
    date: '2026-12-25',
    closed: true,
    riderCap: null,
    note: 'Christmas',
    changedByUserId: 'admin-user-7',
    createdAt: updatedAt,
    updatedAt,
  }

  const comingData: ComingShifts = {
    serverNow,
    shifts: [
      {
        shiftSlotId: 'slot-1',
        date: '2026-12-25',
        startsAt: new Date('2026-12-25T16:00:00.000Z'),
        endsAt: new Date('2026-12-25T21:00:00.000Z'),
        startTime: '18:00',
        endTime: '23:00',
        started: false,
        onSchedule: true,
        closed: false,
        note: null,
        riderCap: 6,
        usualRiderCap: 6,
        minRiders: 3,
        placesTaken: 1,
        placesFree: 5,
        cover: 'BELOW_MINIMUM',
        changeSeen: null,
        riders: [
          {
            courierId: 'rider-1',
            name: 'Nikos Papadopoulos',
            swapOffered: false,
            ownTimes: { startTime: '17:00', endTime: '21:00' },
          },
        ],
      },
    ],
    laterChanges: [
      {
        shiftSlotId: 'slot-1',
        date: '2027-01-08',
        startTime: '18:00',
        endTime: '23:00',
        closed: true,
        riderCap: 0,
        usualRiderCap: 6,
        note: 'Holiday',
        changeSeen: updatedAt,
      },
    ],
  }

  const onDateData: ShiftOnDate = {
    startsAt: new Date('2026-12-25T16:00:00.000Z'),
    endsAt: new Date('2026-12-25T21:00:00.000Z'),
    usualRiderCap: 6,
    minRiders: 3,
    started: false,
    reopenBlocked: false,
    riders: [{ courierId: 'rider-1', name: 'Nikos Papadopoulos' }],
    change: storedChange,
  }

  beforeEach(() => {
    service = {
      coming: jest.fn().mockResolvedValue(comingData),
      onDate: jest.fn().mockResolvedValue(onDateData),
      change: jest.fn().mockResolvedValue(storedChange),
      undo: jest.fn().mockResolvedValue(undefined),
    }
    controller = new ShiftDateAdminRestApiController(service as unknown as ShiftDateService)
  })

  describe('endpoints and @CurrentUser', () => {
    it('coming returns ComingShiftsAdminDto and takes no filter, search or sort argument (AC-3)', async () => {
      expect(controller.coming.length).toBe(0)
      const result = await controller.coming()
      expect(service.coming).toHaveBeenCalledWith(expect.any(Date))
      expect(result).toBeInstanceOf(ComingShiftsAdminDto)
      expect(result.serverNow).toBe(serverNow)
    })

    it('onDate passes id, date and current time, returning ShiftOnDateAdminDto', async () => {
      const result = await controller.onDate('slot-1', '2026-12-25')
      expect(service.onDate).toHaveBeenCalledWith('slot-1', '2026-12-25', expect.any(Date))
      expect(result).toBeInstanceOf(ShiftOnDateAdminDto)
      expect(result.change).toBeInstanceOf(ShiftDateChangeAdminDto)
    })

    it('change passes values, parsed seen (Date or null), admin.id and current time', async () => {
      const result = await controller.change(
        'slot-1',
        '2026-12-25',
        { closed: true, riderCap: null, note: 'Christmas', seen: null },
        admin
      )
      expect(service.change).toHaveBeenCalledWith(
        'slot-1',
        '2026-12-25',
        { closed: true, riderCap: null, note: 'Christmas' },
        null,
        'admin-user-7',
        expect.any(Date)
      )
      expect(result).toBeInstanceOf(ShiftDateChangeAdminDto)

      await controller.change(
        'slot-1',
        '2026-12-25',
        { closed: false, riderCap: 2, note: null, seen: updatedAt.toISOString() },
        admin
      )
      expect(service.change).toHaveBeenLastCalledWith(
        'slot-1',
        '2026-12-25',
        { closed: false, riderCap: 2, note: null },
        updatedAt,
        'admin-user-7',
        expect.any(Date)
      )
    })

    it('undo passes id, date, parsed seen, admin.id and current time', async () => {
      await controller.undo('slot-1', '2026-12-25', { seen: updatedAt.toISOString() }, admin)
      expect(service.undo).toHaveBeenCalledWith('slot-1', '2026-12-25', updatedAt, 'admin-user-7', expect.any(Date))
    })

    it.each([
      ['change', 3],
      ['undo', 3],
    ])('%s takes parameter %i from request.currentUser (@CurrentUser)', (method, index) => {
      const args = Reflect.getMetadata(ROUTE_ARGS_METADATA, ShiftDateAdminRestApiController, method) as Record<
        string,
        { index: number; factory?: (data: unknown, ctx: ExecutionContext) => unknown }
      >
      const custom = Object.entries(args).find(([key, arg]) => key.includes('__customRouteArgs__') && arg.index === index)
      expect(custom).toBeDefined()

      const currentUser = { id: 'admin-from-request' }
      const ctx = {
        getType: () => 'http',
        switchToHttp: () => ({ getRequest: () => ({ currentUser, body: { changedByUserId: 'forged' } }) }),
      } as unknown as ExecutionContext
      expect(custom![1].factory!(undefined, ctx)).toBe(currentUser)
    })
  })

  describe('AC-3: exact DTO keys (no phone, no booking time, no per-rider count)', () => {
    it('ComingShiftsAdminDto copies only the allowed keys and strips any extra rider data', () => {
      const leaky = {
        ...comingData,
        shifts: [
          {
            ...comingData.shifts[0]!,
            riders: [
              {
                ...comingData.shifts[0]!.riders[0]!,
                phoneNumber: '+306912345678',
                createdAt: new Date('2026-12-18T08:00:00.000Z'),
                bookedAt: new Date('2026-12-18T08:00:00.000Z'),
                shiftsCount: 5,
                totalBookings: 5,
              },
            ],
          },
        ],
      } as unknown as ComingShifts

      const dto = new ComingShiftsAdminDto(leaky)
      expect(Object.keys(dto).sort()).toEqual(['laterChanges', 'serverNow', 'shifts'])
      expect(Object.keys(dto.shifts[0]!).sort()).toEqual([
        'changeSeen',
        'closed',
        'cover',
        'date',
        'endTime',
        'endsAt',
        'minRiders',
        'note',
        'onSchedule',
        'placesFree',
        'placesTaken',
        'riderCap',
        'riders',
        'shiftSlotId',
        'startTime',
        'started',
        'startsAt',
        'usualRiderCap',
      ])
      expect(Object.keys(dto.shifts[0]!.riders[0]!).sort()).toEqual(['courierId', 'name', 'ownTimes', 'swapOffered'])
      expect(Object.keys(dto.shifts[0]!.riders[0]!.ownTimes!).sort()).toEqual(['endTime', 'startTime'])
      expect(Object.keys(dto.laterChanges[0]!).sort()).toEqual([
        'changeSeen',
        'closed',
        'date',
        'endTime',
        'note',
        'riderCap',
        'shiftSlotId',
        'startTime',
        'usualRiderCap',
      ])
      expect(JSON.stringify(dto)).not.toMatch(/6912345678|phoneNumber|bookedAt|createdAt|shiftsCount|totalBookings/)
    })

    it('ShiftOnDateAdminDto and ShiftDateChangeAdminDto copy only the allowed keys', () => {
      const leaky = {
        ...onDateData,
        riders: [
          {
            courierId: 'rider-1',
            name: 'Nikos Papadopoulos',
            phoneNumber: '+306912345678',
            createdAt: new Date('2026-12-18T08:00:00.000Z'),
          },
        ],
      } as unknown as ShiftOnDate

      const dto = new ShiftOnDateAdminDto(leaky)
      expect(Object.keys(dto).sort()).toEqual([
        'change',
        'endsAt',
        'minRiders',
        'reopenBlocked',
        'riders',
        'started',
        'startsAt',
        'usualRiderCap',
      ])
      expect(Object.keys(dto.riders[0]!).sort()).toEqual(['courierId', 'name'])
      expect(Object.keys(dto.change!).sort()).toEqual(['closed', 'date', 'note', 'riderCap', 'shiftSlotId', 'updatedAt'])
      expect(JSON.stringify(dto)).not.toMatch(/6912345678|phoneNumber|changedByUserId|createdAt/)
    })
  })

  describe('AC-12: roles and route metadata', () => {
    const proto = ShiftDateAdminRestApiController.prototype as any
    const guard = new RolesGuard(new Reflector())

    function canRoleAccess(role: EnumUserRole, method: 'coming' | 'onDate' | 'change' | 'undo'): boolean {
      // Object.create gives a real UserEntity instance (which RolesGuard checks) without 20 unrelated user columns.
      const user = Object.assign(Object.create(UserEntity.prototype), { id: 'u-1', role: [role] })
      const ctx = {
        getHandler: () => proto[method],
        getClass: () => ShiftDateAdminRestApiController,
        switchToHttp: () => ({ getRequest: () => ({ currentUser: user }) }),
      } as unknown as ExecutionContext
      return guard.canActivate(ctx)
    }

    it('is mounted under the admin namespace', () => {
      expect(Reflect.getMetadata(PATH_METADATA, ShiftDateAdminRestApiController)).toBe(ADMIN_API_V1_PREFIX)
    })

    it('maps each handler to the spec HTTP method, path and status code', () => {
      expect(Reflect.getMetadata(METHOD_METADATA, proto.coming)).toBe(RequestMethod.GET)
      expect(Reflect.getMetadata(PATH_METADATA, proto.coming)).toBe('shifts/coming')

      expect(Reflect.getMetadata(METHOD_METADATA, proto.onDate)).toBe(RequestMethod.GET)
      expect(Reflect.getMetadata(PATH_METADATA, proto.onDate)).toBe('shift-slots/:id/dates/:date')

      expect(Reflect.getMetadata(METHOD_METADATA, proto.change)).toBe(RequestMethod.PUT)
      expect(Reflect.getMetadata(PATH_METADATA, proto.change)).toBe('shift-slots/:id/dates/:date')

      expect(Reflect.getMetadata(METHOD_METADATA, proto.undo)).toBe(RequestMethod.DELETE)
      expect(Reflect.getMetadata(PATH_METADATA, proto.undo)).toBe('shift-slots/:id/dates/:date')
      expect(Reflect.getMetadata(HTTP_CODE_METADATA, proto.undo)).toBe(204)
    })

    it('lets a dispatcher read coming shifts, and refuses them on date read, change and undo (AC-12)', () => {
      expect(Reflect.getMetadata(ROLES_KEY, proto.coming)).toEqual([EnumUserRole.ADMIN, EnumUserRole.DISPATCHER])
      expect(Reflect.getMetadata(ROLES_KEY, proto.onDate)).toEqual([EnumUserRole.ADMIN])
      expect(Reflect.getMetadata(ROLES_KEY, proto.change)).toEqual([EnumUserRole.ADMIN])
      expect(Reflect.getMetadata(ROLES_KEY, proto.undo)).toEqual([EnumUserRole.ADMIN])

      expect(canRoleAccess(EnumUserRole.DISPATCHER, 'coming')).toBe(true)
      expect(canRoleAccess(EnumUserRole.DISPATCHER, 'onDate')).toBe(false)
      expect(canRoleAccess(EnumUserRole.DISPATCHER, 'change')).toBe(false)
      expect(canRoleAccess(EnumUserRole.DISPATCHER, 'undo')).toBe(false)

      expect(canRoleAccess(EnumUserRole.ADMIN, 'coming')).toBe(true)
      expect(canRoleAccess(EnumUserRole.ADMIN, 'onDate')).toBe(true)
      expect(canRoleAccess(EnumUserRole.ADMIN, 'change')).toBe(true)
      expect(canRoleAccess(EnumUserRole.ADMIN, 'undo')).toBe(true)

      for (const method of ['coming', 'onDate', 'change', 'undo'] as const) {
        expect(canRoleAccess(EnumUserRole.COURIER, method)).toBe(false)
        expect(canRoleAccess(EnumUserRole.PARTNER, method)).toBe(false)
      }
    })
  })

  describe('module wiring', () => {
    it('registers only ShiftDateAdminRestApiController and is imported only by AdminRestApiModule', () => {
      expect(Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, ShiftDateAdminRestApiModule)).toEqual([
        ShiftDateAdminRestApiController,
      ])
      expect(Reflect.getMetadata(MODULE_METADATA.IMPORTS, AdminRestApiModule)).toContain(ShiftDateAdminRestApiModule)
      expect(Reflect.getMetadata(MODULE_METADATA.IMPORTS, CourierRestApiModule) || []).not.toContain(
        ShiftDateAdminRestApiModule
      )
      expect(Reflect.getMetadata(MODULE_METADATA.IMPORTS, PartnerRestApiModule) || []).not.toContain(
        ShiftDateAdminRestApiModule
      )
    })
  })
})
