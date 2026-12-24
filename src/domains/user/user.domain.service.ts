import { Injectable, Logger } from '@nestjs/common'
import { Language } from 'src/localization/translate'
import { UserRepository } from 'src/persistence/repositories/user.repository'
import { RestaurantLogin } from './interfaces/IUserRepository'
import { IUserCreate } from './interfaces/IUserCreate'
import { adminLabel, byLabelInGreek, storedDisplayName } from './admin-label'

@Injectable()
export class UserDomainService {
  private readonly logger = new Logger(UserDomainService.name)
  constructor(private userRepository: UserRepository) {}

  // Row 255: each admin among `ids` with their label, the label every admin record shows. Row 268: their display
  // name when set, else the spec 0036 rule (email, else username, else id). An id that is not an admin's is left out.
  async adminLabels(ids: string[]): Promise<{ id: string; label: string }[]> {
    const admins = await this.userRepository.findAdminLogins(ids)
    return admins.map((admin) => ({ id: admin.id, label: adminLabel(admin) }))
  }

  // Spec 0107 (AC-10): every admin with their label, in Greek alphabetical order, capitals or not. Spec 0108: with when the
  // login was closed, null while it is open.
  async allAdminLabels(): Promise<{ id: string; label: string; closedAt: Date | null }[]> {
    const admins = await this.userRepository.findAllAdmins()
    return admins
      .map((admin) => ({ id: admin.id, label: adminLabel(admin), closedAt: admin.closedAt }))
      .sort(byLabelInGreek)
  }

  // Row 268: an admin sets the name audit lines show for them. Trimmed; empty clears it (the login shows
  // again); longer than 60 characters is refused with ADMIN_DISPLAY_NAME_LENGTH. Answers what was stored.
  async setDisplayName(userId: string, sent: string | null): Promise<string | null> {
    const displayName = storedDisplayName(sent)
    await this.userRepository.setDisplayName(userId, displayName)
    return displayName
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

  async replaceApiKeyHash(login: RestaurantLogin, apiKeyHash: string, apiKeyCreatedAt: Date) {
    return this.userRepository.replaceApiKeyHash(login, apiKeyHash, apiKeyCreatedAt)
  }

  async removeApiKey(userId: string) {
    return this.userRepository.removeApiKey(userId)
  }

  // Row 153: a restaurant's own reset; see the repository.
  async setPasswordAndRemoveApiKey(
    login: { partnerId: string; userId: string },
    password: string,
    credentialsChangedAt: Date
  ) {
    return this.userRepository.setPasswordAndRemoveApiKey(login, password, credentialsChangedAt)
  }

  async setPasswordAndReplaceApiKey(
    login: RestaurantLogin,
    password: string,
    credentialsChangedAt: Date,
    apiKeyHash: string
  ) {
    return this.userRepository.setPasswordAndReplaceApiKey(login, password, credentialsChangedAt, apiKeyHash)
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

  // Spec 0054: the language a person reads the apps in, saved from the courier app's Settings or a web
  // app's header switch.
  async setLanguage(userId: string, language: Language): Promise<void> {
    await this.userRepository.setLanguage(userId, language)
  }

  async countAll() {
    return this.userRepository.countAll()
  }
}
