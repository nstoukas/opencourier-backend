import { Injectable } from '@nestjs/common'
import { EnumPrivacyNoticeAudience, Prisma, PrivacyNoticeVersion } from '@prisma/types'
import { ADMIN_LABEL_SELECT } from 'src/domains/user/admin-label'
import { isUniqueConstraintError } from 'src/prisma.util'
import { PrismaService } from '../../services/prisma/prisma.service'
import { takeSettingsLock } from '../settings-lock'
import { EntityRepository } from '../EntityRepository'

// An approved version with the admin who approved it, for the list of versions admins read (AC-22).
const APPROVED_BY = { approvedBy: { select: ADMIN_LABEL_SELECT } } as const
export type ApprovedNoticeRow = Prisma.PrivacyNoticeVersionGetPayload<{ include: typeof APPROVED_BY }>

// What a save or an approval that lost a race answers: someone else saved or approved the draft meanwhile.
export const NOTICE_CHANGED = 'CHANGED'

// Spec 0078 (AC-21 to AC-24): the versions of the three privacy notices. A row with no `approvedAt` is the draft (at
// most one per audience, a partial unique index in the migration); an approved row is never changed again.
@Injectable()
export class PrivacyNoticeRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  // AC-21: the first draft, only for an audience that has no notice at all. Two servers starting at once both get
  // past the count; the second insert then meets the one draft index and is skipped (`skipDuplicates`).
  async createFirstDraftIfNone(
    audience: EnumPrivacyNoticeAudience,
    text: { contentEl: string; contentEn: string }
  ): Promise<boolean> {
    if ((await this.prisma.privacyNoticeVersion.count({ where: { audience } })) > 0) return false
    const created = await this.prisma.privacyNoticeVersion.createMany({
      data: [{ audience, ...text }],
      skipDuplicates: true,
    })
    return created.count > 0
  }

  async findDraft(audience: EnumPrivacyNoticeAudience): Promise<PrivacyNoticeVersion | null> {
    return this.prisma.privacyNoticeVersion.findFirst({ where: { audience, approvedAt: null } })
  }

  async findNewestApproved(audience: EnumPrivacyNoticeAudience): Promise<PrivacyNoticeVersion | null> {
    return this.prisma.privacyNoticeVersion.findFirst({
      where: { audience, approvedAt: { not: null } },
      orderBy: { approvedAt: 'desc' },
    })
  }

  // Every approved version, the newest first.
  async findApproved(audience: EnumPrivacyNoticeAudience): Promise<ApprovedNoticeRow[]> {
    return this.prisma.privacyNoticeVersion.findMany({
      where: { audience, approvedAt: { not: null } },
      orderBy: { approvedAt: 'desc' },
      include: APPROVED_BY,
    })
  }

  // AC-24: the version a reader is shown once. The newest approved version that is either the first one approved or
  // was approved with "Show this to everyone again"; null before the first approval.
  async findShowVersionId(audience: EnumPrivacyNoticeAudience): Promise<string | null> {
    const shownAgain = await this.prisma.privacyNoticeVersion.findFirst({
      where: { audience, approvedAt: { not: null }, showAgain: true },
      orderBy: { approvedAt: 'desc' },
      select: { id: true },
    })
    if (shownAgain) return shownAgain.id
    const first = await this.prisma.privacyNoticeVersion.findFirst({
      where: { audience, approvedAt: { not: null } },
      orderBy: { approvedAt: 'asc' },
      select: { id: true },
    })
    return first?.id ?? null
  }

  // AC-22: saves the draft. `editedUpdatedAt` is the draft's `updatedAt` as the admin's page last read it, null when
  // the page had no draft. Answers NOTICE_CHANGED when the draft is no longer what the admin read: someone saved it,
  // approved it, or started one, meanwhile. The check and the write are one statement, so two saves can't both pass.
  // `basedOnVersionId` (review of slice 4): the approved version the page started from, null when there was none, left
  // out by a caller that does not say. A new draft is refused when a newer version was approved since, so a page left
  // open can't put old text back over a colleague's approved changes.
  async saveDraft(
    audience: EnumPrivacyNoticeAudience,
    text: { contentEl: string; contentEn: string },
    editedUpdatedAt: Date | null,
    basedOnVersionId?: string | null
  ): Promise<PrivacyNoticeVersion | typeof NOTICE_CHANGED> {
    if (editedUpdatedAt === null) {
      try {
        // Under the approvals' lock, so no approval lands between the check and the new draft.
        return await this.withSettingsLock(async (tx) => {
          if (basedOnVersionId !== undefined) {
            const newest = await tx.privacyNoticeVersion.findFirst({
              where: { audience, approvedAt: { not: null } },
              orderBy: { approvedAt: 'desc' },
              select: { id: true },
            })
            if ((newest?.id ?? null) !== basedOnVersionId) return NOTICE_CHANGED
          }
          // Refused by the one draft index when a draft already exists. The error ends the transaction, and is
          // caught below, outside it.
          return tx.privacyNoticeVersion.create({ data: { audience, ...text } })
        })
      } catch (error) {
        if (error instanceof Error && isUniqueConstraintError(error)) return NOTICE_CHANGED
        throw error
      }
    }
    const updated = await this.prisma.privacyNoticeVersion.updateMany({
      where: { audience, approvedAt: null, updatedAt: editedUpdatedAt },
      data: text,
    })
    if (updated.count === 0) return NOTICE_CHANGED
    return (await this.findDraft(audience)) ?? NOTICE_CHANGED
  }

  // AC-23: runs `work` while holding the lock a settings save holds (InstanceConfigDomainService), so an approval and a
  // save that empties one of the co-op's details go one after the other: the save sees the approved notice and is
  // refused, or the approval sees the empty detail and is refused.
  async withSettingsLock<T>(work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      await takeSettingsLock(tx)
      return work(tx)
    })
  }

  // AC-22: approves the draft the admin read, only if nobody changed or approved it since.
  async approve(
    draftId: string,
    readUpdatedAt: Date,
    approval: { approvedByUserId: string; showAgain: boolean; approvedAt: Date },
    tx: Prisma.TransactionClient
  ): Promise<ApprovedNoticeRow | typeof NOTICE_CHANGED> {
    const updated = await tx.privacyNoticeVersion.updateMany({
      where: { id: draftId, approvedAt: null, updatedAt: readUpdatedAt },
      data: approval,
    })
    if (updated.count === 0) return NOTICE_CHANGED
    return tx.privacyNoticeVersion.findUniqueOrThrow({ where: { id: draftId }, include: APPROVED_BY })
  }

  async findById(id: string): Promise<PrivacyNoticeVersion | null> {
    return this.prisma.privacyNoticeVersion.findUnique({ where: { id } })
  }
}
