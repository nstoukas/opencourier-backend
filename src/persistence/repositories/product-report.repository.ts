import { Injectable } from '@nestjs/common'
import { displayNameOf } from 'src/domains/user/admin-label'
import { EnumProductReportKind, EnumProductReportSource, Prisma, ProductReport } from '@prisma/types'
import { createPaginator } from '../../rest-api/Paginator'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'

export type ProductReportState = 'open' | 'resolved' | 'all'

// Row 268: with the reporter's display name (an admin's, null when not set).
export type ProductReportWithReporter = ProductReport & { reporterEmail: string | null; reporterName: string | null }

@Injectable()
export class ProductReportRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  async create(data: {
    deliveryId: string
    kind: EnumProductReportKind
    source: EnumProductReportSource
    reporterUserId: string
    itemName: string | null
    note: string | null
  }): Promise<ProductReport> {
    return this.prisma.productReport.create({ data })
  }

  async findById(id: string): Promise<ProductReport | null> {
    return this.prisma.productReport.findUnique({ where: { id } })
  }

  async findForDelivery(deliveryId: string): Promise<ProductReportWithReporter[]> {
    const rows = await this.prisma.productReport.findMany({ where: { deliveryId }, orderBy: { createdAt: 'desc' } })
    return this.withReporters(rows)
  }

  // Row 247: the reports one source made on a delivery, newest first, without anyone's email (the
  // restaurant's own list reads only its PARTNER reports).
  // Row 247 review: `delivery: { partnerId }` (a filter through the report's delivery relation) keeps the
  // read to that restaurant's own order in the query itself, a second lock behind the service's check. At
  // most the newest 50, so a script sending report after report cannot make the answer grow without end.
  async findForDeliveryFromSource(
    deliveryId: string,
    source: EnumProductReportSource,
    partnerId: string
  ): Promise<ProductReport[]> {
    return this.prisma.productReport.findMany({
      where: { deliveryId, source, delivery: { partnerId } },
      orderBy: { createdAt: 'desc' },
      take: 50,
    })
  }

  async findPage(state: ProductReportState, page?: number, perPage?: number) {
    const where: Prisma.ProductReportWhereInput =
      state === 'all' ? {} : { resolvedAt: state === 'open' ? null : { not: null } }
    const paginator = createPaginator<ProductReport, Prisma.ProductReportFindManyArgs, Prisma.ProductReportDelegate>()
    const result = await paginator(this.prisma.productReport, { where, orderBy: { createdAt: 'desc' } }, { page, perPage })
    return { data: await this.withReporters(result.data), pagination: result.pagination }
  }

  // Sets the resolution once. A report already resolved is left as it is (spec 0032, AC-7).
  async resolveIfOpen(id: string, resolvedByUserId: string, resolution: string | null): Promise<boolean> {
    const changed = await this.prisma.productReport.updateMany({
      where: { id, resolvedAt: null },
      data: { resolvedAt: new Date(), resolvedByUserId, resolution },
    })
    return changed.count === 1
  }

  private async withReporters(rows: ProductReport[]): Promise<ProductReportWithReporter[]> {
    const users = await this.prisma.user.findMany({
      where: { id: { in: [...new Set(rows.map((row) => row.reporterUserId))] } },
      select: { id: true, email: true, displayName: true },
    })
    const userOf = new Map(users.map((user) => [user.id, user]))
    return rows.map((row) => {
      const user = userOf.get(row.reporterUserId)
      return { ...row, reporterEmail: user?.email ?? null, reporterName: displayNameOf(user) }
    })
  }
}
