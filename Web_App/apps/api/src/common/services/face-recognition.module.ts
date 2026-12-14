import { Global, Module } from '@nestjs/common';
import { FaceRecognitionService } from './face-recognition.service';

@Global()
@Module({
  providers: [FaceRecognitionService],
  exports: [FaceRecognitionService],
})
export class FaceRecognitionModule {}
