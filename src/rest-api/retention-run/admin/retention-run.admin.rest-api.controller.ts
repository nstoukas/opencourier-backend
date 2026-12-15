import * as common from '@nestjs/common'
import * as swagger from '@nestjs/swagger'
import * as errors from 'src/errors'
import { EnumUserRole } from '@prisma/types'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { Roles } from 'src/decorators/roles.decorator'
import { CustomerEraserService } from 'src/domains/privacy/customer-eraser.service'
import { RetentionRunService } from 'src/domains/privacy/retention-run.service'
import { RetentionRunsAdminDto } from './dtos/retention-runs.admin.dto'

// Spec 0078 (AC-3, AC-12): whether each erasing job still runs, and how many deliveries an open case holds back.
@swagger.ApiBearerAuth()
@swagger.ApiTags('privacy')
@common.Controller(`${ADMIN_API_V1_PREFIX}/retention-runs`)
export class RetentionRunAdminRestApiController {
  constructor(
    private readonly retentionRunService: RetentionRunService,
    private readonly customerEraserService: CustomerEraserService
  ) {}

  @common.Get()
  @swagger.ApiOkResponse({ type: RetentionRunsAdminDto })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: "Each erasing job's last success, and the deliveries waiting on an open case" })
  @Roles(EnumUserRole.ADMIN)
  async get(): Promise<RetentionRunsAdminDto> {
    const now = new Date()
    const jobs = await this.retentionRunService.jobStates(now)
    return new RetentionRunsAdminDto(jobs, await this.customerEraserService.waitingOnACase(now))
  }
}
