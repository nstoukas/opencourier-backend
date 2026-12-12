import { Injectable, Logger } from '@nestjs/common'
import { Language } from 'src/localization/translate'
import { UserRepository } from 'src/persistence/repositories/user.repository'
import { UserEntity } from './entities/user.entity'
import { IUserUpdate } from './interfaces/IUserUpdate'
import { IUserCreate } from './interfaces/IUserCreate'

@Injectable()
export class UserDomainService {
  private readonly logger = new Logger(UserDomainService.name)
  constructor(private userRepository: UserRepository) {}

  // Row 255: each admin among `ids` with their label, by the spec 0036 rule (email, else username, else id), the label
  // every admin record already shows. An id that is not an admin's is left out.
  async adminLabels(ids: string[]): Promise<{ id: string; label: string }[]> {
    const admins = await this.userRepository.findAdminLogins(ids)
    return admins.map((admin) => ({ id: admin.id, label: admin.email ?? admin.username ?? admin.id }))
  }

  async create(data: IUserCreate) {
    return await this.userRepository.create(data)
  }

  async findById(userId: string) {
    return await this.userRepository.findById(userId)
  }

  // Spec 0037: lookups and writes of a restaurant's API key go by its hash only (see api-key.ts).
  async findByApiKeyHash(apiKeyHash: string) {
    return await this.userRepository.findByApiKeyHash(apiKeyHash)
  }

  async replaceApiKeyHash(userId: string, apiKeyHash: string, apiKeyCreatedAt: Date) {
    return this.userRepository.replaceApiKeyHash(userId, apiKeyHash, apiKeyCreatedAt)
  }

  async removeApiKey(userId: string) {
    return this.userRepository.removeApiKey(userId)
  }

  // Row 153: a restaurant's own reset; see the repository.
  async setPasswordAndRemoveApiKey(userId: string, password: string, credentialsChangedAt: Date) {
    return this.userRepository.setPasswordAndRemoveApiKey(userId, password, credentialsChangedAt)
  }

  async setPasswordAndReplaceApiKey(userId: string, password: string, credentialsChangedAt: Date, apiKeyHash: string) {
    return this.userRepository.setPasswordAndReplaceApiKey(userId, password, credentialsChangedAt, apiKeyHash)
  }

  async findByIdWithCourier(userId: string) {
    return await this.userRepository.findByIdWithCourier(userId)
  }

  async findUserWithEmail(email: string) {
    return await this.userRepository.findUserWithEmail(email)
  }

  async findUserWithEmailIgnoringCase(email: string) {
    return await this.userRepository.findUserWithEmailIgnoringCase(email)
  }

  async findByEmail(email: string) {
    return await this.userRepository.findByEmail(email)
  }

  async findByUsername(username: string) {
    return await this.userRepository.findByUsername(username)
  }

  async update(userId: string, data: IUserUpdate) {
    return this.userRepository.updateById(userId, data)
  }

  async updateMe(user: UserEntity, data: IUserUpdate) {
    return this.userRepository.updateById(user.id, data)
  }

  // Spec 0054: the language a person reads the apps in, saved from the courier app's Settings or a web
  // app's header switch.
  async setLanguage(userId: string, language: Language): Promise<void> {
    await this.userRepository.setLanguage(userId, language)
  }

  async deleteMe(user: UserEntity) {
    return this.userRepository.deleteById(user.id)
  }

  async countAll() {
    return this.userRepository.countAll()
  }
}
