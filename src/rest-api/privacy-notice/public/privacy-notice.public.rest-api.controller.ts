import * as common from '@nestjs/common'
import * as swagger from '@nestjs/swagger'
import { EnumPrivacyNoticeAudience } from '@prisma/types'
import type { Request, Response } from 'express'
import { Public } from 'src/decorators/public.decorator'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { PrivacyNoticeService } from 'src/domains/privacy/privacy-notice.service'
import { Language, languageOf } from 'src/localization/translate'
import { escapeHtml, markdownToSafeHtml, renderPublicPage } from 'src/rest-api/config/public/public-page'

// The three notices by the name in their address (AC-21). `as const` keeps each path as its exact text, as a type.
const NOTICE_PAGES = [
  { path: 'riders', audience: EnumPrivacyNoticeAudience.RIDER },
  { path: 'restaurants', audience: EnumPrivacyNoticeAudience.RESTAURANT },
  { path: 'customers', audience: EnumPrivacyNoticeAudience.CUSTOMER },
] as const

// `(typeof X)[number]['path']`: the union of the three paths, 'riders' | 'restaurants' | 'customers'.
type NoticePath = (typeof NOTICE_PAGES)[number]['path']

// The words on the pages around a notice; the notice itself is the co-op's text. One per path, for the index's links.
type PageWords = Record<'title' | 'draft' | 'approved' | 'otherLanguage' | 'choose' | NoticePath, string>
const PAGE_WORDS: Record<Language, PageWords> = {
  el: {
    title: 'Ενημέρωση απορρήτου',
    draft: 'Προσχέδιο: αυτό το κείμενο δεν έχει εγκριθεί ακόμη.',
    approved: 'Εγκρίθηκε',
    otherLanguage: 'English',
    riders: 'Για διανομείς',
    restaurants: 'Για καταστήματα',
    customers: 'Για πελάτες',
    choose: 'Τι κρατάμε για εσάς, γιατί και για πόσο. Διαλέξτε ποιο σας αφορά:',
  },
  en: {
    title: 'Privacy notice',
    draft: 'Draft: this text is not approved yet.',
    approved: 'Approved',
    otherLanguage: 'Ελληνικά',
    riders: 'For riders',
    restaurants: 'For restaurants',
    customers: 'For customers',
    choose: 'What we keep about you, why and for how long. Choose the one for you:',
  },
}

// The approval day on Athens time, as people write it in each language ("17 December 2026", «17 Δεκεμβρίου 2026»).
function approvalDay(at: Date, language: Language): string {
  return new Intl.DateTimeFormat(language === 'el' ? 'el-GR' : 'en-GB', {
    timeZone: 'Europe/Athens',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(at)
}

// A page is sent as HTML to a browser and as JSON to anything else, like the instance's other public pages.
function wantsHtml(req: Request): boolean {
  return (req.get('accept') || '').toLowerCase().includes('text/html')
}

// Spec 0078 (AC-21, AC-22): the privacy notices anyone can read without signing in, in Greek by default and in English
// with `?lang=en`. `/privacy` and `/privacy-policy` lead to the three. The notice text goes through the sanitizer.
@swagger.ApiTags('privacy')
@common.Controller('')
export class PrivacyNoticePublicRestApiController {
  constructor(
    private readonly privacyNoticeService: PrivacyNoticeService,
    private readonly configDomainService: ConfigDomainService
  ) {}

  @Public()
  @common.Get('privacy')
  @swagger.ApiQuery({ name: 'lang', enum: ['el', 'en'], required: false })
  @swagger.ApiOkResponse({ description: 'A page linking the three notices, or their addresses as JSON' })
  async index(@common.Query('lang') lang: unknown, @common.Req() req: Request, @common.Res() res: Response) {
    await this.sendIndex(lang, req, res)
  }

  // The same page where the instance's single privacy text used to be, so an old link still leads somewhere true.
  @Public()
  @common.Get('privacy-policy')
  @swagger.ApiQuery({ name: 'lang', enum: ['el', 'en'], required: false })
  @swagger.ApiOkResponse({ description: 'A page linking the three notices, or their addresses as JSON' })
  async oldIndex(@common.Query('lang') lang: unknown, @common.Req() req: Request, @common.Res() res: Response) {
    await this.sendIndex(lang, req, res)
  }

  private async sendIndex(lang: unknown, req: Request, res: Response): Promise<void> {
    const language = languageOf(typeof lang === 'string' ? lang : null)
    const words = PAGE_WORDS[language]
    const links = NOTICE_PAGES.map(({ path, audience }) => ({
      path,
      audience,
      url: `/privacy/${path}?lang=${language}`,
    }))
    if (!wantsHtml(req)) {
      res.json({ language, notices: links.map(({ audience, url }) => ({ audience, url })) })
      return
    }
    const other: Language = language === 'el' ? 'en' : 'el'
    const content = `
      <p class="notice-links"><a href="?lang=${other}" lang="${other}">${escapeHtml(words.otherLanguage)}</a></p>
      <p>${escapeHtml(words.choose)}</p>
      <ul>${links.map(({ path, url }) => `<li><a href="${url}">${escapeHtml(words[path])}</a></li>`).join('')}</ul>
    `
    const details = await this.configDomainService.instanceConfig.getDetails()
    res.type('text/html').send(renderPublicPage(words.title, content, details, language))
  }

  @Public()
  @common.Get('privacy/:audience')
  @swagger.ApiParam({ name: 'audience', enum: NOTICE_PAGES.map(({ path }) => path) })
  @swagger.ApiQuery({ name: 'lang', enum: ['el', 'en'], required: false })
  @swagger.ApiOkResponse({ description: 'The notice as a page, or as JSON: its text, isDraft and approvedAt' })
  @swagger.ApiNotFoundResponse({ description: 'No such notice' })
  async notice(
    @common.Param('audience') path: string,
    @common.Query('lang') lang: unknown,
    @common.Req() req: Request,
    @common.Res() res: Response
  ) {
    const page = NOTICE_PAGES.find((candidate) => candidate.path === path)
    if (!page) throw new common.NotFoundException()
    const language = languageOf(typeof lang === 'string' ? lang : null)
    const notice = await this.privacyNoticeService.forReader(page.audience, language)
    if (!wantsHtml(req)) {
      res.json({
        audience: notice.audience,
        language: notice.language,
        content: notice.content,
        isDraft: notice.isDraft,
        approvedAt: notice.approvedAt,
      })
      return
    }
    const words = PAGE_WORDS[language]
    const other: Language = language === 'el' ? 'en' : 'el'
    // AC-22: a draft says so; an approved notice shows the day it was approved.
    const status =
      notice.approvedAt === null
        ? `<p class="notice-status draft">${escapeHtml(words.draft)}</p>`
        : `<p class="notice-status">${escapeHtml(words.approved)}: ${escapeHtml(
            approvalDay(notice.approvedAt, language)
          )}</p>`
    const content = `
      <p class="notice-links"><a href="?lang=${other}" lang="${other}">${escapeHtml(words.otherLanguage)}</a></p>
      ${status}
      ${await markdownToSafeHtml(notice.content, { images: false })}
    `
    const details = await this.configDomainService.instanceConfig.getDetails()
    res.type('text/html').send(renderPublicPage(words.title, content, details, language))
  }
}
