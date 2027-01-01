import { Injectable, Logger } from '@nestjs/common'
import { ConfigRepository } from '../../persistence/repositories/config.repository'
import { InstanceConfigDomainService } from './instance-config.domain.service'

@Injectable()
export class ConfigDomainService {
  private readonly logger = new Logger(ConfigDomainService.name)
  readonly instanceConfig: InstanceConfigDomainService

  constructor(private readonly configRepository: ConfigRepository, instanceConfig: InstanceConfigDomainService) {
    this.instanceConfig = instanceConfig
  }
}
