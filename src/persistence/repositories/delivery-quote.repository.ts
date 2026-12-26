import { Injectable } from '@nestjs/common'
import { DeliveryQuote, EnumHarshWeather, EnumQuoteSource, Prisma } from '@prisma/types'

import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'
import { createPaginator } from '../../rest-api/Paginator'
import { IDeliveryQuoteRepository } from 'src/domains/delivery-quote/interfaces/IDeliveryQuoteRepository'
import { DeliveryQuoteWhereArgs } from 'src/domains/delivery-quote/types/delivery-quote-where-args.type'
import { DeliveryQuoteWhereUniqueArgs } from 'src/domains/delivery-quote/types/delivery-quote-where-unique-args.type'
import { DeliveryQuoteEntity } from 'src/domains/delivery-quote/entities/delivery-quote.entity'
import { IDeliveryQuoteCreate } from 'src/domains/delivery-quote/interfaces/IDeliveryQuoteCreate'
import { Exact } from 'src/types'
@Injectable()
export class DeliveryQuoteRepository extends EntityRepository implements IDeliveryQuoteRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  async create(data: Exact<IDeliveryQuoteCreate>) {
    const deliveryQuote = await this.prisma.deliveryQuote.create({
      data: {
        ...data,
      },
    })

    return this.toDomain(deliveryQuote)
  }

  async findById(deliveryQuoteId: string, otherFilters?: DeliveryQuoteWhereArgs) {
    const deliveryQuote = await this.prisma.deliveryQuote.findUnique({
      where: {
        id: deliveryQuoteId,
        ...otherFilters,
      } as DeliveryQuoteWhereUniqueArgs,
    })

    return deliveryQuote ? this.toDomain(deliveryQuote) : null
  }

  async findByIdOrThrow(deliveryQuoteId: string, otherFilters?: DeliveryQuoteWhereArgs) {
    const deliveryQuote = await this.prisma.deliveryQuote.findUniqueOrThrow({
      where: {
        id: deliveryQuoteId,
        ...otherFilters,
      } as DeliveryQuoteWhereUniqueArgs,
    })

    return this.toDomain(deliveryQuote)
  }

  // Spec 0112: the harsh weather supplement a quote was priced with, for the order's record; null when it has none.
  async findWeatherSupplement(
    deliveryQuoteId: string
  ): Promise<{ percent: number; amount: number; weather: EnumHarshWeather } | null> {
    const quote = await this.prisma.deliveryQuote.findUnique({
      where: { id: deliveryQuoteId },
      select: { weatherPercent: true, weatherFee: true, weatherSupplement: { select: { weather: true } } },
    })
    if (!quote?.weatherSupplement) return null
    return { percent: quote.weatherPercent, amount: quote.weatherFee, weather: quote.weatherSupplement.weather }
  }

  // Spec 0112 (AC-19): what restaurants are told each quote holds for harsh weather, by quote id. A split leg's
  // supplement is in the charge for that leg, not in a price, so its quote is left out (none).
  async findWeatherFeesForRestaurant(deliveryQuoteIds: string[]): Promise<Map<string, number>> {
    if (deliveryQuoteIds.length === 0) return new Map()
    const quotes = await this.prisma.deliveryQuote.findMany({
      where: { id: { in: deliveryQuoteIds }, weatherFee: { gt: 0 }, source: { not: EnumQuoteSource.SPLIT } },
      select: { id: true, weatherFee: true },
    })
    return new Map(quotes.map((quote) => [quote.id, quote.weatherFee]))
  }

  async findManyPaginated(args: DeliveryQuoteWhereArgs, page?: number, perPage?: number) {
    const paginator = createPaginator<DeliveryQuote, Prisma.DeliveryQuoteFindManyArgs, Prisma.DeliveryQuoteDelegate>()

    const result = await paginator(
      this.prisma.deliveryQuote,
      {
        where: {
          ...args,
        },
        orderBy: { createdAt: 'desc' },
      },
      { page, perPage }
    )

    return {
      ...result,
      data: this.toDomainMany(result.data),
    }
  }

  private toDomain(data: DeliveryQuote) {
    return new DeliveryQuoteEntity(data)
  }

  private toDomainMany(data: DeliveryQuote[]) {
    return data.map((d) => this.toDomain(d))
  }
}
