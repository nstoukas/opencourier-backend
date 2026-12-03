import { InternalServerError } from '../../errors'
import { REDIS_URL } from '../../constants'
import { ConfigModule, ConfigService } from '@nestjs/config'
import { RedisClient } from './models/RedisClient'
import { Redis } from 'ioredis'
import { errorSummaryForLog } from '../../utils/errorForLog'
import { boundRedisCommands } from './redis-command-bound'

export const redisClientFactory = {
  imports: [ConfigModule],
  inject: [ConfigService],
  provide: RedisClient,
  useFactory: (configService: ConfigService) => {
    const redisUrl = configService.get<string>(REDIS_URL)

    if (!redisUrl) {
      throw new InternalServerError('Unable to find a valid redis url in this environment')
    }

    const { hostname, port, password, username } = new URL(redisUrl)
    const client = new Redis({
      port: parseInt(port),
      host: hostname,
      password,
      username,
    })
    client.on('error', (error: Error) => {
      // TODO figure out how to use logger in this context

      // This happens all the time in GCP Cloud Run turns idle so we ignore it
      if (error.message.indexOf('SocketClosedUnexpectedlyError') !== -1) {
        console.warn('Redis timed out with SocketClosedUnexpectedlyError')
      } else {
        console.error('Redis connection error', errorSummaryForLog(error))
      }
    })
    // Spec 0061 (AC-2): each command gives up after REDIS_REQUEST_WAIT_MS, and fails at once while Redis is
    // known to be down. A guard that reads the cache (password reset) then refuses, as it does on any error.
    boundRedisCommands(client, 'cache')
    return client
  },
  exports: [RedisClient],
}
