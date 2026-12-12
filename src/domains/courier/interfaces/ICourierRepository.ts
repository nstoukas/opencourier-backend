import { PaginatedResult } from 'src/core/models/Pagination'
import { ICourierCreate } from 'src/domains/courier/interfaces/ICourierCreate'
import { Exact } from 'src/types'
import { CourierEntity } from '../entities/courier.entity'
import { ICourierUpdate } from './ICourierUpdate'
import { EnumCourierDeliverySetting, EnumCourierStatus, EnumCourierStatusChangeCause, Prisma } from '@prisma/types'
import { ICourierStatusChangeResult } from './ICourierStatusChangeResult'
import { ICourierUpdateLocation } from './ICourierUpdateLocation'
import { ICourierFindNearestArgs } from './ICourierFindNearestArgs'
import { ICourierFindBySeniorityArgs } from './ICourierFindBySeniorityArgs'
import { CourierSettingEntity } from 'src/domains/courier-setting/entities/courier-setting.entity'
import { ICourierFindBySeniorityResult } from './ICourierFindBySeniorityResult'
import { ICourierFindNearestResult } from './ICourierFindNearestResult'
import { ICourierCreateWithLogin } from './ICourierCreateWithLogin'

export interface ICourierRepository {
  create(data: Exact<ICourierCreate>): Promise<CourierEntity>
  createWithLogin(data: ICourierCreateWithLogin): Promise<CourierEntity>
  findByPhoneNumber(phoneNumber: string): Promise<CourierEntity | null>
  updateById(courierId: string, data: ICourierUpdate): Promise<CourierEntity>
  changeStatus(
    courierId: string,
    toStatus: EnumCourierStatus,
    cause: EnumCourierStatusChangeCause,
    adminUserId?: string | null
  ): Promise<ICourierStatusChangeResult>
  updateDeliverySetting(courierId: string, deliverySetting: EnumCourierDeliverySetting): Promise<void>
  updateCurrentLocationById(courierId: string, data: ICourierUpdateLocation): Promise<boolean>
  clearLocationIfOfflineAndFree(courierId?: string): Promise<void>
  findById(courierId: string): Promise<CourierEntity | null>
  findByIdOrThrow(courierId: string): Promise<CourierEntity>
  findManyPaginated(where: Prisma.CourierWhereInput, page?: number, perPage?: number): Promise<PaginatedResult<CourierEntity>>
  findIdsByCrossScriptKey(key: string): Promise<string[]>
  findNearestAvailableCourier(args: ICourierFindNearestArgs): Promise<ICourierFindNearestResult | null>
  findMostSeniorAvailableCourier(args: ICourierFindBySeniorityArgs): Promise<ICourierFindBySeniorityResult | null>
  findByIdWithSettings(courierId: string): Promise<{
    courier: CourierEntity
    courierSettings: CourierSettingEntity | null
  }>
}
