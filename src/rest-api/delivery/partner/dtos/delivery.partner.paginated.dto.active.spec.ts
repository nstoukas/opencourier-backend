import { DeliveryPartnerPaginatedDto } from './delivery.partner.paginated.dto'
import { DeliveryPartnerDto } from './delivery.partner.dto'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { LocationEntity } from 'src/domains/location/entities/location.entity'
import { EnumCountryCode, EnumDeliveryStatus } from '@prisma/types'
import { PaginationDto } from 'src/core/dtos/PaginationDto'

describe('DeliveryPartnerPaginatedDto (Spec 0017 AC-2 & Row 325)', () => {
  const dropoffLocation = new LocationEntity({
    id: 'loc-dropoff-1',
    addressLine1: '',
    addressLine2: 'Apt 4',
    city: 'Volos',
    state: 'Thessaly',
    street: 'Iasonos',
    zipCode: '38221',
    countryCode: EnumCountryCode.GR,
    stateCode: 'TH',
    houseNumber: '42',
    longitude: 22.948,
    latitude: 39.362,
    formattedAddress: 'Iasonos 42, Volos 38221',
    area: 'Centre',
    isAreaOnly: false,
    createdAt: new Date('2026-11-01T10:00:00.000Z'),
    updatedAt: new Date('2026-11-01T10:00:00.000Z'),
  } as any)

  const pickupLocation = new LocationEntity({
    id: 'loc-pickup-1',
    street: 'Dimitriados',
    houseNumber: '11',
    city: 'Volos',
    countryCode: EnumCountryCode.GR,
  } as any)

  const mockDelivery = Object.assign(
    new DeliveryEntity({
      id: 'del-123',
      status: EnumDeliveryStatus.ACCEPTED,
      pickupLocationId: 'loc-pickup-1',
      dropoffLocationId: 'loc-dropoff-1',
      dropoffName: 'Maria Papadopoulou',
      dropoffPhoneNumber: '+306912345678',
      dropoffBusinessName: 'Bookshop',
      dropoffNotes: 'Ring twice',
      dropoffSellerNotes: 'Ring twice',
      dropoffFloor: '2nd',
      dropoffDoorbell: 'Papadopoulou',
      customerErasedAt: null,
      createdAt: new Date('2026-11-01T10:00:00.000Z'),
      updatedAt: new Date('2026-11-01T10:00:00.000Z'),
    } as any),
    { pickupLocation, dropoffLocation }
  )

  const mockPagination: PaginationDto = {
    totalItems: 1,
    currentItems: 1,
    totalPages: 1,
    currentPage: 1,
    perPage: 20,
    prevPage: null,
    nextPage: null,
  }

  it('carries historyDays and maps data, dropoff in DeliveryPartnerDto shape, and pagination', () => {
    const rawData = {
      data: [mockDelivery],
      pagination: mockPagination,
    }

    const dto = new DeliveryPartnerPaginatedDto(rawData, 30)
    const singleDto = new DeliveryPartnerDto(mockDelivery, {
      courierWithSettings: null,
      pickupLocation,
      dropoffLocation,
    })

    expect(dto.historyDays).toBe(30)
    expect(dto.data).toHaveLength(1)
    expect(dto.data[0]?.id).toBe('del-123')
    expect(dto.data[0]?.dropoff).toEqual(singleDto.dropoff)
    expect(dto.data[0]?.pickup).toBeUndefined()
    expect(dto.data[0]?.courier).toBeNull()
    expect(dto.pagination).toEqual(mockPagination)
  })

  it('maps an erased customer row with empty name and phone and customerErasedAt', () => {
    const erasedAt = new Date('2026-12-20T03:00:00.000Z')
    const erasedDelivery = Object.assign(
      new DeliveryEntity({
        id: 'del-erased',
        status: EnumDeliveryStatus.DROPPED_OFF,
        dropoffLocationId: 'loc-area',
        dropoffName: '',
        dropoffPhoneNumber: '',
        dropoffBusinessName: null,
        dropoffNotes: null,
        dropoffSellerNotes: null,
        dropoffFloor: null,
        dropoffDoorbell: null,
        customerErasedAt: erasedAt,
        createdAt: new Date('2026-11-01T10:00:00.000Z'),
        updatedAt: new Date('2026-11-01T10:00:00.000Z'),
      } as any),
      {
        dropoffLocation: new LocationEntity({
          id: 'loc-area',
          city: 'Volos',
          street: null,
          houseNumber: null,
          latitude: 39.36,
          longitude: 22.95,
          isAreaOnly: true,
        } as any),
      }
    )

    const dto = new DeliveryPartnerPaginatedDto({ data: [erasedDelivery], pagination: mockPagination }, 30)

    expect(dto.data[0]?.customerErasedAt).toEqual(erasedAt)
    expect(dto.data[0]?.dropoff).toMatchObject({
      dropoffName: '',
      dropoffPhoneNumber: '',
      city: 'Volos',
      street: null,
    })
  })

  it('leaves dropoff undefined when dropoffLocation is absent', () => {
    const withoutLocation = new DeliveryEntity({
      id: 'del-no-loc',
      status: EnumDeliveryStatus.ACCEPTED,
      createdAt: new Date('2026-11-01T10:00:00.000Z'),
      updatedAt: new Date('2026-11-01T10:00:00.000Z'),
    } as any)

    const dto = new DeliveryPartnerPaginatedDto({ data: [withoutLocation], pagination: mockPagination }, 30)

    expect(dto.data[0]?.dropoff).toBeUndefined()
  })

  it('exposes historyDays with configured value (e.g. 7 or 1)', () => {
    const rawData = {
      data: [],
      pagination: undefined,
    }

    const dto7 = new DeliveryPartnerPaginatedDto(rawData, 7)
    expect(dto7.historyDays).toBe(7)

    const dto1 = new DeliveryPartnerPaginatedDto(rawData, 1)
    expect(dto1.historyDays).toBe(1)
  })
})
