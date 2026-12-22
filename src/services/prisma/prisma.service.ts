import { Injectable, OnModuleInit, INestApplication, OnModuleDestroy } from '@nestjs/common'
import { UtcPrismaClient } from './utc-prisma-client'

@Injectable()
export class PrismaService extends UtcPrismaClient implements OnModuleInit, OnModuleDestroy {
  // constructor() {
  //   super({
  //     log: [
  //       {
  //         emit: 'event',
  //         level: 'query',
  //       },
  //     ],
  //   })
  // }
  async onModuleInit(): Promise<void> {
    await this.$connect()
    await this.refuseUnlessOnUtc()
    // // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // // @ts-ignore
    // this.$on('query', (e) => {
    //   // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    //   // @ts-ignore
    //   console.log(`${e.query} ${e.params}`)
    // })
  }

  // Our address asks for UTC (UtcPrismaClient), but something between us and Postgres, such as a connection pooler, may
  // drop that. Stored times would then be read hours wrong with no error anywhere, so the server does not start.
  private async refuseUnlessOnUtc(): Promise<void> {
    const [session] = await this.$queryRaw<{ TimeZone: string }[]>`SHOW TimeZone`
    if (session?.TimeZone !== 'UTC') {
      throw new Error(`The database connection is on ${session?.TimeZone ?? 'an unknown time zone'}, not UTC`)
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect()
  }

  enableShutdownHooks(app: INestApplication): void {
    process.on('beforeExit', async () => {
      await app.close()
    })
  }
}
