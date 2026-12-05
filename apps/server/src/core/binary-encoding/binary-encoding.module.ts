import { Module } from '@nestjs/common';

import { BinaryEncodingService } from './binary-encoding.service';

@Module({
  providers: [BinaryEncodingService],
  exports: [BinaryEncodingService],
})
export class BinaryEncodingModule {}
