import { Module } from '@nestjs/common';
import { AppLogger } from './logger.service';
import { AppConfigModule } from '../app-config/app-config.module';

@Module({
  imports: [AppConfigModule],
  providers: [AppLogger],
  exports: [AppLogger],
})
export class LoggerModule {}
