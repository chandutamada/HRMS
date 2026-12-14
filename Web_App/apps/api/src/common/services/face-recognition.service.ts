import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const sharp = require('sharp');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const tfWasm = require('@tensorflow/tfjs-backend-wasm');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const faceapi = require('@vladmandic/face-api/dist/face-api.node-wasm.js');

export interface FaceDescriptorResult {
  descriptor: number[];
  detectionScore: number;
}

export interface FaceComparisonResult {
  distance: number;
  matched: boolean;
  threshold: number;
}

/**
 * Self-hosted offline facial descriptor extraction and 1:1 face verification
 * using @vladmandic/face-api (WASM backend) and sharp for EXIF-safe image decoding.
 */
@Injectable()
export class FaceRecognitionService {
  private readonly logger = new Logger(FaceRecognitionService.name);
  private initPromise: Promise<void> | null = null;
  private initialized = false;
  private activeJobs = 0;
  private readonly waitQueue: Array<() => void> = [];

  static readonly DEFAULT_MAX_DISTANCE = 0.55;
  static readonly DESCRIPTOR_LENGTH = 128;

  private async runWithConcurrencyCap<T>(fn: () => Promise<T>): Promise<T> {
    const maxConcurrent = Math.max(1, Number(process.env.FACE_MAX_CONCURRENT_JOBS || 2));
    const maxQueued = Math.max(1, Number(process.env.FACE_MAX_QUEUED_JOBS || 10));

    if (this.activeJobs >= maxConcurrent) {
      if (this.waitQueue.length >= maxQueued) {
        throw new ServiceUnavailableException(
          'Face verification engine is currently busy. Please retry in a few seconds.',
        );
      }
      await new Promise<void>((resolve) => {
        this.waitQueue.push(resolve);
      });
    }

    this.activeJobs++;
    try {
      return await fn();
    } finally {
      this.activeJobs--;
      const next = this.waitQueue.shift();
      if (next) next();
    }
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const wasmDir = path.join(
        path.dirname(require.resolve('@tensorflow/tfjs-backend-wasm/package.json')),
        'dist',
      );
      // trailing slash is required by tfjs-backend-wasm on Windows/Linux
      tfWasm.setWasmPaths(`${wasmDir}${path.sep}`);
      await faceapi.tf.setBackend('wasm');
      await faceapi.tf.ready();

      const modelDir = path.join(
        path.dirname(require.resolve('@vladmandic/face-api/package.json')),
        'model',
      );
      await faceapi.nets.ssdMobilenetv1.loadFromDisk(modelDir);
      await faceapi.nets.faceLandmark68Net.loadFromDisk(modelDir);
      await faceapi.nets.faceRecognitionNet.loadFromDisk(modelDir);

      this.initialized = true;
      this.logger.log('Offline WASM face recognition models loaded');
    })().catch((err) => {
      this.initPromise = null;
      throw err;
    });

    return this.initPromise;
  }

  /**
   * Extract a 128-D face descriptor from a validated image buffer.
   * Rejects images containing zero faces or multiple faces.
   */
  async extractFaceDescriptor(imageBuffer: Buffer): Promise<FaceDescriptorResult> {
    return this.runWithConcurrencyCap(async () => {
      await this.ensureInitialized();

      const { data, info } = await sharp(imageBuffer)
        .rotate()
        .resize({ width: 640, height: 640, fit: 'inside', withoutEnlargement: true })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

      const tensor = faceapi.tf.tensor3d(
        new Uint8Array(data),
        [info.height, info.width, 3],
        'int32',
      );

      try {
        const minConfidence = Number(process.env.FACE_DETECTION_MIN_CONFIDENCE || 0.5);
        const detections = await faceapi
          .detectAllFaces(tensor, new faceapi.SsdMobilenetv1Options({ minConfidence }))
          .withFaceLandmarks()
          .withFaceDescriptors();

        if (!detections || detections.length === 0) {
          throw new BadRequestException(
            'No clear human face detected in the photo. Please face the camera directly in good lighting.',
          );
        }

        if (detections.length > 1) {
          throw new BadRequestException(
            'Multiple faces detected in the photo. Only the employee punching in may appear.',
          );
        }

        const det = detections[0];
        const descriptor = Array.from(det.descriptor as Float32Array).map((v) =>
          Number(v.toFixed(6)),
        );
        return {
          descriptor,
          detectionScore: Number(det.detection.score.toFixed(4)),
        };
      } finally {
        tensor.dispose();
      }
    });
  }

  /**
   * Parse a persisted JSON descriptor into a validated 128-D numeric array.
   */
  parseStoredDescriptor(raw: unknown): number[] | null {
    if (!Array.isArray(raw) || raw.length !== FaceRecognitionService.DESCRIPTOR_LENGTH) {
      return null;
    }
    const nums: number[] = [];
    for (const v of raw) {
      const n = Number(v);
      if (!Number.isFinite(n)) return null;
      nums.push(n);
    }
    return nums;
  }

  /**
   * Compare an enrolled face descriptor against a live selfie descriptor using Euclidean distance.
   */
  compareDescriptors(
    enrolled: number[],
    probe: number[],
    maxDistance = Number(
      process.env.FACE_MATCH_MAX_DISTANCE || FaceRecognitionService.DEFAULT_MAX_DISTANCE,
    ),
  ): FaceComparisonResult {
    if (
      enrolled.length !== FaceRecognitionService.DESCRIPTOR_LENGTH ||
      probe.length !== FaceRecognitionService.DESCRIPTOR_LENGTH
    ) {
      throw new BadRequestException('Invalid face descriptor dimensions');
    }

    let sumSq = 0;
    for (let i = 0; i < enrolled.length; i++) {
      const diff = enrolled[i] - probe[i];
      sumSq += diff * diff;
    }
    const distance = Number(Math.sqrt(sumSq).toFixed(4));
    return {
      distance,
      matched: distance <= maxDistance,
      threshold: maxDistance,
    };
  }
}
