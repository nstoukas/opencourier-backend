import { Injectable, Logger } from '@nestjs/common'
import { ILocationCreate } from 'src/domains/location/interfaces/ILocationCreate'
import { PartnerRepository } from 'src/persistence/repositories/partner.repository'
import { IPartnerCreate, IPartnerCreateWithLogin, IPartnerUpdate } from './interfaces/IPartnerRepository'

@Injectable()
export class PartnerDomainService {
  private readonly logger = new Logger(PartnerDomainService.name)
  constructor(private partnerRepository: PartnerRepository) {}

  async getById(id: string) {
    const partner = await this.partnerRepository.findById(id)

    return partner
  }

  async getByIdOrThrow(id: string) {
    return this.partnerRepository.findByIdOrThrow(id)
  }

  async getByUserId(userId: string) {
    const partner = await this.partnerRepository.findByUserIdOrThrow(userId)

    return partner
  }

  async getFirst() {
    return this.partnerRepository.findFirst()
  }

  async getPickupPoints() {
    return this.partnerRepository.findPickupPoints()
  }

  // `searchLoginEmails`: whether the search also looks in the restaurants' login emails (spec 0108: only for an admin).
  async getMany(page?: number, perPage?: number, search?: string, searchLoginEmails = true) {
    return this.partnerRepository.findManyPaginated(page, perPage, search, searchLoginEmails)
  }

  async create(data: IPartnerCreate) {
    return this.partnerRepository.create(data)
  }

  async createWithLogin(data: IPartnerCreateWithLogin) {
    return this.partnerRepository.createWithLogin(data)
  }

  async update(id: string, data: IPartnerUpdate, newPickup: ILocationCreate | null = null) {
    return this.partnerRepository.update(id, data, newPickup)
  }
}
