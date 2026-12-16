import {
  EnumComplaintStatus,
  EnumRemovalRequestStatus,
  EnumReviewRequestStatus,
  EnumSplitRequestStatus,
  Prisma,
} from '@prisma/types'

// Spec 0078 (AC-7): which closed cases still hold people's own words and closed long enough ago, and what erasing
// them writes. Plain conditions and values, so the nightly job and its dry run ask the same question.
//
// A case counts from the day it closed, never from the day it was opened. `textErasedAt` is set only on a case that
// held some text, so an app never says "(text erased)" where nobody had written anything.

// When it closed is its closing date; a row closed without one counts from when it was made.

export function complaintTextDue(cutoff: Date): Prisma.ComplaintWhereInput {
  return {
    textErasedAt: null,
    status: { in: [EnumComplaintStatus.DECIDED, EnumComplaintStatus.WITHDRAWN] },
    OR: [
      { decidedAt: { lt: cutoff } },
      { decidedAt: null, withdrawnAt: { lt: cutoff } },
      { decidedAt: null, withdrawnAt: null, createdAt: { lt: cutoff } },
    ],
  }
}

export function reviewRequestTextDue(cutoff: Date): Prisma.ReviewRequestWhereInput {
  return {
    textErasedAt: null,
    status: { in: [EnumReviewRequestStatus.ANSWERED, EnumReviewRequestStatus.WITHDRAWN] },
    OR: [
      { answeredAt: { lt: cutoff } },
      { answeredAt: null, withdrawnAt: { lt: cutoff } },
      { answeredAt: null, withdrawnAt: null, createdAt: { lt: cutoff } },
    ],
  }
}

export function removalRequestTextDue(cutoff: Date): Prisma.DeliveryRemovalRequestWhereInput {
  return {
    textErasedAt: null,
    status: { not: EnumRemovalRequestStatus.OPEN },
    AND: [
      { OR: [{ decidedAt: { lt: cutoff } }, { decidedAt: null, createdAt: { lt: cutoff } }] },
      { OR: [{ note: { not: null } }, { decisionNote: { not: null } }] },
    ],
  }
}

export function splitRequestTextDue(cutoff: Date): Prisma.SplitRequestWhereInput {
  return {
    textErasedAt: null,
    status: { not: EnumSplitRequestStatus.OPEN },
    adminNote: { not: null },
    OR: [{ answeredAt: { lt: cutoff } }, { answeredAt: null, createdAt: { lt: cutoff } }],
  }
}

// The last three have no status: the closing date itself says they are closed, and an empty one never is "before".
export function deliveryIssueTextDue(cutoff: Date): Prisma.DeliveryIssueWhereInput {
  return { textErasedAt: null, handledAt: { lt: cutoff }, note: { not: null } }
}

export function productReportTextDue(cutoff: Date): Prisma.ProductReportWhereInput {
  return {
    textErasedAt: null,
    resolvedAt: { lt: cutoff },
    OR: [{ note: { not: null } }, { resolution: { not: null } }],
  }
}

export function sosIncidentTextDue(cutoff: Date): Prisma.SosIncidentWhereInput {
  return { textErasedAt: null, closedAt: { lt: cutoff }, note: { not: null } }
}

// What erasing writes, beside `textErasedAt`. A column that can't be null becomes an empty text. The category, the
// finding, the outcome code, every date, every amount and who decided stay. A complaint's photo is deleted from the
// photo storage before this clears its key.
export const ERASED_COMPLAINT_TEXT = {
  text: '',
  riderReply: null,
  outcome: null,
  withdrawnReason: null,
  photoKey: null,
} satisfies Prisma.ComplaintUncheckedUpdateManyInput

export const ERASED_REVIEW_REQUEST_TEXT = {
  note: '',
  answer: null,
} satisfies Prisma.ReviewRequestUncheckedUpdateManyInput

export const ERASED_REMOVAL_REQUEST_TEXT = {
  note: null,
  decisionNote: null,
} satisfies Prisma.DeliveryRemovalRequestUncheckedUpdateManyInput

export const ERASED_SPLIT_REQUEST_TEXT = { adminNote: null } satisfies Prisma.SplitRequestUncheckedUpdateManyInput

export const ERASED_DELIVERY_ISSUE_TEXT = { note: null } satisfies Prisma.DeliveryIssueUncheckedUpdateManyInput

export const ERASED_PRODUCT_REPORT_TEXT = {
  note: null,
  resolution: null,
} satisfies Prisma.ProductReportUncheckedUpdateManyInput

export const ERASED_SOS_INCIDENT_TEXT = { note: null } satisfies Prisma.SosIncidentUncheckedUpdateManyInput
