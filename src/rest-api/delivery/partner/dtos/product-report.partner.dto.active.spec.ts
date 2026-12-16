import { EnumProductReportKind, EnumProductReportSource, ProductReport } from '@prisma/types'
import { ProductReportPartnerDto } from './product-report.partner.dto'

// Row 247 (decisions run8.29, run8.48, run8.60): only the fields a restaurant is allowed to see
// on its own product reports. Admin-only fields like `resolution` must never appear.
const ALLOWED_DTO_KEYS = ['createdAt', 'id', 'itemName', 'kind', 'note', 'resolved', 'resolvedAt', 'textErasedAt']

describe('ProductReportPartnerDto (Row 247)', () => {
  const createdAt = new Date('2026-12-12T10:00:00.000Z')
  const resolvedAt = new Date('2026-12-12T11:30:00.000Z')

  const resolvedRowWithInternalFields: ProductReport & { reporterEmail?: string } = {
    id: 'rep-partner-1',
    textErasedAt: null,
    deliveryId: 'del-100',
    kind: EnumProductReportKind.MISSING_ITEM,
    source: EnumProductReportSource.PARTNER,
    reporterUserId: 'user-partner-secret-id',
    reporterEmail: 'partner-secret@example.com',
    itemName: 'Greek Salad',
    note: 'Salad was left out of the bag',
    resolvedAt,
    resolvedByUserId: 'user-admin-secret-id',
    resolution: 'INTERNAL ADMIN NOTE: rider Nikos confirmed restaurant forgot the bag',
    createdAt,
  }

  it('exposes exactly the allowed restaurant fields and drops admin resolution and internal ids', () => {
    const dto = new ProductReportPartnerDto(resolvedRowWithInternalFields)

    expect(Object.keys(dto).sort()).toEqual(ALLOWED_DTO_KEYS)
    expect(dto.id).toBe('rep-partner-1')
    expect(dto.kind).toBe(EnumProductReportKind.MISSING_ITEM)
    expect(dto.itemName).toBe('Greek Salad')
    expect(dto.note).toBe('Salad was left out of the bag')
    expect(dto.createdAt).toBe(createdAt)
    expect(dto.resolved).toBe(true)
    expect(dto.resolvedAt).toBe(resolvedAt)

    // None of the internal or admin-only properties may exist on the DTO
    expect('resolution' in dto).toBe(false)
    expect('reporterUserId' in dto).toBe(false)
    expect('reporterEmail' in dto).toBe(false)
    expect('resolvedByUserId' in dto).toBe(false)
    expect('source' in dto).toBe(false)
    expect('deliveryId' in dto).toBe(false)

    // Serialized JSON sent over HTTP must never contain admin resolution text or internal ids
    const serialized = JSON.stringify(dto)
    expect(serialized).not.toContain('INTERNAL ADMIN NOTE')
    expect(serialized).not.toContain('Nikos')
    expect(serialized).not.toContain('user-partner-secret-id')
    expect(serialized).not.toContain('partner-secret@example.com')
    expect(serialized).not.toContain('user-admin-secret-id')
    expect(serialized).not.toContain('del-100')
  })

  it('sets resolved to false and resolvedAt to null when the report is still open', () => {
    const openRow: ProductReport = {
      id: 'rep-partner-2',
      textErasedAt: null,
      deliveryId: 'del-100',
      kind: EnumProductReportKind.WRONG_ITEM,
      source: EnumProductReportSource.PARTNER,
      reporterUserId: 'user-partner-1',
      itemName: null,
      note: 'Sent cola instead of water',
      resolvedAt: null,
      resolvedByUserId: null,
      resolution: null,
      createdAt,
    }

    const dto = new ProductReportPartnerDto(openRow)

    expect(Object.keys(dto).sort()).toEqual(ALLOWED_DTO_KEYS)
    expect(dto.kind).toBe(EnumProductReportKind.WRONG_ITEM)
    expect(dto.itemName).toBeNull()
    expect(dto.note).toBe('Sent cola instead of water')
    expect(dto.resolved).toBe(false)
    expect(dto.resolvedAt).toBeNull()
  })

  it('ties resolved strictly to resolvedAt being non-null', () => {
    // Even if a row somehow carried resolution text while resolvedAt is null, resolved stays false.
    const inconsistentRow: ProductReport = {
      id: 'rep-partner-3',
      textErasedAt: null,
      deliveryId: 'del-100',
      kind: EnumProductReportKind.MISSING_ITEM,
      source: EnumProductReportSource.PARTNER,
      reporterUserId: 'user-partner-1',
      itemName: 'Fries',
      note: null,
      resolvedAt: null,
      resolvedByUserId: 'admin-1',
      resolution: 'Draft note',
      createdAt,
    }

    const dto = new ProductReportPartnerDto(inconsistentRow)

    expect(dto.resolved).toBe(false)
    expect(dto.resolvedAt).toBeNull()
    expect(dto.note).toBeNull()
    expect(JSON.stringify(dto)).not.toContain('Draft note')
  })
})
