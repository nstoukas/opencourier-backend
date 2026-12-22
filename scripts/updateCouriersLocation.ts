import { UtcPrismaClient } from 'src/services/prisma/utc-prisma-client'

async function main() {
  const db = new UtcPrismaClient()

  // Longitude and Latitude for Volos, Greece (matching user's coordinates)
  const longitude = 22.9471954
  const latitude = 39.3597002
  const point = `POINT(${longitude} ${latitude})`

  console.log(`Relocating all couriers to coordinates: (${latitude}, ${longitude})...`)

  // Not a rider who left: their position was erased for good when they were deactivated (spec 0078, AC-11).
  const couriers = await db.courier.findMany({ where: { deactivatedAt: null }, select: { id: true } })
  
  for (const courier of couriers) {
    await db.$queryRaw`
      UPDATE "Courier"
      SET "currentLocation" = ST_GeomFromText(${point}, 4326),
          "currentLocationAt" = NOW() AT TIME ZONE 'UTC',
          "status" = 'ONLINE'
      WHERE "id" = ${courier.id}
    `
  }

  console.log(`Successfully updated ${couriers.length} couriers to ONLINE status and relocated them to Greece.`)
}

main()
  .catch((e) => {
    console.error(e)
    process.exit(1)
  })
