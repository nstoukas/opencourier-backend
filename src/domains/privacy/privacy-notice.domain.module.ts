import { Module } from '@nestjs/common'
import { ConfigDomainModule } from 'src/domains/config/config.domain.module'
import { PrivacyNoticeService } from './privacy-notice.service'

// Spec 0078 (AC-21 to AC-24): the privacy notices. Apart from PrivacyDomainModule, so the courier, partner and public
// routes that read a notice don't import the erasers. The repositories are a global module.
@Module({
  imports: [ConfigDomainModule],
  providers: [PrivacyNoticeService],
  exports: [PrivacyNoticeService],
})
export class PrivacyNoticeDomainModule {}
