import { BadRequestException, ConflictException, HttpStatus, Injectable, Logger, OnModuleInit } from '@nestjs/common'
import { EnumPrivacyNoticeAudience, PrivacyNoticeVersion } from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { refusalBody } from 'src/localization/coded-sentence'
import { Language } from 'src/localization/translate'
import {
  ApprovedNoticeRow,
  NOTICE_CHANGED,
  PrivacyNoticeRepository,
} from 'src/persistence/repositories/privacy-notice.repository'
import { errorSummaryForLog } from 'src/utils/errorForLog'
import { FIRST_NOTICE_DRAFTS } from './first-notice-drafts'
import { NoticeMarkerValues, allMarkers, approvalRefusal, fillMarkers } from './notice-markers'

// The sentence for a save or an approval that lost a race (coded NOTICE_CHANGED in error-sentences.ts).
export const NOTICE_CHANGED_MESSAGE =
  'Someone else changed or approved this notice meanwhile. Open it again to see the latest text.'

// What a rider, a restaurant or a visitor reads (AC-21, AC-22, AC-24).
export interface PublishedNotice {
  audience: EnumPrivacyNoticeAudience
  language: Language
  // Markdown, with the markers already filled.
  content: string
  // True until the first approval: the apps then label it "Draft" / «Προσχέδιο».
  isDraft: boolean
  approvedAt: Date | null
  // AC-24: the version shown once on its own; null while there is none to show (no approval yet).
  showVersion: string | null
}

// One audience as admins see it on the Privacy page (AC-22, AC-23).
export interface NoticeForAdmin {
  audience: EnumPrivacyNoticeAudience
  draft: PrivacyNoticeVersion | null
  // Every approved version, the newest (the one readers see) first.
  versions: ApprovedNoticeRow[]
  showVersion: string | null
}

// Spec 0078 (AC-21 to AC-24): the three privacy notices. Readers get the newest approved version, or the draft
// labelled as one until the first approval; admins edit a draft and approve it; every approved version is kept.
// `implements OnModuleInit` promises Nest an onModuleInit() method, which Nest calls once at startup.
@Injectable()
export class PrivacyNoticeService implements OnModuleInit {
  private readonly logger = new Logger(PrivacyNoticeService.name)

  constructor(
    private readonly privacyNoticeRepository: PrivacyNoticeRepository,
    private readonly configDomainService: ConfigDomainService
  ) {}

  // Not awaited: startup must not wait for it. A failure is logged and tried again at the next start; meanwhile
  // readers get the same first draft from the code (forReader).
  onModuleInit(): void {
    void this.addFirstDrafts()
  }

  // AC-21: each audience with no notice at all gets its first draft.
  async addFirstDrafts(): Promise<void> {
    for (const audience of Object.values(EnumPrivacyNoticeAudience)) {
      try {
        await this.privacyNoticeRepository.createFirstDraftIfNone(audience, FIRST_NOTICE_DRAFTS[audience])
      } catch (error) {
        this.logger.warn(`Could not add the first ${audience} privacy notice draft: ${errorSummaryForLog(error)}`)
      }
    }
  }

  // AC-23: the live values the markers are filled with.
  async markerValues(): Promise<NoticeMarkerValues> {
    const config = this.configDomainService.instanceConfig
    // Promise.all runs the reads at the same time and answers when every one has.
    const [
      customerDetailsRetentionMonths,
      unusedQuoteRetentionDays,
      caseTextRetentionMonths,
      offerComparisonRetentionMonths,
      recordsRetentionYears,
      livePositionRetentionMinutes,
      chatRetentionDays,
      addressNoteRetentionDays,
      savedCustomerRetentionMonths,
      sosLocationRetentionDays,
      details,
    ] = await Promise.all([
      config.getCustomerDetailsRetentionMonths(),
      config.getUnusedQuoteRetentionDays(),
      config.getCaseTextRetentionMonths(),
      config.getOfferComparisonRetentionMonths(),
      config.getRecordsRetentionYears(),
      config.getLivePositionRetentionMinutes(),
      config.getChatRetentionDays(),
      config.getAddressNoteRetentionDays(),
      config.getSavedCustomerRetentionMonths(),
      config.getSosLocationRetentionDays(),
      config.getPrivacyDetails(),
    ])
    return {
      periods: {
        customerDetailsRetentionMonths,
        unusedQuoteRetentionDays,
        caseTextRetentionMonths,
        offerComparisonRetentionMonths,
        recordsRetentionYears,
        livePositionRetentionMinutes,
        chatRetentionDays,
        addressNoteRetentionDays,
        savedCustomerRetentionMonths,
        sosLocationRetentionDays,
      },
      details,
    }
  }

  // AC-22: the newest approved version; before the first approval, the draft, labelled as one. Later drafts stay
  // private until approved. With no row at all (the first drafts not written yet), the first draft from the code.
  async forReader(audience: EnumPrivacyNoticeAudience, language: Language): Promise<PublishedNotice> {
    const approved = await this.privacyNoticeRepository.findNewestApproved(audience)
    const shown = approved ?? (await this.privacyNoticeRepository.findDraft(audience)) ?? FIRST_NOTICE_DRAFTS[audience]
    const text = language === 'en' ? shown.contentEn : shown.contentEl
    return {
      audience,
      language,
      content: fillMarkers(text, await this.markerValues(), language),
      isDraft: approved === null,
      approvedAt: approved?.approvedAt ?? null,
      showVersion: approved ? await this.privacyNoticeRepository.findShowVersionId(audience) : null,
    }
  }

  async forAdmin(): Promise<{ notices: NoticeForAdmin[]; markers: ReturnType<typeof allMarkers> }> {
    const notices = await Promise.all(
      Object.values(EnumPrivacyNoticeAudience).map(async (audience) => ({
        audience,
        draft: await this.privacyNoticeRepository.findDraft(audience),
        versions: await this.privacyNoticeRepository.findApproved(audience),
        showVersion: await this.privacyNoticeRepository.findShowVersionId(audience),
      }))
    )
    return { notices, markers: allMarkers(await this.markerValues()) }
  }

  // AC-22: saves the draft. `editedUpdatedAt` is the draft's `updatedAt` as the admin's page read it, or null when it
  // had none (the next edit after an approval starts a new draft). `basedOnVersionId` is the approved version the page
  // started from (null: none), so a page left open can't start a draft from text a colleague has since replaced.
  async saveDraft(
    audience: EnumPrivacyNoticeAudience,
    text: { contentEl: string; contentEn: string },
    editedUpdatedAt: Date | null,
    adminUserId: string,
    basedOnVersionId?: string | null
  ): Promise<PrivacyNoticeVersion> {
    const saved = await this.privacyNoticeRepository.saveDraft(audience, text, editedUpdatedAt, basedOnVersionId)
    if (saved === NOTICE_CHANGED) throw new ConflictException(NOTICE_CHANGED_MESSAGE)
    // The spec's Security model: each act is recorded with the admin's id. The approval keeps its admin in the table;
    // a draft save, which readers never see once a notice is approved, is recorded here, in the server log.
    this.logger.log(`Privacy notice ${audience} draft ${saved.id} saved by admin ${adminUserId}`)
    return saved
  }

  // AC-22, AC-23: approves the draft the admin read. Refused, naming the marker or the language, when the text can't be
  // shown as it is; refused as changed when someone else saved or approved it since the admin read it.
  async approve(
    audience: EnumPrivacyNoticeAudience,
    approval: { draftId: string; readUpdatedAt: Date; showAgain: boolean },
    adminUserId: string
  ): Promise<ApprovedNoticeRow> {
    const draft = await this.privacyNoticeRepository.findById(approval.draftId)
    if (
      !draft ||
      draft.audience !== audience ||
      draft.approvedAt !== null ||
      draft.updatedAt.getTime() !== approval.readUpdatedAt.getTime()
    ) {
      throw new ConflictException(NOTICE_CHANGED_MESSAGE)
    }
    const approved = await this.privacyNoticeRepository.withSettingsLock(async (tx) => {
      // Read under the lock, so no save can empty a detail between this check and the approval.
      const refusal = approvalRefusal(draft.contentEl, draft.contentEn, await this.markerValues())
      if (refusal) throw new BadRequestException(refusalBody(HttpStatus.BAD_REQUEST, refusal))
      // The approval only lands if the draft is still the text checked above (same `updatedAt`).
      const approvedBy = { approvedByUserId: adminUserId, showAgain: approval.showAgain, approvedAt: new Date() }
      return this.privacyNoticeRepository.approve(draft.id, draft.updatedAt, approvedBy, tx)
    })
    if (approved === NOTICE_CHANGED) throw new ConflictException(NOTICE_CHANGED_MESSAGE)
    this.logger.log(`Privacy notice ${audience} version ${approved.id} approved`)
    return approved
  }
}
