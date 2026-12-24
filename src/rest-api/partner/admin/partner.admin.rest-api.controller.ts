import * as common from '@nestjs/common'
import * as swagger from '@nestjs/swagger'
import { EnumUserRole } from '@prisma/types'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { Roles } from 'src/decorators/roles.decorator'
import { CurrentUser } from 'src/decorators/currentUser.decorator'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { isAdmin } from 'src/domains/user/dashboard-login'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import { PartnerDomainService } from 'src/domains/partner/partner.domain.service'
import { AvailabilityActor, PartnerAvailabilityDomainService } from 'src/domains/partner/partner-availability.domain.service'
import * as errors from 'src/errors'
import { PartnerAdminDto } from './dtos/partner.admin.dto'
import { PartnerDispatchDto, PartnerDispatchPaginatedDto } from './dtos/partner-dispatch.admin.dto'
import { RestaurantEmailAdminOnlyGuard } from './restaurant-email-admin-only.guard'
import {
  PartnerUpdateAdminDto,
  PartnerWebhookMessageAdminDto,
  PartnerWebhookMessagesAdminDto,
  PartnerWebhookSecretAdminDto,
} from './dtos/partner-webhook.admin.dto'
import { PartnerWebhookAdminService } from './partner-webhook.admin.service'
import { PartnerApiKeyAdminDto, PartnerRotatePasswordAdminDto } from './dtos/partner-api-key.admin.dto'
import { PartnerAvailabilityChangeAdminDto } from './dtos/partner-availability.admin.dto'
import { PartnerWaitRecordAdminDto } from './dtos/partner-wait-record.admin.dto'
import { PartnerWaitRecordAdminArgs } from './queries/partner-wait-record.admin.args'
import { DEFAULT_WAIT_RECORD_DAYS } from 'src/domains/partner/wait-record'
import { PartnerWaitRecordDomainService } from 'src/domains/partner/partner-wait-record.domain.service'
import { PartnerDisableAdminInput } from './queries/partner-disable.admin.input'
import { PartnerEnableAdminInput } from './queries/partner-enable.admin.input'
import { PartnerPaginatedAdminDto } from './dtos/partner.admin.paginated.dto'
import { PartnerAdminRestApiService } from './partner.admin.rest-api.service'
import { PartnerCreateAdminInput } from './queries/partner-create.admin.input'
import { PartnerFindManyAdminArgs } from './queries/partner-find-many.admin.args'
import { PartnerRotatePasswordAdminInput } from './queries/partner-rotate-password.admin.input'
import { PartnerUpdateAdminInput } from './queries/partner-update.admin.input'

@swagger.ApiBearerAuth()
@swagger.ApiTags('partner')
@common.Controller(`${ADMIN_API_V1_PREFIX}/partner`)
export class PartnerAdminRestApiController {
  constructor(
    private readonly partnerDomainService: PartnerDomainService,
    private readonly partnerAdminRestApiService: PartnerAdminRestApiService,
    private readonly partnerAvailabilityDomainService: PartnerAvailabilityDomainService,
    private readonly partnerWaitRecordDomainService: PartnerWaitRecordDomainService,
    private readonly partnerWebhookAdminService: PartnerWebhookAdminService,
  ) {}

  @common.Get('')
  @swagger.ApiResponse({ type: PartnerPaginatedAdminDto })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: 'List partners (restaurants)' })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async listPartners(
    @common.Query() args: PartnerFindManyAdminArgs,
    @CurrentUser() user: UserEntity
  ): Promise<PartnerPaginatedAdminDto | PartnerDispatchPaginatedDto> {
    // Spec 0108 (AC-6): a dispatcher's search leaves the login emails out too, or a search could guess one.
    const admin = isAdmin(user)
    const result = await this.partnerDomainService.getMany(args.page, args.perPage, args.search, admin)
    return admin ? new PartnerPaginatedAdminDto(result) : new PartnerDispatchPaginatedDto(result)
  }

  @common.Get(':id')
  @swagger.ApiResponse({ type: PartnerAdminDto })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: 'Get partner by id' })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async getPartnerById(
    @common.Param('id') id: string,
    @CurrentUser() user: UserEntity
  ): Promise<PartnerAdminDto | PartnerDispatchDto> {
    const partner = await this.partnerDomainService.getByIdOrThrow(id)
    return this.answerFor(user, partner)
  }

  @common.Post('')
  @swagger.ApiBody({ type: PartnerCreateAdminInput })
  @swagger.ApiResponse({ type: PartnerAdminDto })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: 'Create partner (restaurant)' })
  @Roles(EnumUserRole.ADMIN)
  async createPartner(@common.Body() body: PartnerCreateAdminInput): Promise<PartnerAdminDto> {
    const partner = await this.partnerAdminRestApiService.createRestaurant(body)
    return new PartnerAdminDto(partner)
  }

  @common.Patch(':id')
  @swagger.ApiBody({ type: PartnerUpdateAdminInput })
  // Spec 0079 (AC-8): `newWebhookSecret` only when the edit made one; 422 for an address that breaks AC-10.
  @swagger.ApiResponse({ type: PartnerUpdateAdminDto })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: 'Update partner (restaurant)' })
  @Roles(EnumUserRole.ADMIN)
  async updatePartner(
    @common.Param('id') id: string,
    @common.Body() body: PartnerUpdateAdminInput,
    @CurrentUser() admin: UserEntity,
  ): Promise<PartnerUpdateAdminDto> {
    const { partner, newWebhookSecret } = await this.partnerAdminRestApiService.updateRestaurant(id, body, admin.id)
    return new PartnerUpdateAdminDto(partner, newWebhookSecret)
  }

  // Spec 0079 (AC-8): a new signing secret for the restaurant's webhook, shown once; the old one signs 24 h more.
  @common.Post(':id/webhook-secret')
  @swagger.ApiResponse({ status: 201, type: PartnerWebhookSecretAdminDto })
  @swagger.ApiConflictResponse({ description: "The restaurant's details were erased" })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: "Make a new signing secret for a restaurant's webhook (shown once)" })
  @Roles(EnumUserRole.ADMIN)
  async createWebhookSecret(
    @common.Param('id') id: string,
    @CurrentUser() admin: UserEntity,
  ): Promise<PartnerWebhookSecretAdminDto> {
    return new PartnerWebhookSecretAdminDto(await this.partnerWebhookAdminService.makeSecret(id, admin.id, new Date()))
  }

  // Spec 0079 (AC-11): the restaurant page's block on messages to its own system.
  @common.Get(':id/webhook-messages')
  @swagger.ApiResponse({ type: PartnerWebhookMessagesAdminDto })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: "Messages to a restaurant's own system: waiting, last delivered, given up" })
  @Roles(EnumUserRole.ADMIN)
  async getWebhookMessages(@common.Param('id') id: string): Promise<PartnerWebhookMessagesAdminDto> {
    return new PartnerWebhookMessagesAdminDto(await this.partnerWebhookAdminService.messagesOf(id, new Date()))
  }

  // Spec 0079 (AC-13): a given up message waits again, with fresh tries.
  @common.Post(':id/webhook-messages/:messageId/resend')
  @common.HttpCode(200)
  @swagger.ApiResponse({ type: PartnerWebhookMessageAdminDto })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: 'Send a given up webhook message again' })
  @Roles(EnumUserRole.ADMIN)
  async resendWebhookMessage(
    @common.Param('id') id: string,
    @common.Param('messageId') messageId: string,
    @CurrentUser() admin: UserEntity,
  ): Promise<PartnerWebhookMessageAdminDto> {
    const message = await this.partnerWebhookAdminService.resend(id, messageId, admin.id, new Date())
    return new PartnerWebhookMessageAdminDto(message)
  }

  @common.Post(':id/rotate-password')
  @swagger.ApiBody({ type: PartnerRotatePasswordAdminInput })
  // Spec 0037, AC-1: answers 200 with the restaurant's new API key (shown once) when it had one, else
  // `apiKey: null`. Was 204 with no body before spec 0037.
  @swagger.ApiResponse({ status: 200, type: PartnerRotatePasswordAdminDto })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiBadRequestResponse({ description: "The restaurant's login was erased in this moment" })
  @swagger.ApiConflictResponse({ description: "The restaurant's details were erased" })
  @swagger.ApiOperation({ summary: 'Rotate partner password' })
  @common.HttpCode(200)
  @Roles(EnumUserRole.ADMIN)
  async rotatePartnerPassword(
    @common.Param('id') id: string,
    @common.Body() body: PartnerRotatePasswordAdminInput,
    @CurrentUser() admin: UserEntity,
  ): Promise<PartnerRotatePasswordAdminDto> {
    const apiKey = await this.partnerAdminRestApiService.rotatePassword(id, body.password, admin.id)
    return new PartnerRotatePasswordAdminDto(apiKey)
  }

  // Spec 0037, AC-3: a new API key for the restaurant, replacing any earlier one. The key is in this
  // answer only; the server keeps its hash.
  @common.Post(':id/api-key')
  @swagger.ApiResponse({ status: 201, type: PartnerApiKeyAdminDto })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiBadRequestResponse({ description: "The restaurant's login was erased in this moment" })
  @swagger.ApiConflictResponse({ description: "The restaurant's details were erased" })
  @swagger.ApiOperation({ summary: "Make a new API key for a restaurant (shown once)" })
  @Roles(EnumUserRole.ADMIN)
  async createPartnerApiKey(
    @common.Param('id') id: string,
    @CurrentUser() admin: UserEntity,
  ): Promise<PartnerApiKeyAdminDto> {
    const { apiKey, apiKeyCreatedAt } = await this.partnerAdminRestApiService.createApiKey(id, admin.id)
    return new PartnerApiKeyAdminDto(apiKey, apiKeyCreatedAt)
  }

  // Spec 0037, AC-4: the restaurant's API key stops working. 204 also when it had none.
  @common.Delete(':id/api-key')
  @common.HttpCode(204)
  @swagger.ApiResponse({ status: 204, description: 'The API key is removed' })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: "Remove a restaurant's API key" })
  @Roles(EnumUserRole.ADMIN)
  async removePartnerApiKey(@common.Param('id') id: string, @CurrentUser() admin: UserEntity): Promise<void> {
    await this.partnerAdminRestApiService.removeApiKey(id, admin.id)
  }

  // Spec 0029, AC-5: an admin disables a restaurant, with a reason.
  @common.Post(':id/disable')
  @common.HttpCode(200)
  @swagger.ApiBody({ type: PartnerDisableAdminInput })
  @swagger.ApiResponse({ type: PartnerAdminDto })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: 'Disable a restaurant' })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async disablePartner(
    @common.Param('id') id: string,
    @common.Body() input: PartnerDisableAdminInput,
    @CurrentUser() user: UserEntity
  ): Promise<PartnerAdminDto | PartnerDispatchDto> {
    const now = new Date()
    const partner = await this.partnerDomainService.getByIdOrThrow(id)
    const updated = await this.partnerAvailabilityDomainService.disable(partner, this.actorOf(user), input.reason, now)
    return this.answerFor(user, updated, now)
  }

  @common.Post(':id/enable')
  @common.HttpCode(200)
  @swagger.ApiResponse({ type: PartnerAdminDto })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiBody({ type: PartnerEnableAdminInput })
  @swagger.ApiBadRequestResponse({ description: "The restaurant's login was erased and no new email was given" })
  @swagger.ApiConflictResponse({ description: "The restaurant's details were erased, or the email is another login's" })
  @swagger.ApiForbiddenResponse({ description: 'A dispatcher sent a new login email' })
  @swagger.ApiOperation({ summary: 'Enable a restaurant again' })
  // Spec 0108 (AC-5): runs before the body is read; see the guard.
  @common.UseGuards(RestaurantEmailAdminOnlyGuard)
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async enablePartner(
    @common.Param('id') id: string,
    @common.Body() input: PartnerEnableAdminInput,
    @CurrentUser() user: UserEntity
  ): Promise<PartnerAdminDto | PartnerDispatchDto> {
    const partner = await this.partnerDomainService.getByIdOrThrow(id)
    const newEmail = await this.partnerAdminRestApiService.newLoginEmail(partner, input.email)
    const updated = await this.partnerAvailabilityDomainService.enable(partner, this.actorOf(user), newEmail)
    return this.answerFor(user, updated)
  }

  // Spec 0029, AC-9: the restaurant's last availability changes, newest first.
  @common.Get(':id/availability-changes')
  @swagger.ApiResponse({ type: [PartnerAvailabilityChangeAdminDto] })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: "List a restaurant's availability changes" })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async getAvailabilityChanges(
    @common.Param('id') id: string,
    @CurrentUser() user: UserEntity
  ): Promise<PartnerAvailabilityChangeAdminDto[]> {
    await this.partnerDomainService.getByIdOrThrow(id)
    const changes = await this.partnerAvailabilityDomainService.getChanges(id)
    // Spec 0108 (AC-6): the restaurant's own lines carry its login email, which a dispatcher doesn't get.
    return changes.map((change) => {
      const showEmail = isAdmin(user) || change.actorRole === EnumUserRole.ADMIN
      return new PartnerAvailabilityChangeAdminDto(showEmail ? change : { ...change, actorEmail: null })
    })
  }

  // Spec 0030, AC-1: one restaurant's wait record.
  @common.Get(':id/wait-record')
  @swagger.ApiResponse({ type: PartnerWaitRecordAdminDto })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: "A restaurant's wait record" })
  @Roles(EnumUserRole.ADMIN)
  async getWaitRecord(
    @common.Param('id') id: string,
    @common.Query() args: PartnerWaitRecordAdminArgs
  ): Promise<PartnerWaitRecordAdminDto> {
    const partner = await this.partnerDomainService.getByIdOrThrow(id)
    const record = await this.partnerWaitRecordDomainService.getWaitRecord(
      partner,
      args.days ?? DEFAULT_WAIT_RECORD_DAYS,
      new Date()
    )
    return new PartnerWaitRecordAdminDto(record)
  }

  // Spec 0108 (AC-6): the restaurant as this person may see it. Chosen here, on the server: what reaches a browser is
  // already given away.
  private answerFor(user: UserEntity, partner: PartnerEntity, now = new Date()): PartnerAdminDto | PartnerDispatchDto {
    return isAdmin(user) ? new PartnerAdminDto(partner, now) : new PartnerDispatchDto(partner, now)
  }

  // Stored as an admin's for a dispatcher too (spec 0108): the row's own user says who it was.
  private actorOf(user: UserEntity): AvailabilityActor {
    return { role: EnumUserRole.ADMIN, userId: user.id }
  }
}
