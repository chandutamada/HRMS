import { BadRequestException } from '@nestjs/common';

export type SupportedImageExt = 'jpg' | 'png' | 'webp';

export interface DecodedImageResult {
  buffer: Buffer;
  extension: SupportedImageExt;
  width: number;
  height: number;
}

export interface ImageValidationOptions {
  maxBytes: number;
  minBytes?: number;
  minWidth?: number;
  minHeight?: number;
  label?: string;
}

export function detectImageExtension(buf: Buffer): SupportedImageExt | null {
  if (buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'jpg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png';
  }
  // WebP: "RIFF" .... "WEBP"
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

export function extractImageDimensions(
  buf: Buffer,
  ext: SupportedImageExt,
): { width: number; height: number } | null {
  try {
    if (ext === 'png' && buf.length >= 24) {
      return {
        width: buf.readUInt32BE(16),
        height: buf.readUInt32BE(20),
      };
    }

    if (ext === 'jpg') {
      let offset = 2;
      while (offset + 4 <= buf.length) {
        if (buf[offset] !== 0xff) {
          offset++;
          continue;
        }
        const marker = buf[offset + 1];
        // Skip padding 0xFF and standalone markers (SOI/EOI/TEM/RST0-7)
        if (marker === 0xff) {
          offset++;
          continue;
        }
        if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          offset += 2;
          continue;
        }
        const segmentLen = buf.readUInt16BE(offset + 2);
        if (segmentLen < 2 || offset + 2 + segmentLen > buf.length) break;

        // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
        if (
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf)
        ) {
          if (offset + 9 <= buf.length) {
            return {
              height: buf.readUInt16BE(offset + 5),
              width: buf.readUInt16BE(offset + 7),
            };
          }
          break;
        }
        offset += 2 + segmentLen;
      }
      return null;
    }

    if (ext === 'webp' && buf.length >= 30) {
      const chunk = buf.subarray(12, 16).toString('ascii');
      if (chunk === 'VP8 ' && buf.length >= 30) {
        return {
          width: buf.readUInt16LE(26) & 0x3fff,
          height: buf.readUInt16LE(28) & 0x3fff,
        };
      }
      if (chunk === 'VP8L' && buf.length >= 25) {
        const b0 = buf[21];
        const b1 = buf[22];
        const b2 = buf[23];
        const b3 = buf[24];
        const width = 1 + (((b1 & 0x3f) << 8) | b0);
        const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
        return { width, height };
      }
      if (chunk === 'VP8X' && buf.length >= 30) {
        const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
        return { width, height };
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function decodeBase64Image(input: string): Buffer {
  let rawBase64 = input.trim();
  const dataUriMatch = rawBase64.match(/^data:[^;]+;base64,(.+)$/s);
  if (dataUriMatch) {
    rawBase64 = dataUriMatch[1].trim();
  }
  if (!/^[A-Za-z0-9+/=\s]+$/.test(rawBase64)) {
    throw new BadRequestException('Invalid base64 image payload');
  }
  return Buffer.from(rawBase64, 'base64');
}

export function validateImageBuffer(
  buffer: Buffer,
  options: ImageValidationOptions,
): DecodedImageResult {
  const label = options.label || 'Image';

  if (!buffer || buffer.length === 0) {
    throw new BadRequestException(`${label} payload is empty`);
  }
  if (options.minBytes && buffer.length < options.minBytes) {
    throw new BadRequestException(
      `${label} is too small or invalid (minimum ${options.minBytes} bytes required).`,
    );
  }
  if (buffer.length > options.maxBytes) {
    throw new BadRequestException(
      `${label} exceeds maximum allowed size of ${Math.round(options.maxBytes / (1024 * 1024))} MB.`,
    );
  }

  const extension = detectImageExtension(buffer);
  if (!extension) {
    throw new BadRequestException(
      `Invalid ${label.toLowerCase()} format. Only JPG, PNG, and WebP images are allowed.`,
    );
  }

  const dims = extractImageDimensions(buffer, extension);
  if (!dims || dims.width <= 0 || dims.height <= 0) {
    throw new BadRequestException(`${label} is corrupt or has unreadable image dimensions.`);
  }

  if (options.minWidth && dims.width < options.minWidth) {
    throw new BadRequestException(
      `${label} resolution too low (${dims.width}x${dims.height}). Minimum ${options.minWidth}x${options.minHeight || 1} required.`,
    );
  }
  if (options.minHeight && dims.height < options.minHeight) {
    throw new BadRequestException(
      `${label} resolution too low (${dims.width}x${dims.height}). Minimum ${options.minWidth || 1}x${options.minHeight} required.`,
    );
  }

  return {
    buffer,
    extension,
    width: dims.width,
    height: dims.height,
  };
}
