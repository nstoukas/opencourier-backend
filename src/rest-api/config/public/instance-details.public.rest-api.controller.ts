import * as swagger from '@nestjs/swagger'
import * as common from '@nestjs/common'
import { Request, Response } from 'express'
import { PUBLIC_API_V1_PREFIX } from '../../../constants'
import { ConfigDomainService } from '../../../domains/config/config.domain.service'
import { UserDomainService } from '../../../domains/user/user.domain.service'
import { MetadataPublicDto } from './dtos/metadata.public.dto'
import { Public } from '../../../decorators/public.decorator'
import { normalizeRegionForPostGIS } from '../../../utils/geoJsonUtils'
import { escapeHtml, markdownToSafeHtml, renderPublicPage } from './public-page'

@swagger.ApiTags('public')
@common.Controller('')
export class InstanceDetailsPublicRestApiController {
  constructor(
    private readonly configDomainService: ConfigDomainService,
    private readonly userDomainService: UserDomainService
  ) {}

  private async getDetails() {
    const details = await this.configDomainService.instanceConfig.getDetails()
    if (!details) {
      throw new common.NotFoundException('Instance details not found')
    }
    return details
  }

  @Public()
  @common.Get('metadata')
  @swagger.ApiOkResponse({ type: MetadataPublicDto })
  @swagger.ApiNotFoundResponse({ description: 'Instance details not found' })
  async getMetadata(): Promise<MetadataPublicDto> {
    const instanceConfig = await this.configDomainService.instanceConfig.getInstanceConfigSettings()
    const userCount = await this.userDomainService.countAll()

    if (!instanceConfig.details) {
      throw new common.NotFoundException('Instance details not found')
    }

    // Normalize region for PostGIS
    if (instanceConfig.details.region) {
      instanceConfig.details.region = normalizeRegionForPostGIS(instanceConfig.details.region)
    }

    return new MetadataPublicDto(instanceConfig, userCount)
  }

  @Public()
  @common.Get('terms-of-service')
  @swagger.ApiOkResponse({
    description: 'Instance terms of service content',
    schema: {
      type: 'object',
      properties: {
        termsOfServiceContent: { type: 'string' },
      },
    },
  })
  @swagger.ApiNotFoundResponse({ description: 'Instance details not found' })
  async getTermsOfService(@common.Req() req: Request, @common.Res() res: Response) {
    const details = await this.getDetails()
    const acceptHeader = (req.get('accept') || '').toLowerCase()

    // Default to JSON unless client explicitly prefers HTML
    if (!acceptHeader.includes('text/html')) {
      res.json({ termsOfServiceContent: details.termsOfServiceContent })
      return
    }

    const processedContent = await markdownToSafeHtml(details.termsOfServiceContent)
    const html = renderPublicPage('Terms of Service', processedContent, details)
    res.type('text/html').send(html)
  }

  @Public()
  @common.Get('rules')
  @swagger.ApiOkResponse({
    description: 'Instance rules content',
    schema: {
      type: 'object',
      properties: {
        rulesContent: { type: 'string' },
      },
    },
  })
  @swagger.ApiNotFoundResponse({ description: 'Instance details not found' })
  async getRules(@common.Req() req: Request, @common.Res() res: Response) {
    const details = await this.getDetails()
    const acceptHeader = (req.get('accept') || '').toLowerCase()

    // Default to JSON unless client explicitly prefers HTML
    if (!acceptHeader.includes('text/html')) {
      res.json({ rulesContent: details.rulesContent })
      return
    }

    const processedContent = await markdownToSafeHtml(details.rulesContent)
    const html = renderPublicPage('Rules', processedContent, details)
    res.type('text/html').send(html)
  }

  @Public()
  @common.Get('description')
  @swagger.ApiOkResponse({
    description: 'Instance description content',
    schema: {
      type: 'object',
      properties: {
        descriptionContent: { type: 'string' },
      },
    },
  })
  @swagger.ApiNotFoundResponse({ description: 'Instance details not found' })
  async getDescription(@common.Req() req: Request, @common.Res() res: Response) {
    const details = await this.getDetails()
    const acceptHeader = (req.get('accept') || '').toLowerCase()

    // Default to JSON unless client explicitly prefers HTML
    if (!acceptHeader.includes('text/html')) {
      res.json({ descriptionContent: details.descriptionContent })
      return
    }

    const processedContent = await markdownToSafeHtml(details.descriptionContent)
    const html = renderPublicPage('Description', processedContent, details)
    res.type('text/html').send(html)
  }

  @Public()
  @common.Get('about')
  @swagger.ApiOkResponse({
    description: 'Instance about page with key details',
    schema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        link: { type: 'string' },
        imageUrl: { type: 'string' },
        region: { type: 'object', nullable: true },
        privacyPolicyUrl: { type: 'string', nullable: true },
        termsOfServiceUrl: { type: 'string', nullable: true },
        rulesContent: { type: 'string' },
        descriptionContent: { type: 'string' },
      },
    },
  })
  @swagger.ApiNotFoundResponse({ description: 'Instance details not found' })
  async getAbout(@common.Req() req: Request, @common.Res() res: Response) {
    const details = await this.getDetails()
    const aboutData = {
      name: details.name,
      link: details.link,
      imageUrl: details.imageUrl,
      region: details.region,
      privacyPolicyUrl: details.privacyPolicyUrl,
      termsOfServiceUrl: details.termsOfServiceUrl,
      rulesContent: details.rulesContent,
      descriptionContent: details.descriptionContent,
    }

    const acceptHeader = req.get('accept') || ''

    if (acceptHeader.includes('application/json')) {
      res.json(aboutData)
      return
    }

    const rulesHtml = details.rulesContent ? await markdownToSafeHtml(details.rulesContent) : ''
    const descriptionHtml = details.descriptionContent ? await markdownToSafeHtml(details.descriptionContent) : ''

    // Every value an admin typed goes in as text, never as markup (renderPublicPage's `content` must be safe HTML).
    const aboutContent = `
      <h2>About ${escapeHtml(details.name)}</h2>
      <p><strong>Link:</strong> <a href="${escapeHtml(details.link)}" target="_blank">${escapeHtml(
      details.link
    )}</a></p>
      ${
        details.privacyPolicyUrl
          ? `<p><strong>Privacy Policy:</strong> <a href="${escapeHtml(
              details.privacyPolicyUrl
            )}" target="_blank">View</a></p>`
          : ''
      }
      ${
        details.termsOfServiceUrl
          ? `<p><strong>Terms of Service:</strong> <a href="${escapeHtml(
              details.termsOfServiceUrl
            )}" target="_blank">View</a></p>`
          : ''
      }
      ${rulesHtml ? `<h3>Rules</h3><div>${rulesHtml}</div>` : ''}
      ${descriptionHtml ? `<h3>Description</h3><div>${descriptionHtml}</div>` : ''}
    `

    const html = renderPublicPage('About', aboutContent, details)
    res.type('text/html').send(html)
  }
}
