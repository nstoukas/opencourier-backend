import { ClassSerializerInterceptor, ValidationPipe } from '@nestjs/common'
import { HttpAdapterHost, NestFactory, Reflector } from '@nestjs/core'
import { WinstonModule } from 'nest-winston'
import * as Sentry from '@sentry/node'
import { HttpExceptionFilter } from './filters/HttpExceptions.filter'
import { UnknownErrorsFilter } from './filters/UnknownErrors.filter'
import { AppModule } from './app.module'
import { setupLegacyDocs, setupCourierDocs, setupAdminDocs, setupPartnerDocs } from './swagger'
import { getLogger } from './services/logger'
import { NestExpressApplication } from '@nestjs/platform-express'
import { trustProxySetting } from './services/request-limit/trust-proxy'
import { SentryInterceptor } from './integrations/sentry/sentry.interceptor'
import rawBodyMiddleware from './middleware/RawBodyMiddleware'
import { ErrorLoggingInterceptor } from './middleware/ErrorLoggingInterceptor'
import { SocketIOAdapter } from './services/socketio/socketio.adapter'
import { ConfigService } from '@nestjs/config'
import { describeErrorForLog, errorForConsole, errorSummaryForLog } from './utils/errorForLog'
import { keepQuietConnections } from 'src/utils/keepQuietConnections'

const { PORT = 4000 } = process.env

async function main() {
  const logger = getLogger('Nest')
  logger.info('Starting.') // Logs to console to diagnose startup and not logger failures

  logger.info('Initialized logger.')

  // Read before anything starts (row 206 review): a TRUST_PROXY Express cannot read stops the server here, with exit
  // code 1, before it connects to the database, Redis or the queues.
  let trustProxy: string | number
  try {
    trustProxy = trustProxySetting(process.env.TRUST_PROXY)
  } catch (error) {
    // errorSummaryForLog, as every log line here (row 132): the value itself is no secret, so it is named.
    logger.error(`TRUST_PROXY "${process.env.TRUST_PROXY ?? ''}" cannot be used: ${errorSummaryForLog(error)}`)
    process.exit(1)
  }

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    cors: true,
    logger: WinstonModule.createLogger({
      instance: logger,
    }),
  })

  // Spec 0065 (row 206): believe X-Forwarded-For only from the hops TRUST_PROXY lists, so each caller is counted by their
  // own address, never by request-web's or a proxy's, and never by an address a caller made up.
  app.set('trust proxy', trustProxy)

  // Sentry
  if (process.env.SENTRY_DSN) {
    Sentry.init({
      dsn: process.env.SENTRY_DSN,
      environment: process.env.OPENCOURIER_ENV || 'local',
      debug: process.env.NODE_ENV === 'development',
    })
    logger.info('Sentry DSN provided. Sentry initialized.')
  } else {
    logger.info('Sentry DSN not provided, no initializing.')
  }

  app.useGlobalInterceptors(new ErrorLoggingInterceptor())
  // `request: false`: an error report carries the exception and its stack, never the request (body,
  // query string, cookies, headers). Customers' names, phones and addresses travel in request bodies
  // and searches, and an error tracker is a log kept by a third party (spec 0005, AC-9).
  app.useGlobalInterceptors(new SentryInterceptor({ request: false }))
  app.use(rawBodyMiddleware())

  app.useWebSocketAdapter(new SocketIOAdapter(app, app.get(ConfigService)))

  // This somehow breaks the Middleware
  //app.setGlobalPrefix('v1', { exclude: ['v0(.*)', '(.*)/v1/(.*)'] })

  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      transformOptions: {
        enableImplicitConversion: true,
      },
    })
  )

  app.useGlobalInterceptors(new ClassSerializerInterceptor(app.get(Reflector)))

  if (process.env.NODE_ENV !== 'production') {
    setupLegacyDocs(app)
    setupAdminDocs(app)
    setupCourierDocs(app)
    setupPartnerDocs(app)
  }

  const { httpAdapter } = app.get(HttpAdapterHost)
  // Row 132: UnknownErrorsFilter first, so HttpExceptionFilter (tried first, as Nest goes from the last
  // registered) keeps its errors and the catch all gets only the rest, logged without their data.
  app.useGlobalFilters(new UnknownErrorsFilter(), new HttpExceptionFilter(httpAdapter))

  keepQuietConnections(app.getHttpServer())
  await app.listen(PORT)
  logger.info(`Started server on port ${PORT}`)

  return app
}

const panicLogger = getLogger('Panic')
// Row 132: a crash is logged by its name, code and frames (describeErrorForLog), never the whole error or
// the rejected promise, which prints the error whole, data from a Prisma call included.
process
  .on('unhandledRejection', (reason) => {
    console.error(`Unhandled Rejection at Promise: ${errorForConsole(reason)}`)
    const { summary, stack } = describeErrorForLog(reason)
    panicLogger.error(`Unhandled Rejection at Promise: ${summary}`, { stack })
  })
  .on('uncaughtException', (err) => {
    console.error(`Uncaught Exception thrown: ${errorForConsole(err)}`)
    const { summary, stack } = describeErrorForLog(err)
    panicLogger.error(`Uncaught Exception thrown: ${summary}`, { stack })
    process.exit(1)
  })

module.exports = main().catch((error) => {
  console.error(`The server did not start: ${errorForConsole(error)}`)
  // Without this, connections already open keep the process alive but deaf, and nothing restarts it (scope row 303).
  process.exit(1)
})
