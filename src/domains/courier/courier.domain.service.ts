import { ConflictException, Injectable, Logger } from '@nestjs/common'
import { ICourierCreate } from './interfaces/ICourierCreate'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { ICourierUpdate } from './interfaces/ICourierUpdate'
import { ICourierUpdateLocation } from './interfaces/ICourierUpdateLocation'
import { ICourierFindNearestArgs } from './interfaces/ICourierFindNearestArgs'
import { ICourierFindBySeniorityArgs } from './interfaces/ICourierFindBySeniorityArgs'
import { EnumCourierDeliverySetting, EnumCourierStatus, EnumCourierStatusChangeCause, Prisma } from '@prisma/types'
import { ICourierStatusChangeResult } from './interfaces/ICourierStatusChangeResult'
import { crossScriptQueryKeys } from 'src/rest-api/common/cross-script'

// The 409 a phone gets for a position sent while Offline with no job (spec 0038, AC-14).
export const OFFLINE_POSITION_REFUSED_MESSAGE = 'You are Offline, so no position is stored'

@Injectable()
export class CourierDomainService {
  private readonly logger = new Logger(CourierDomainService.name)
  constructor(private courierRepository: CourierRepository) {}

  async create(input: ICourierCreate) {
    const { userId, firstName, lastName } = input

    const courier = await this.courierRepository.create({
      userId,
      firstName,
      lastName,
    })

    return courier
  }

  // Every field but the status, which only changeStatus writes (spec 0040, AC-1).
  async update(id: string, input: ICourierUpdate) {
    return this.courierRepository.updateById(id, input)
  }

  // Spec 0040 (AC-1): the one way to change a rider's status, with why it changed and, on an admin's
  // edit or a password change an admin made, which admin. Offline also erases the stored position when
  // the rider holds no job (spec 0038, AC-15).
  async changeStatus(
    id: string,
    status: EnumCourierStatus,
    cause: EnumCourierStatusChangeCause,
    adminUserId?: string | null
  ): Promise<ICourierStatusChangeResult> {
    return this.courierRepository.changeStatus(id, status, cause, adminUserId)
  }

  async getNearestAvailableCourier(args: ICourierFindNearestArgs) {
    const courier = await this.courierRepository.findNearestAvailableCourier(args)

    return courier
  }

  async getNearestAvailableCandidates(args: ICourierFindNearestArgs, limit: number) {
    return this.courierRepository.findNearestAvailableCandidates(args, limit)
  }

  async getMostSeniorAvailableCourier(args: ICourierFindBySeniorityArgs) {
    const courier = await this.courierRepository.findMostSeniorAvailableCourier(args)

    return courier
  }

  async getManyCouriers(where: Prisma.CourierWhereInput, page?: number, perPage?: number) {
    const couriers = await this.courierRepository.findManyPaginated(where, page, perPage)

    return couriers
  }

  // Row 261: for each typed search word, the riders whose name matches it in the other script
  // ("sofia" and "Σοφία"). A word with no letters (a phone number) is left out: its digits already
  // match, and the key of a number is the number. Words are looked up one by one, since each must match.
  // A word cut inside a letter pair ("konstan") has two keys (`crossScriptQueryKeys`); a rider found by
  // either counts, each rider once.
  async crossScriptMatches(words: string[]): Promise<Map<string, string[]>> {
    const matches = new Map<string, string[]>()
    for (const word of words) {
      if (matches.has(word)) continue
      const keys = crossScriptQueryKeys(word).filter((key) => /[a-z]/.test(key))
      if (keys.length === 0) continue
      const ids = new Set<string>()
      for (const key of keys) {
        for (const id of await this.courierRepository.findIdsByCrossScriptKey(key)) ids.add(id)
      }
      matches.set(word, [...ids])
    }
    return matches
  }

  // Spec 0069 (AC-5): the rider's open offers (oldest first) and whether they hold a job, for their admin page.
  async openOffersFor(id: string) {
    return this.courierRepository.findOpenOffersFor(id)
  }

  async hasJob(id: string) {
    return this.courierRepository.riderHasJob(id)
  }

  async getByIdOrThrow(id: string) {
    const courier = await this.courierRepository.findByIdOrThrow(id)

    return courier
  }

  async getByIdWithSettings(id: string) {
    const courierWithSettings = await this.courierRepository.findByIdWithSettings(id)

    return courierWithSettings
  }

  // Spec 0051 (AC-2): the auth doors ask this before letting a rider in.
  async isUserDeactivated(userId: string): Promise<boolean> {
    return this.courierRepository.isUserDeactivated(userId)
  }

  async getByUserId(id: string) {
    const courier = await this.courierRepository.findByUserId(id)

    return courier
  }

  // Spec 0038 (AC-14): a position from a rider who is Offline and holds no job is refused, and nothing
  // is stored. The app stops sending positions when it goes Offline (row 67); this is the server's own
  // guarantee.
  async updateCurrentLocation(id: string, input: ICourierUpdateLocation): Promise<void> {
    const stored = await this.courierRepository.updateCurrentLocationById(id, input)
    if (!stored) throw new ConflictException(OFFLINE_POSITION_REFUSED_MESSAGE)
  }

  async getCurrentLocation(id: string) {
    const courier = await this.courierRepository.getCurrentLocation(id)

    return courier
  }

  async updateDeliverySetting(id: string, deliverySetting: EnumCourierDeliverySetting) {
    const result = await this.courierRepository.updateDeliverySetting(id, deliverySetting)

    return result
  }
}
