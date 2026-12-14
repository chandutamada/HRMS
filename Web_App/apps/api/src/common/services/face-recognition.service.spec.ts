import { BadRequestException } from '@nestjs/common';
import { FaceRecognitionService } from './face-recognition.service';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const sharp = require('sharp');

describe('FaceRecognitionService', () => {
  it('rejects a blank image with no detectable human face', async () => {
    const svc = new FaceRecognitionService();
    const blankPng = await sharp({
      create: {
        width: 160,
        height: 160,
        channels: 3,
        background: { r: 120, g: 120, b: 120 },
      },
    })
      .png()
      .toBuffer();

    await expect(svc.extractFaceDescriptor(blankPng)).rejects.toThrow(BadRequestException);
  });

  it('compares 128-D descriptors accurately', () => {
    const svc = new FaceRecognitionService();
    const a = new Array(128).fill(0.1);
    const close = new Array(128).fill(0.11);
    const far = new Array(128).fill(0.8);

    const matchRes = svc.compareDescriptors(a, close);
    expect(matchRes.matched).toBe(true);
    expect(matchRes.distance).toBeLessThan(matchRes.threshold);

    const mismatchRes = svc.compareDescriptors(a, far);
    expect(mismatchRes.matched).toBe(false);
    expect(mismatchRes.distance).toBeGreaterThan(mismatchRes.threshold);
  });
});
