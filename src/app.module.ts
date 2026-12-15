import { BullModule } from '@nestjs/bullmq'
import { MiddlewareConsumer, Module, ModuleMetadata, NestModule, RequestMethod } from '@nestjs/common'
import { ConfigModule, ConfigService } from '@nestjs/config'
import { EventEmitterModule } from '@nestjs/event-emitter'
import { ThrottlerModule } from '@nestjs/throttler'
import { CourierStatusNoticeModule } from './services/courier-status-notice/courier-status-notice.module'
import { RequestLimitGuard } from './services/request-limit/request-limit.guard'
import { REQUEST_LIMIT_THROTTLERS } from './services/request-limit/request-limit'
import { CancellationSweepModule } from './services/cancellation/cancellation-sweep.module'
import { WaitingOrderSweepModule } from './services/waiting-order-sweep/waiting-order-sweep.module'

// General
import { REDIS_URL } from './constants'
import { InternalServerError } from './errors'
import { redisClientFactory } from './services/redis/redisClientFactory'

// Services
import { HealthModule } from './rest-api/health/health.module'
import { DeliveryCalculationModule } from './services/delivery-calculation/delivery-calculation.module'
import { EventBusModule } from './services/eventBus/eventBus.module'
import { PrismaModule } from './services/prisma/prisma.module'
import { RedisModule } from './services/redis/redis.module'
import { WebsocketModule } from './services/websocket/websocket.module'

// Guards

// Middleware
import { AuthMiddleware } from './middleware/AuthMiddleware'
import { HttpLoggerMiddleware } from './middleware/HttpLoggingMiddleware'
import { NgrokMiddleware } from './middleware/NgrokMiddleware'
import { QueryMiddleware } from './middleware/QueryMiddleware'
import { ResponseFormatMiddleware } from './middleware/ResponseFormatMiddleware'

// Integrations:
import { StorageModule } from './services/storage/storage.module'
import { TaskBusModule } from './services/taskBus/taskBus.module'

import { BullMQModule } from './integrations/bullMQ/bullMQ.module'

// REST API
import { AdminRestApiModule } from './rest-api/admin.rest-api.module'
import { CourierRestApiModule } from './rest-api/courier.rest-api.module'
import { PartnerRestApiModule } from './rest-api/partner.rest-api.module'
import { TestingRestApiModule } from './rest-api/testing.rest-api.module'
import { PublicRestApiModule } from './rest-api/public.rest-api.module'

// Domains
import { APP_GUARD } from '@nestjs/core'
import { AuthDomainModule } from './domains/auth/auth.domain.module'
import { ConfigDomainModule } from './domains/config/config.domain.module'
import { CourierSettingDomainModule } from './domains/courier-setting/courier-setting.domain.module'
import { CourierDomainModule } from './domains/courier/courier.domain.module'
import { DeliveryEventDomainModule } from './domains/delivery-event/delivery-event.domain.module'
import { DeliveryQuoteDomainModule } from './domains/delivery-quote/delivery-quote.domain.module'
import { DeliveryDomainModule } from './domains/delivery/delivery.domain.module'
import { LocationNoteDomainModule } from './domains/location-note/location-note.domain.module'
import { PartnerDomainModule } from './domains/partner/partner.domain.module'
import { PayoutDomainModule } from './domains/payout/partner.domain.module'
import { ChatDomainModule } from './domains/chat/chat.domain.module'
import { SavedCustomerDomainModule } from './domains/saved-customer/saved-customer.domain.module'
import { UserDomainModule } from './domains/user/user.domain.module'
import { AuthApiKeyGuard } from './guards/auth-api-key.guard'
import { AuthHttpGuard } from './guards/auth-http.guard'
import { AuthRefreshHttpGuard } from './guards/auth-refresh-http.guard'
import { RolesGuard } from './guards/roles.guard'
import { selectWebsocketDispatcherModule } from './services/websocket/select-websocket-dispatcher-module'
import { PersistenceModule } from './persistence/persistence.module'
import { DeliveryMatchingModule } from './services/delivery-matching/delivery-matching.module'
import { GeoCalculationModule } from './services/geo-calculation/geo-calculation.module'
import { PartnerWebhookModule } from './services/partner-webhooks/partner-webhooks.module'
import { PushNotificationModule } from './services/pushNotification/pushNotification.module'
import { PrivacyDomainModule } from './domains/privacy/privacy.domain.module'

const DOMAIN_MODULES: ModuleMetadata['imports'] = [
  AuthDomainModule,
  ConfigDomainModule,
  UserDomainModule,
  CourierDomainModule,
  CourierSettingDomainModule,
  DeliveryDomainModule,
  LocationNoteDomainModule,
  DeliveryQuoteDomainModule,
  PartnerDomainModule,
  DeliveryEventDomainModule,
  PayoutDomainModule,
  SavedCustomerDomainModule,
  // Spec 0034 (chat): imported here too so its daily retention job is scheduled at startup.
  ChatDomainModule,
  // Spec 0078: imported here so the nightly privacy job is scheduled at startup.
  PrivacyDomainModule,
]

const REST_API_MODULES: ModuleMetadata['imports'] = [
  AdminRestApiModule,
  CourierRestApiModule,
  PartnerRestApiModule,
  TestingRestApiModule,
  PublicRestApiModule,
]

// CancellationSweepModule: the minute job that completes a cancelled job's pay (spec 0015).
const INFRASTRUCTURE_MODULES: ModuleMetadata['imports'] = [
  EventBusModule,
  TaskBusModule,
  StorageModule,
  CancellationSweepModule,
  // Spec 0061: offers again an order whose timer was lost (a Redis outage), each minute.
  WaitingOrderSweepModule,
  // Spec 0066 (row 209): tells a rider's phone at once when an admin or Last call changes their status.
  CourierStatusNoticeModule,
]

const INTEGRATION_MODULES: ModuleMetadata['imports'] = [
  BullMQModule,
  // ExpoModule,
  //GcpTaskModule,
  WebsocketModule,
  DeliveryCalculationModule,
  GeoCalculationModule,
  PartnerWebhookModule,
  DeliveryMatchingModule,
  // Offer push to riders' phones (spec 0003); off unless FIREBASE_SERVICE_ACCOUNT_PATH is set.
  PushNotificationModule,
]

if (process.env.NODE_ENV === 'development') {
  // INTEGRATION_MODULES.push(GcpStorageModule)
} else {
  // INTEGRATION_MODULES.push(GcpStorageModule)
}

INTEGRATION_MODULES.push(selectWebsocketDispatcherModule(process.env.WEBSOCKET_DISPATCHER))

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
    }),
    EventEmitterModule.forRoot(),
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        const redisUrl = configService.get<string>(REDIS_URL)

        if (!redisUrl) {
          throw new InternalServerError('Unable to find a valid redis url in this environment')
        }

        const { hostname, port, password, username } = new URL(redisUrl)

        return {
          connection: {
            host: hostname,
            port: parseInt(port),
            password,
            username,
          },
        }
      },
    }),
    // Spec 0065 (row 206): two counts. `default` per user or address (RequestLimitGuard), `account` per email and
    // address on the routes marked @CountByAccount() only. Listed in this order, so the address is checked first.
    ThrottlerModule.forRoot(REQUEST_LIMIT_THROTTLERS),
    HealthModule,
    PrismaModule,
    PersistenceModule,
    RedisModule,
    ...DOMAIN_MODULES,
    ...REST_API_MODULES,
    ...INFRASTRUCTURE_MODULES,
    ...INTEGRATION_MODULES,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: RequestLimitGuard,
    },
    {
      provide: APP_GUARD,
      useClass: AuthApiKeyGuard,
    },
    {
      provide: APP_GUARD,
      useClass: AuthHttpGuard,
    },
    {
      provide: APP_GUARD,
      useClass: AuthRefreshHttpGuard,
    },
    {
      provide: APP_GUARD,
      useClass: RolesGuard,
    },
    redisClientFactory,
  ],
})

//export class AppModule {}
// Note, all of this middleware is called in sequential order when processing requests.
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    if (process.env.NODE_ENV === 'development') {
      consumer.apply(HttpLoggerMiddleware).forRoutes('*')
    }
    consumer
      .apply(ResponseFormatMiddleware)
      .forRoutes('*')
      .apply(AuthMiddleware)
      .forRoutes('*')
      .apply(QueryMiddleware)
      .forRoutes('*')
      .apply(NgrokMiddleware)
      .forRoutes({ path: '/stripe/webhooks*', method: RequestMethod.POST })
  }
}
