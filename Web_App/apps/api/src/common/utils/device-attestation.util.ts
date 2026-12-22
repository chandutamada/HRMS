import {
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { GoogleAuth } from 'google-auth-library';
import type { PrismaService } from '../../prisma/prisma.service';
import type { AuthenticatedUser } from '../decorators/current-user.decorator';

export const MAX_ATTESTATION_TIMESTAMP_DRIFT_MS = 2 * 60 * 1000;

export interface ChallengeCacheEntry {
  userId: string;
  sessionId: string | null;
  deviceId: string | null;
  expiresAt: number;
}

export function buildSignedActionPayload(params: {
  nonce: string;
  eventType: string;
  latitude: number;
  longitude: number;
  timestamp: number;
  selfieSha256?: string;
}): string {
  const latStr = Number(params.latitude).toFixed(6);
  const lonStr = Number(params.longitude).toFixed(6);
  return `${params.nonce}|${params.eventType}|${latStr}|${lonStr}|${params.timestamp}|${params.selfieSha256 || ''}`;
}

/**
 * Google Play Integrity API attestation check.
 * Enforced by default unless REQUIRE_PLAY_INTEGRITY === 'false'.
 */
export async function verifyPlayIntegrityToken(
  integrityToken?: string,
  expectedBinding?: string,
): Promise<void> {
  if (process.env.REQUIRE_PLAY_INTEGRITY === 'false') {
    return;
  }

  const token = integrityToken?.trim();
  if (!token) {
    throw new ForbiddenException(
      'App attestation rejected: Google Play Integrity token is required.',
    );
  }

  const packageName = process.env.ANDROID_PACKAGE_NAME?.trim() || 'com.hrms.mobile.mobile';
  try {
    const auth = new GoogleAuth({
      scopes: ['https://www.googleapis.com/auth/playintegrity'],
    });
    const client = await auth.getClient();
    const accessTokenRes = await client.getAccessToken();
    const accessToken =
      typeof accessTokenRes === 'string' ? accessTokenRes : accessTokenRes?.token;
    if (!accessToken) {
      throw new Error('Failed to acquire Google Play Integrity access token');
    }

    const resp = await fetch(
      `https://playintegrity.googleapis.com/v1/${encodeURIComponent(packageName)}:decodeIntegrityToken`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ integrity_token: token }),
      },
    );
    if (!resp.ok) {
      throw new Error(`Play Integrity HTTP ${resp.status}`);
    }

    const body: any = await resp.json();
    const payload = body?.tokenPayloadExternal;
    const appVerdict = payload?.appIntegrity?.appRecognitionVerdict;
    const deviceVerdicts: string[] = payload?.deviceIntegrity?.deviceRecognitionVerdict || [];
    const pkg = payload?.requestDetails?.requestPackageName;
    const reqNonce = payload?.requestDetails?.nonce;

    if (pkg !== packageName || appVerdict !== 'PLAY_RECOGNIZED') {
      throw new ForbiddenException(
        'App attestation failed: Request did not originate from an official Play-recognized build.',
      );
    }
    if (
      !deviceVerdicts.includes('MEETS_DEVICE_INTEGRITY') &&
      !deviceVerdicts.includes('MEETS_STRONG_INTEGRITY')
    ) {
      throw new ForbiddenException(
        'App attestation failed: Device failed Play Integrity checks.',
      );
    }
    if (expectedBinding && reqNonce !== expectedBinding) {
      throw new ForbiddenException(
        'App attestation failed: Integrity token nonce mismatch.',
      );
    }
  } catch (err) {
    if (err instanceof ForbiddenException) throw err;
    throw new ForbiddenException(
      'App attestation verification failed or Play Integrity credentials are misconfigured.',
    );
  }
}

export async function consumeChallengeNonce(
  prisma: PrismaService,
  memCache: Map<string, ChallengeCacheEntry> | null,
  user: AuthenticatedUser,
  challengeNonce?: string,
  deviceId?: string,
): Promise<boolean> {
  const requireNonce = process.env.REQUIRE_PUNCH_NONCE !== 'false';
  if (!challengeNonce) {
    if (requireNonce) {
      throw new BadRequestException('Punch rejected: Missing punch challenge nonce.');
    }
    return false;
  }

  let entry: {
    userId: string;
    sessionId: string | null;
    deviceId: string | null;
    expiresAtMs: number;
  } | null = null;

  if (prisma.punchChallenge?.findUnique) {
    const dbEntry = await prisma.punchChallenge.findUnique({
      where: { nonce: challengeNonce },
    });
    if (!dbEntry || dbEntry.usedAt) {
      throw new BadRequestException('Punch rejected: Invalid or already used punch nonce.');
    }
    const consumed = await prisma.punchChallenge.updateMany({
      where: { id: dbEntry.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    if (consumed.count !== 1) {
      throw new BadRequestException('Punch rejected: Invalid or already used punch nonce.');
    }
    entry = {
      userId: dbEntry.userId,
      sessionId: dbEntry.sessionId,
      deviceId: dbEntry.deviceId,
      expiresAtMs: new Date(dbEntry.expiresAt).getTime(),
    };
  } else if (memCache) {
    const memEntry = memCache.get(challengeNonce);
    if (!memEntry) {
      throw new BadRequestException('Punch rejected: Invalid or already used punch nonce.');
    }
    memCache.delete(challengeNonce);
    entry = {
      userId: memEntry.userId,
      sessionId: memEntry.sessionId,
      deviceId: memEntry.deviceId,
      expiresAtMs: memEntry.expiresAt,
    };
  } else {
    throw new BadRequestException('Punch rejected: Challenge store unavailable.');
  }

  if (entry.userId !== user.id) {
    throw new BadRequestException('Punch rejected: Punch nonce does not belong to this user.');
  }
  if ((entry.sessionId || user.sessionId) && entry.sessionId !== (user.sessionId || null)) {
    throw new BadRequestException(
      'Punch rejected: Punch nonce does not belong to the active session.',
    );
  }
  const cleanDeviceId = deviceId?.trim() || null;
  if (entry.deviceId && entry.deviceId !== cleanDeviceId) {
    throw new BadRequestException('Punch rejected: Punch nonce does not belong to this device.');
  }
  if (entry.expiresAtMs < Date.now()) {
    throw new BadRequestException('Punch rejected: Punch challenge expired. Please try again.');
  }
  return true;
}

export async function verifySignedDeviceProof(
  prisma: PrismaService,
  userId: string,
  params: {
    deviceId?: string;
    deviceSignature?: string;
    punchNonce?: string;
    timestamp?: number;
    eventType: string;
    latitude: number;
    longitude: number;
  },
  photoBuffer: Buffer | null,
  now: Date,
): Promise<string | null> {
  const requireDeviceSig = process.env.REQUIRE_DEVICE_SIGNATURE !== 'false';
  if (!requireDeviceSig && !params.deviceSignature) {
    return params.deviceId?.trim() || null;
  }

  const deviceId = params.deviceId?.trim();
  const signatureB64 = params.deviceSignature?.trim();
  if (!deviceId || !signatureB64) {
    throw new BadRequestException(
      'Punch rejected: Bound device ID and cryptographic signature are required.',
    );
  }
  if (!params.punchNonce || params.timestamp === undefined) {
    throw new BadRequestException(
      'Punch rejected: Signed request requires challenge nonce and client timestamp.',
    );
  }

  const trustedDevice = await prisma.trustedDevice?.findFirst?.({
    where: { userId, deviceId, isActive: true },
  });
  if (!trustedDevice) {
    throw new ForbiddenException(
      'Punch rejected: Device is not bound to your account or has been revoked. Sign in on the official mobile app or ask HR to reset your device binding.',
    );
  }

  const selfieSha256 = photoBuffer
    ? crypto.createHash('sha256').update(photoBuffer).digest('hex')
    : '';
  const canonicalPayload = buildSignedActionPayload({
    nonce: params.punchNonce,
    eventType: params.eventType,
    latitude: params.latitude,
    longitude: params.longitude,
    timestamp: Number(params.timestamp),
    selfieSha256,
  });

  let verified = false;
  try {
    verified = crypto.verify(
      'sha256',
      Buffer.from(canonicalPayload, 'utf8'),
      trustedDevice.publicKeyPem,
      Buffer.from(signatureB64, 'base64'),
    );
  } catch {
    verified = false;
  }

  if (!verified) {
    throw new ForbiddenException('Punch rejected: Invalid device cryptographic signature.');
  }

  await prisma.trustedDevice
    ?.update?.({
      where: { id: trustedDevice.id },
      data: { lastUsedAt: now },
    })
    .catch(() => undefined);

  return trustedDevice.deviceId;
}
