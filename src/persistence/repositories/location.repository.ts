import { Injectable } from '@nestjs/common'
import { Location, Prisma } from '@prisma/types'

import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'
import { ILocationRepository } from 'src/domains/location/interfaces/ILocationRepository'
import { LocationEntity } from 'src/domains/location/entities/location.entity'
import { LocationWhereArgs } from 'src/domains/location/types/location-where-args.type'
import { createPaginator } from 'src/rest-api/Paginator'
import { PaginatedResult } from 'src/core/models/Pagination'
import { LocationFindByAddressArgs } from 'src/domains/location/types/location-find-by-address-args.type'
import { ILocationCreate } from 'src/domains/location/interfaces/ILocationCreate'
import { Exact } from 'src/types'
import { ILocationUpdate } from 'src/domains/location/interfaces/ILocationUpdate'

// Row 166: no delivery, quote or restaurant points at the row. `none: {}` means "no row of that relation".
const NO_ORDER_OR_RESTAURANT = {
  pickupDelivery: { none: {} },
  dropoffDelivery: { none: {} },
  pickupDeliveryQuotes: { none: {} },
  dropoffDeliveryQuotes: { none: {} },
  partnerPickups: { none: {} },
} satisfies Prisma.LocationWhereInput

// `updatedAt` too: an address handed to a new quote is marked with the time (`claimForUse`).
function unusedBefore(cutoff: Date): Prisma.LocationWhereInput {
  return {
    ...NO_ORDER_OR_RESTAURANT,
    locationNotes: { none: {} },
    createdAt: { lt: cutoff },
    updatedAt: { lt: cutoff },
  }
}

// `Pick<Location, ...>`: the Location type with only these fields.
export type AreaOnlyPlace = Pick<Location, 'area' | 'city' | 'countryCode' | 'latitude' | 'longitude'>

@Injectable()
export class LocationRepository extends EntityRepository implements ILocationRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  async findById(locationId: string) {
    const location = await this.prisma.location.findUnique({
      where: {
        id: locationId,
      },
    })

    return location ? this.toDomain(location) : null
  }

  async findByIds(locationIds: string[]) {
    const locations = await this.prisma.location.findMany({
      where: {
        id: {
          in: locationIds,
        },
      },
    })

    return this.toDomainMany(locations)
  }

  async findByIdOrThrow(locationId: string) {
    const location = await this.prisma.location.findUniqueOrThrow({
      where: {
        id: locationId,
      },
    })

    return this.toDomain(location)
  }

  async findByAddress(input: LocationFindByAddressArgs) {
    // Spec 0078 (AC-2): never an erased customer's neighbourhood, or a new order would go to a point 1 km off.
    const addressQueryData: Prisma.LocationWhereInput = { isAreaOnly: false }

    if (input.street) {
      addressQueryData.street = input.street
    } else {
      // Row 331: an address with no street matches only rows with none, stored as null or as an empty text. Without
      // this the search ignored the street, and the order got another customer's street at the same point.
      // `AND` holds this pair, because the house number below may need the query's one `OR` for itself.
      addressQueryData.AND = [{ OR: [{ street: null }, { street: '' }] }]
    }
    if (input.latitude) {
      addressQueryData.latitude = input.latitude
    }
    if (input.longitude) {
      addressQueryData.longitude = input.longitude
    }
    if (input.zipCode) {
      addressQueryData.zipCode = input.zipCode
    }
    if (input.state) {
      addressQueryData.state = input.state
    }
    if (input.countryCode) {
      addressQueryData.countryCode = input.countryCode
    }
    if (input.city) {
      addressQueryData.city = input.city
    }
    // Row 279: the number is part of the address. Two doors of one street often share a point (the map knows the
    // street, not its numbers), so without this the second order got the first one's row, and its number. An address
    // with no number matches only rows with none, stored as null or as an empty text.
    if (input.houseNumber) {
      addressQueryData.houseNumber = input.houseNumber
    } else {
      addressQueryData.OR = [{ houseNumber: null }, { houseNumber: '' }]
    }

    const location = await this.prisma.location.findFirst({
      where: {
        ...addressQueryData,
      },
    })

    return location ? this.toDomain(location) : null
  }

  async findManyPaginated(
    args: LocationWhereArgs,
    page?: number,
    perPage?: number
  ): Promise<PaginatedResult<LocationEntity>> {
    const paginator = createPaginator<Location, Prisma.LocationFindManyArgs, Prisma.LocationDelegate>()

    const result = await paginator(
      this.prisma.location,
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

  async create(data: Exact<ILocationCreate>) {
    const location = await this.prisma.location.create({
      data: {
        ...data,
      },
    })

    return this.toDomain(location)
  }

  // Row 166: removes a Location row only if nothing points at it: the one a partner edit made for a point move whose
  // write never landed. The condition is part of the one DELETE, because the database would not stop a plain delete:
  // every foreign key onto Location cascades (a quote, a delivery or a note on it would go too), and a partner's
  // pickup is set to null (Fable review of row 166, major). `findOrCreate` can hand this row to a new quote for the
  // same address and pin, so "made by this edit" is not enough. Answers whether the row was removed.
  // Row 355: the row is locked first, or an order saved on it at the same moment is not seen, and is deleted with it.
  // `tx`: the transaction to delete in (spec 0078); left out, it gets one of its own, since a lock lasts as long as its
  // transaction.
  async deleteIfUnused(locationId: string, tx?: Prisma.TransactionClient): Promise<boolean> {
    if (!tx) return this.prisma.$transaction((ownTx) => this.deleteIfUnused(locationId, ownTx))
    await this.lockAddress(locationId, tx)
    const result = await tx.location.deleteMany({
      where: { id: locationId, locationNotes: { none: {} }, ...NO_ORDER_OR_RESTAURANT },
    })
    return result.count > 0
  }

  // `FOR UPDATE` locks the row until the transaction ends. Saving an order that points here needs this row too, so one
  // being saved right now finishes first, and a later one waits.
  private async lockAddress(locationId: string, tx: Prisma.TransactionClient): Promise<void> {
    await tx.$queryRaw`SELECT "id" FROM "Location" WHERE "id" = ${locationId} FOR UPDATE`
  }

  // Spec 0078 (AC-2): removes the address an erased delivery left behind, unless something else still uses it. Its
  // address notes stay (they carry their own point since spec 0053) and only stop naming the row.
  //
  // The order is a safety rule, because deleting a Location deletes every delivery, quote and note that points at it:
  // 1. Lock the row. Writing an order that points here needs this row too, so one being saved right now finishes
  //    first and is seen below, and a later one waits. Without the lock, the delete could miss an order saved at
  //    the same moment and take it along.
  // 2. Only then look whether an order or a restaurant uses it; if so, leave everything as it is.
  // 3. Detach the notes, and delete through `deleteIfUnused`, which asks the same once more.
  async removeErasedAddress(locationId: string, tx: Prisma.TransactionClient): Promise<boolean> {
    await this.lockAddress(locationId, tx)
    const unused = await tx.location.count({ where: { id: locationId, ...NO_ORDER_OR_RESTAURANT } })
    if (unused === 0) return false
    // Raw SQL on purpose: Prisma's @updatedAt would also move `updatedAt`, and the admin page reads that as "edited".
    await tx.$executeRaw`UPDATE "LocationNote" SET "locationId" = NULL WHERE "locationId" = ${locationId}`
    return this.deleteIfUnused(locationId, tx)
  }

  // Spec 0078 (AC-6): the addresses nothing uses any more, address notes included, by id after `afterId`. Only a list
  // to try: `removeUnusedAddress` locks each and asks again.
  async findUnusedIds(untouchedSince: Date, afterId: string | null, take: number): Promise<string[]> {
    const rows = await this.prisma.location.findMany({
      where: { ...unusedBefore(untouchedSince), ...(afterId ? { id: { gt: afterId } } : {}) },
      orderBy: { id: 'asc' },
      take,
      select: { id: true },
    })
    return rows.map((row) => row.id)
  }

  async countUnused(untouchedSince: Date): Promise<number> {
    return this.prisma.location.count({ where: unusedBefore(untouchedSince) })
  }

  // The locked step above, in a transaction of its own. Under the lock it first asks again whether the address is still
  // unused and untouched: one that was just handed to a new quote is left alone.
  async removeUnusedAddress(locationId: string, untouchedSince: Date): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      await this.lockAddress(locationId, tx)
      const unused = await tx.location.count({ where: { id: locationId, ...unusedBefore(untouchedSince) } })
      return unused === 0 ? false : this.removeErasedAddress(locationId, tx)
    })
  }

  // Spec 0078 (AC-6): marks a stored address as about to be used, so the nightly sweep of unused addresses leaves it
  // alone until the quote or order that asked for it is saved. Answers false when the sweep took the row a moment
  // before; the caller then makes a new one.
  async claimForUse(locationId: string): Promise<boolean> {
    const result = await this.prisma.location.updateMany({
      where: { id: locationId },
      data: { updatedAt: new Date() },
    })
    return result.count > 0
  }

  // Spec 0078 (AC-2): the row holding only a neighbourhood and its rounded point, shared by every erased delivery of
  // that neighbourhood. A range instead of `=` on the point, because a coordinate can come back from the database
  // with other last digits. Two nights running at once could each make the same row: harmless.
  async findOrCreateAreaOnly(place: AreaOnlyPlace, tx: Prisma.TransactionClient): Promise<string> {
    const existing = await tx.location.findFirst({
      where: {
        isAreaOnly: true,
        area: place.area,
        city: place.city,
        countryCode: place.countryCode,
        latitude: { gte: place.latitude - 0.001, lte: place.latitude + 0.001 },
        longitude: { gte: place.longitude - 0.001, lte: place.longitude + 0.001 },
      },
      select: { id: true },
    })
    if (existing) return existing.id
    const created = await tx.location.create({ data: { ...place, isAreaOnly: true }, select: { id: true } })
    return created.id
  }

  // Spec 0072 (AC-1): the only writer of `area`. Conditional: it writes only while the row's `area` is still null,
  // so a slower lookup on the same point (another backend process, or parallel legs) never overwrites the first
  // name. Answers whether this call wrote it.
  async setArea(locationId: string, area: string): Promise<boolean> {
    const result = await this.prisma.location.updateMany({
      where: { id: locationId, area: null },
      data: { area },
    })
    return result.count > 0
  }

  async update(locationId: string, data: Exact<ILocationUpdate>) {
    const location = await this.prisma.location.update({
      where: {
        id: locationId,
      },
      data: {
        ...data,
      },
    })

    return this.toDomain(location)
  }

  private toDomain(data: Location) {
    return new LocationEntity(data)
  }

  private toDomainMany(data: Location[]) {
    return data.map((d) => this.toDomain(d))
  }
}
