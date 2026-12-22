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
    // A failure here stops the start: src/main.ts ends the process.
    await this.refuseUnlessOnUtc()
    // // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // // @ts-ignore
    // this.$on('query', (e) => {
    //   // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    //   // @ts-ignore
    //   console.log(`${e.query} ${e.params}`)
    // })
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
