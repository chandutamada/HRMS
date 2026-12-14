import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  InternalServerErrorException,
  Optional,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { GoogleAuth } from 'google-auth-library';
import { PrismaService } from '../prisma/prisma.service';
import { TrackingGateway } from '../tracking/tracking.gateway';
import {
  RecordAttendanceEventDto,
  RegisterDeviceDto,
  ReviewAttendanceEventDto,
  RequestCorrectionDto,
  ReviewCorrectionDto,
  ManualAttendanceOverrideDto,
} from './dto/attendance.dto';
import { AuthenticatedUser } from '../common/decorators/current-user.decorator';
import {
  calculateHaversineDistance,
  isWithinGeofenceRadius,
} from '../common/utils/geofence.util';
import {
  decodeBase64Image,
  validateImageBuffer,
} from '../common/utils/image-validation.util';
import { FaceRecognitionService } from '../common/services/face-recognition.service';
import {
  AttendanceStatus,
  AttendanceEventType,
  GeofenceValidationStatus,
  CorrectionStatus,
} from '@prisma/client';

@Injectable()
export class AttendanceService {
  private static readonly MAX_OVERNIGHT_SHIFT_MS = 24 * 60 * 60 * 1000;
  private static readonly PUNCH_CHALLENGE_TTL_MS = 120 * 1000;
  private static readonly MAX_TIMESTAMP_DRIFT_MS = 5 * 60 * 1000;
  private static readonly MAX_VELOCITY_LOOKBACK_MS = 60 * 60 * 1000;
  private static readonly MAX_PLAUSIBLE_SPEED_KMH = 250;
  private static readonly LIVE_LOCATION_FRESHNESS_MS = 30 * 60 * 1000;
  private static readonly LIVE_LOCATION_MAX_DRIFT_METERS = 500;
  private readonly punchChallenges = new Map<
    string,
    { userId: string; sessionId: string | null; deviceId: string | null; expiresAt: number }
  >();

  constructor(
    private prisma: PrismaService,
    @Optional() private trackingGateway?: TrackingGateway,
    @Optional() private faceRecognition?: FaceRecognitionService,
  ) {}

  static buildPunchSignaturePayload(params: {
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
  private async verifyPlayIntegrity(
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

  /**
   * Bind a device's hardware-backed public key to the authenticated user (Trust-On-First-Use).
   * Once bound, a different device cannot overwrite the binding without an HR reset.
   */
  async registerTrustedDevice(dto: RegisterDeviceDto, user: AuthenticatedUser) {
    const deviceId = dto.deviceId.trim();
    const publicKeyPem = dto.publicKeyPem.trim();

    await this.verifyPlayIntegrity(dto.integrityToken, deviceId);

    try {
      const keyObj = crypto.createPublicKey(publicKeyPem);
      if (!['ec', 'rsa', 'ed25519'].includes(keyObj.asymmetricKeyType || '')) {
        throw new Error('Unsupported key type');
      }
    } catch {
      throw new BadRequestException('Invalid device public key PEM.');
    }

    const activeDevices = await this.prisma.trustedDevice.findMany({
      where: { userId: user.id, isActive: true },
    });

    const conflicting = activeDevices.find(
      (d) => d.deviceId !== deviceId || d.publicKeyPem.trim() !== publicKeyPem,
    );
    if (conflicting) {
      throw new ForbiddenException(
        'This account is already bound to another mobile device. Contact HR to reset your device binding.',
      );
    }

    const existingSame = activeDevices.find((d) => d.deviceId === deviceId);
    if (existingSame) {
      await this.prisma.trustedDevice.update({
        where: { id: existingSame.id },
        data: {
          deviceModel: dto.deviceModel || existingSame.deviceModel,
          osVersion: dto.osVersion || existingSame.osVersion,
          lastUsedAt: new Date(),
        },
      });
      return { bound: true, deviceId, existing: true };
    }

    await this.prisma.trustedDevice.create({
      data: {
        userId: user.id,
        deviceId,
        publicKeyPem,
        deviceModel: dto.deviceModel,
        osVersion: dto.osVersion,
        isActive: true,
        lastUsedAt: new Date(),
      },
    });

    return { bound: true, deviceId, existing: false };
  }

  /**
   * Issue a short-lived single-use challenge nonce bound to user, active session, and device.
   * Persisted in MySQL so multi-worker PM2 cluster deployments validate nonces consistently.
   */
  async issuePunchChallenge(user: AuthenticatedUser, deviceId?: string) {
    const cleanDeviceId = deviceId?.trim() || null;
    if (process.env.REQUIRE_DEVICE_SIGNATURE !== 'false' && !cleanDeviceId) {
      throw new BadRequestException('deviceId is required to issue a punch challenge.');
    }

    const nowMs = Date.now();
    const expiresAtDate = new Date(nowMs + AttendanceService.PUNCH_CHALLENGE_TTL_MS);
    const nonce = crypto.randomBytes(24).toString('base64url');

    if (this.prisma.punchChallenge?.create) {
      await this.prisma.punchChallenge
        .deleteMany?.({
          where: { expiresAt: { lte: new Date(nowMs) } },
        })
        .catch(() => undefined);

      await this.prisma.punchChallenge.create({
        data: {
          nonce,
          userId: user.id,
          sessionId: user.sessionId || null,
          deviceId: cleanDeviceId,
          expiresAt: expiresAtDate,
        },
      });
    } else {
      for (const [k, entry] of this.punchChallenges.entries()) {
        if (entry.expiresAt <= nowMs) {
          this.punchChallenges.delete(k);
        }
      }
      this.punchChallenges.set(nonce, {
        userId: user.id,
        sessionId: user.sessionId || null,
        deviceId: cleanDeviceId,
        expiresAt: expiresAtDate.getTime(),
      });
    }

    return {
      nonce,
      deviceId: cleanDeviceId,
      expiresInSeconds: Math.floor(AttendanceService.PUNCH_CHALLENGE_TTL_MS / 1000),
      serverTime: new Date(nowMs).toISOString(),
    };
  }

  private async verifyPunchNonce(
    user: AuthenticatedUser,
    punchNonce?: string,
    deviceId?: string,
  ): Promise<boolean> {
    const requireNonce = process.env.REQUIRE_PUNCH_NONCE !== 'false';
    if (!punchNonce) {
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

    if (this.prisma.punchChallenge?.findUnique) {
      const dbEntry = await this.prisma.punchChallenge.findUnique({
        where: { nonce: punchNonce },
      });
      if (!dbEntry || dbEntry.usedAt) {
        throw new BadRequestException('Punch rejected: Invalid or already used punch nonce.');
      }
      const consumed = await this.prisma.punchChallenge.updateMany({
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
    } else {
      const memEntry = this.punchChallenges.get(punchNonce);
      if (!memEntry) {
        throw new BadRequestException('Punch rejected: Invalid or already used punch nonce.');
      }
      this.punchChallenges.delete(punchNonce);
      entry = {
        userId: memEntry.userId,
        sessionId: memEntry.sessionId,
        deviceId: memEntry.deviceId,
        expiresAtMs: memEntry.expiresAt,
      };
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

  private async verifyDeviceSignature(
    userId: string,
    dto: RecordAttendanceEventDto,
    selfieBuffer: Buffer | null,
    now: Date,
  ): Promise<string | null> {
    const requireDeviceSig = process.env.REQUIRE_DEVICE_SIGNATURE !== 'false';
    if (!requireDeviceSig && !dto.deviceSignature) {
      return dto.deviceId?.trim() || null;
    }

    const deviceId = dto.deviceId?.trim();
    const signatureB64 = dto.deviceSignature?.trim();
    if (!deviceId || !signatureB64) {
      throw new BadRequestException(
        'Punch rejected: Bound device ID and cryptographic signature are required.',
      );
    }
    if (!dto.punchNonce || dto.timestamp === undefined) {
      throw new BadRequestException(
        'Punch rejected: Signed punch requires challenge nonce and client timestamp.',
      );
    }

    const trustedDevice = await this.prisma.trustedDevice?.findFirst?.({
      where: { userId, deviceId, isActive: true },
    });
    if (!trustedDevice) {
      throw new ForbiddenException(
        'Punch rejected: Device is not bound to your account or has been revoked. Sign in on the official mobile app or ask HR to reset your device binding.',
      );
    }

    const selfieSha256 = selfieBuffer
      ? crypto.createHash('sha256').update(selfieBuffer).digest('hex')
      : '';
    const canonicalPayload = AttendanceService.buildPunchSignaturePayload({
      nonce: dto.punchNonce,
      eventType: dto.eventType,
      latitude: dto.latitude,
      longitude: dto.longitude,
      timestamp: Number(dto.timestamp),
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

    await this.prisma.trustedDevice
      ?.update?.({
        where: { id: trustedDevice.id },
        data: { lastUsedAt: now },
      })
      .catch(() => undefined);

    return trustedDevice.deviceId;
  }

  private normalizeIp(ip?: string): string | null {
    if (!ip) return null;
    const trimmed = ip.trim();
    if (!trimmed) return null;
    return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
  }

  private async assessLocationCorroboration(
    userId: string,
    employeeId: string,
    lat: number,
    lon: number,
    now: Date,
    isOfficeEmployee: boolean,
  ): Promise<{ corroborated: boolean; reason?: string }> {
    const candidates: Array<{ lat: number; lon: number; at: Date }> = [];

    const lastLive = await this.prisma.liveLocation?.findUnique?.({
      where: { userId },
      select: { latitude: true, longitude: true, updatedAt: true },
    });
    if (lastLive?.updatedAt) {
      candidates.push({
        lat: Number(lastLive.latitude),
        lon: Number(lastLive.longitude),
        at: new Date(lastLive.updatedAt),
      });
    }

    const lastEvent = await this.prisma.attendanceEvent?.findFirst?.({
      where: { employeeId },
      orderBy: { timestamp: 'desc' },
      select: { latitude: true, longitude: true, timestamp: true },
    });
    if (lastEvent?.timestamp) {
      candidates.push({
        lat: Number(lastEvent.latitude),
        lon: Number(lastEvent.longitude),
        at: new Date(lastEvent.timestamp),
      });
    }

    for (const prev of candidates) {
      const elapsedMs = now.getTime() - prev.at.getTime();
      if (elapsedMs > 0 && elapsedMs <= AttendanceService.MAX_VELOCITY_LOOKBACK_MS) {
        const jumpMeters = calculateHaversineDistance(prev.lat, prev.lon, lat, lon);
        const speedKmh = (jumpMeters / 1000) / (elapsedMs / 3600000);
        if (jumpMeters > 500 && speedKmh > AttendanceService.MAX_PLAUSIBLE_SPEED_KMH) {
          throw new BadRequestException(
            `Punch rejected: Impossible location jump (${Math.round(jumpMeters)}m in ${Math.round(elapsedMs / 1000)}s) / GPS velocity anomaly detected.`,
          );
        }
      }
    }

    if (isOfficeEmployee) {
      if (!lastLive?.updatedAt) {
        return { corroborated: false, reason: '[NoCorroboratingLiveLocation]' };
      }
      const liveAgeMs = now.getTime() - new Date(lastLive.updatedAt).getTime();
      if (liveAgeMs < 0 || liveAgeMs > AttendanceService.LIVE_LOCATION_FRESHNESS_MS) {
        return { corroborated: false, reason: '[StaleLiveLocation]' };
      }
      const liveDriftMeters = calculateHaversineDistance(
        Number(lastLive.latitude),
        Number(lastLive.longitude),
        lat,
        lon,
      );
      if (liveDriftMeters > AttendanceService.LIVE_LOCATION_MAX_DRIFT_METERS) {
        return {
          corroborated: false,
          reason: `[LiveLocationMismatch:${Math.round(liveDriftMeters)}m]`,
        };
      }
    }

    return { corroborated: true };
  }

  private isFieldStaff(employee?: {
    workLocationType?: string | null;
    employmentType?: string | null;
  } | null): boolean {
    return (
      employee?.workLocationType === 'OFF_SITE' ||
      employee?.employmentType === 'FIELD'
    );
  }

  private async findOpenFieldRecord(employeeId: string, now: Date) {
    const earliestCheckIn = new Date(
      now.getTime() - AttendanceService.MAX_OVERNIGHT_SHIFT_MS,
    );
    return this.prisma.attendanceRecord.findFirst({
      where: {
        employeeId,
        firstCheckIn: { not: null, gte: earliestCheckIn },
        lastCheckOut: null,
      },
      include: {
        events: {
          orderBy: { timestamp: 'desc' },
        },
      },
      orderBy: { firstCheckIn: 'desc' },
    });
  }

  /**
   * Alias for punch() required by Enterprise specification
   */
  async punch(dto: RecordAttendanceEventDto, user: AuthenticatedUser, clientIp?: string) {
    return this.recordAttendanceEvent(dto, user, clientIp);
  }

  /**
   * Primary Geofenced Attendance Event Submission (Mobile App)
   */
  async recordAttendanceEvent(
    dto: RecordAttendanceEventDto,
    user: AuthenticatedUser,
    clientIp?: string,
  ) {
    if (!user.employeeId) {
      throw new BadRequestException('User does not have an associated employee profile');
    }

    const requireNonce = process.env.REQUIRE_PUNCH_NONCE !== 'false';
    const requireDeviceSig = process.env.REQUIRE_DEVICE_SIGNATURE !== 'false';
    if ((requireNonce || requireDeviceSig) && dto.timestamp === undefined) {
      throw new BadRequestException('Punch rejected: Client timestamp is required.');
    }

    if (dto.timestamp !== undefined) {
      const driftMs = Math.abs(Date.now() - Number(dto.timestamp));
      if (!Number.isFinite(driftMs) || driftMs > AttendanceService.MAX_TIMESTAMP_DRIFT_MS) {
        throw new BadRequestException(
          'Punch rejected: Client timestamp drift exceeds allowed window.',
        );
      }
    }

    if (dto.eventType === AttendanceEventType.CHECK_IN && (!dto.photoUrl || dto.photoUrl.trim() === '')) {
      throw new BadRequestException('A selfie photo is required for punch-in verification.');
    }

    let validatedPhoto: { buffer: Buffer; extension: string } | null = null;
    if (dto.photoUrl && dto.photoUrl.trim() !== '') {
      const decodedBuffer = decodeBase64Image(dto.photoUrl);
      validatedPhoto = validateImageBuffer(decodedBuffer, {
        maxBytes: 10 * 1024 * 1024,
        minBytes: 2048,
        minWidth: 100,
        minHeight: 100,
        label: 'Attendance selfie',
      });
    }

    const now = new Date();
    const nonceVerified = await this.verifyPunchNonce(user, dto.punchNonce, dto.deviceId);
    const verifiedDeviceId = await this.verifyDeviceSignature(
      user.id,
      dto,
      validatedPhoto?.buffer ?? null,
      now,
    );
    await this.verifyPlayIntegrity(dto.integrityToken, dto.punchNonce);

    const employee = await this.prisma.employee.findUnique({
      where: { id: user.employeeId },
      include: {
        officeLocation: true,
        shift: true,
      },
    });

    if (!employee) {
      throw new NotFoundException('Employee record not found');
    }

    let office = employee.officeLocation;
    const shift = employee.shift;

    // Check all authorized company offices if no primary office or to allow multi-office punching
    const allCompanyOffices = employee.companyId
      ? await this.prisma.officeLocation.findMany({
          where: { companyId: employee.companyId },
        })
      : [];

    if (!office && allCompanyOffices.length > 0) {
      office = allCompanyOffices[0];
    }

    if (!office) {
      throw new BadRequestException('Employee does not have an assigned office location');
    }

    let officeLat = Number(office.latitude);
    let officeLon = Number(office.longitude);

    // 1. Calculate Haversine Distance against primary office
    let { isWithin, distanceMeters } = isWithinGeofenceRadius(
      dto.latitude,
      dto.longitude,
      officeLat,
      officeLon,
      office.radiusMeters,
    );

    // If outside primary office, check if employee is at ANY other registered office of this company
    if (!isWithin && allCompanyOffices.length > 1) {
      for (const altOffice of allCompanyOffices) {
        if (altOffice.id === office.id) continue;
        const altLat = Number(altOffice.latitude);
        const altLon = Number(altOffice.longitude);
        const altCheck = isWithinGeofenceRadius(
          dto.latitude,
          dto.longitude,
          altLat,
          altLon,
          altOffice.radiusMeters,
        );
        if (altCheck.isWithin) {
          office = altOffice as any;
          officeLat = altLat;
          officeLon = altLon;
          isWithin = true;
          distanceMeters = altCheck.distanceMeters;
          break;
        }
      }
    }

    // 2. Assess Validation Status & Anti-Spoofing Guards
    let validationStatus: GeofenceValidationStatus = GeofenceValidationStatus.VALID;
    const suspicionNotes: string[] = [];
    let holdForReview = false;

    // Differentiate between OFFICE and FIELD employees:
    // Field / GPS employees have workLocationType === 'OFF_SITE' or employmentType === 'FIELD'.
    // They are completely exempt from geofencing and fixed shift punch timings.
    const isFieldEmployee = this.isFieldStaff(employee as any);
    const isOfficeEmployee = !isFieldEmployee;

    if (dto.isMocked) {
      validationStatus = GeofenceValidationStatus.MOCKED_LOCATION;
      throw new BadRequestException('Punch rejected: Mock GPS location provider detected.');
    } else if (dto.accuracyMeters > 100) {
      validationStatus = GeofenceValidationStatus.INACCURATE_GPS;
      suspicionNotes.push(`High GPS inaccuracy: ${dto.accuracyMeters}m (Threshold: 100m)`);
    } else if (isOfficeEmployee) {
      // Office employees: enforce customized office geofence radius validation (as configured by HR, default 50m). Reject if outside.
      const officeRadius = Number(office.radiusMeters) > 0 ? Number(office.radiusMeters) : 50;
      if (distanceMeters > officeRadius) {
        validationStatus = GeofenceValidationStatus.OUTSIDE_GEOFENCE;
        const actionName = dto.eventType === AttendanceEventType.CHECK_IN ? 'punch in' : 'punch out';
        throw new BadRequestException(
          `Punch rejected: You are outside the strict office geofence perimeter (${Math.round(distanceMeters)}m from ${office.name}, maximum allowed radius: ${officeRadius}m). Office employees must ${actionName} from inside the office boundary.`,
        );
      }
    } else {
      // Field employees: bypass office geofence radius validation unless recently reclassified from ON_SITE -> FIELD
      validationStatus = GeofenceValidationStatus.VALID;
      const reclassApprovedAt = (employee as any).reclassificationApprovedAt;
      if (reclassApprovedAt && !isWithin) {
        const windowHours = Math.max(
          1,
          Number(process.env.FIELD_RECLASSIFICATION_REVIEW_HOURS || 24),
        );
        const ageHours = (Date.now() - new Date(reclassApprovedAt).getTime()) / (1000 * 60 * 60);
        if (ageHours >= 0 && ageHours <= windowHours) {
          holdForReview = true;
          suspicionNotes.push('[RecentFieldReclassification]');
        }
      }
    }

    const normalizedClientIp = this.normalizeIp(clientIp);
    const allowedIpsRaw = process.env.OFFICE_ALLOWED_IPS?.trim();
    if (isOfficeEmployee && allowedIpsRaw) {
      const allowedIps = allowedIpsRaw
        .split(',')
        .map((ip) => this.normalizeIp(ip))
        .filter((ip): ip is string => Boolean(ip));
      if (
        allowedIps.length > 0 &&
        (!normalizedClientIp || !allowedIps.includes(normalizedClientIp))
      ) {
        throw new BadRequestException(
          'Punch rejected: Office attendance must originate from an authorized office network.',
        );
      }
    }

    const locationCheck = await this.assessLocationCorroboration(
      user.id,
      employee.id,
      dto.latitude,
      dto.longitude,
      now,
      isOfficeEmployee,
    );
    if (!locationCheck.corroborated && locationCheck.reason) {
      if (process.env.REJECT_UNCORROBORATED_OFFICE_PUNCH !== 'false') {
        await this.prisma.auditLog
          ?.create?.({
            data: {
              companyId: employee.companyId,
              actorId: user.id,
              actorEmail: user.email,
              action: 'ATTENDANCE_PUNCH_REJECTED_UNCORROBORATED',
              entityName: 'Employee',
              entityId: employee.id,
              afterJson: JSON.stringify({
                eventType: dto.eventType,
                latitude: dto.latitude,
                longitude: dto.longitude,
                reason: locationCheck.reason,
              }),
              reason: `Rejected uncorroborated office punch: ${locationCheck.reason}`,
            },
          })
          .catch(() => undefined);

        throw new BadRequestException(
          `Punch rejected: Uncorroborated office location (${locationCheck.reason}). Ensure live location telemetry is active or submit an attendance correction request for HR approval.`,
        );
      }
      holdForReview = true;
      suspicionNotes.push(locationCheck.reason);
    }

    // 2b. Server-side face recognition against enrolled employee descriptor
    let faceMatched: boolean | null = null;
    let faceMatchScore: number | null = null;
    if (validatedPhoto) {
      if (!this.faceRecognition) {
        throw new InternalServerErrorException('Face recognition service is not initialized');
      }
      const probe = await this.faceRecognition.extractFaceDescriptor(validatedPhoto.buffer);
      const enrolledDescriptor = this.faceRecognition.parseStoredDescriptor(
        (employee as any).faceDescriptor,
      );

      if (enrolledDescriptor) {
        const comparison = this.faceRecognition.compareDescriptors(
          enrolledDescriptor,
          probe.descriptor,
        );
        faceMatchScore = comparison.distance;
        faceMatched = comparison.matched;
        if (!comparison.matched) {
          throw new ForbiddenException(
            `Punch rejected: Selfie face verification failed (does not match enrolled employee profile; distance=${comparison.distance} > ${comparison.threshold}).`,
          );
        }
      } else {
        faceMatched = false;
        holdForReview = true;
        suspicionNotes.push('[FaceNotEnrolled]');
      }
    }

    if (holdForReview) {
      validationStatus = GeofenceValidationStatus.SUSPICIOUS;
    }

    if (!nonceVerified) {
      suspicionNotes.push('[MissingNonce]');
    }
    if (normalizedClientIp) {
      suspicionNotes.push(`[ClientIP: ${normalizedClientIp}]`);
    }
    const suspiciousDetails: string | null =
      suspicionNotes.length > 0 ? suspicionNotes.join(' ') : null;
    const istDateString = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
    const today = new Date(`${istDateString}T00:00:00.000Z`);

    // 3. Find or Create AttendanceRecord for Today (or active overnight field shift on CHECK_OUT)
    let attendanceRecord = await this.prisma.attendanceRecord.findFirst({
      where: {
        employeeId: employee.id,
        date: today,
      },
    });

    if (
      dto.eventType === AttendanceEventType.CHECK_OUT &&
      isFieldEmployee &&
      !attendanceRecord?.firstCheckIn
    ) {
      const openFieldRecord = await this.findOpenFieldRecord(employee.id, now);
      if (openFieldRecord) {
        attendanceRecord = openFieldRecord;
      }
    }

    if (dto.eventType === AttendanceEventType.CHECK_OUT && !attendanceRecord?.firstCheckIn) {
      throw new BadRequestException('Cannot punch out before punching in for the day');
    }

    if (!attendanceRecord) {
      try {
        attendanceRecord = await this.prisma.attendanceRecord.create({
          data: {
            employeeId: employee.id,
            companyId: employee.companyId,
            date: today,
            status: AttendanceStatus.ABSENT,
          },
        });
      } catch (_) {
        attendanceRecord = await this.prisma.attendanceRecord.findFirst({
          where: {
            employeeId: employee.id,
            date: today,
          },
        });
      }
    }

    if (!attendanceRecord) {
      throw new BadRequestException('Unable to initialize daily attendance record');
    }

    // 4. Persist validated face photo if provided
    let photoUrlToSave: string | null = null;
    if (validatedPhoto) {
      const uploadsAttendanceDir = path.join(process.cwd(), 'uploads', 'attendance');
      if (!fs.existsSync(uploadsAttendanceDir)) {
        fs.mkdirSync(uploadsAttendanceDir, { recursive: true });
      }
      const filename = `face-${employee.id}-${Date.now()}.${validatedPhoto.extension}`;
      const filePath = path.join(uploadsAttendanceDir, filename);
      await fs.promises.writeFile(filePath, validatedPhoto.buffer);
      photoUrlToSave = `/uploads/attendance/${filename}`;
    }

    let eventRemarks = photoUrlToSave
      ? `${dto.remarks || 'Mobile Punch'} [FacePhoto: ${photoUrlToSave}]`
      : (dto.remarks || 'Mobile Punch');

    if (dto.batteryPercentage != null) {
      eventRemarks += ` [Battery: ${dto.batteryPercentage}%]`;
    }

    // Save the event in database
    const event = await this.prisma.attendanceEvent.create({
      data: {
        attendanceRecordId: attendanceRecord.id,
        employeeId: employee.id,
        officeLocationId: office.id,
        eventType: dto.eventType,
        timestamp: now,
        latitude: dto.latitude,
        longitude: dto.longitude,
        accuracyMeters: dto.accuracyMeters,
        isWithinGeofence: isWithin,
        distanceMeters,
        validationStatus,
        isMocked: dto.isMocked || false,
        suspiciousDetails,
        deviceModel: dto.deviceModel,
        osVersion: dto.osVersion,
        deviceId: verifiedDeviceId,
        ipAddress: normalizedClientIp,
        faceMatched,
        faceMatchScore,
        remarks: eventRemarks,
      },
    });

    // 4b. Update real-time live location only when punch is not flagged suspicious
    if (validationStatus !== GeofenceValidationStatus.SUSPICIOUS) {
      try {
        await this.prisma.liveLocation.upsert({
          where: { userId: user.id },
          update: {
            employeeId: employee.id,
            latitude: dto.latitude,
            longitude: dto.longitude,
            accuracy: dto.accuracyMeters,
            batteryLevel: dto.batteryPercentage != null ? Number(dto.batteryPercentage) : undefined,
            isWithinGeofence: isWithin,
            distanceToOfficeMeters: distanceMeters,
            updatedAt: now,
          },
          create: {
            employeeId: employee.id,
            userId: user.id,
            latitude: dto.latitude,
            longitude: dto.longitude,
            accuracy: dto.accuracyMeters,
            batteryLevel: dto.batteryPercentage != null ? Number(dto.batteryPercentage) : undefined,
            isWithinGeofence: isWithin,
            distanceToOfficeMeters: distanceMeters,
            updatedAt: now,
          },
        });

        if (this.trackingGateway && employee.companyId) {
          this.trackingGateway.broadcastLocationUpdate(employee.companyId, {
            employeeId: employee.id,
            employeeName: `${employee.firstName} ${employee.lastName}`,
            employeeCode: employee.employeeCode,
            latitude: dto.latitude,
            longitude: dto.longitude,
            accuracy: dto.accuracyMeters,
            isWithinGeofence: isWithin,
            distanceToOfficeMeters: distanceMeters,
            eventType: dto.eventType,
            timestamp: now.toISOString(),
          });
        }
      } catch (_) {}
    }

    // 5. Handle CHECK_IN
    if (dto.eventType === AttendanceEventType.CHECK_IN) {
      const shiftStartTimeStr = shift?.startTime || '09:00';
      const shiftEndTimeStr = shift?.endTime || '17:30';
      const istTimeFormatted = now.toLocaleTimeString('en-IN', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
      });

      if (holdForReview) {
        await this.prisma.attendanceRecord.update({
          where: { id: attendanceRecord.id },
          data: {
            remarks: `Punch held for HR review (${suspicionNotes.join(' ')})`,
          },
        });

        const heldResult = {
          success: true,
          heldForReview: true,
          eventId: event.id,
          eventType: dto.eventType,
          time: istTimeFormatted,
          officeName: office.name,
          distanceMeters,
          radiusMeters: office.radiusMeters,
          isWithinGeofence: isWithin,
          validationStatus,
          reviewReasons: suspicionNotes,
          faceMatched,
          faceMatchScore,
          batteryPercentage: dto.batteryPercentage,
          status: attendanceRecord.status,
          message:
            'Punch captured and held for HR verification. Attendance will be confirmed once HR approves the flagged check.',
          workLocationType: employee.workLocationType,
          employmentType: isFieldEmployee ? 'FIELD' : 'OFFICE',
          isOfficeEmployee,
        };

        return {
          ...heldResult,
          data: heldResult,
        };
      }

      if (attendanceRecord.firstCheckIn) {
        const prevCheckInTime = attendanceRecord.firstCheckIn.toLocaleTimeString('en-IN', {
          timeZone: 'Asia/Kolkata',
          hour: '2-digit',
          minute: '2-digit',
        });
        const isLate = isFieldEmployee ? false : attendanceRecord.isLate;
        const lateMinutes = isFieldEmployee ? 0 : attendanceRecord.lateMinutes;
        const timingStatus = isFieldEmployee ? 'FLEXIBLE' : (isLate ? 'LATE' : 'ON_TIME');
        const existingTimingMessage = isFieldEmployee
          ? `Flexible Field Hours: Checked in at ${prevCheckInTime}.`
          : isLate
            ? `Late by ${lateMinutes} mins (Shift begins at ${shiftStartTimeStr})`
            : `On Time: Checked in at ${prevCheckInTime} within shift hours (${shiftStartTimeStr} - ${shiftEndTimeStr}).`;

        return {
          success: true,
          eventType: dto.eventType,
          time: prevCheckInTime,
          officeName: office.name,
          distanceMeters,
          radiusMeters: office.radiusMeters,
          isWithinGeofence: isWithin,
          validationStatus,
          isLate,
          lateMinutes,
          timingStatus,
          timingMessage: existingTimingMessage,
          batteryPercentage: dto.batteryPercentage,
          status: attendanceRecord.status,
          message: `Already checked in today at ${prevCheckInTime}.`,
          workLocationType: employee.workLocationType,
          employmentType: isFieldEmployee ? 'FIELD' : 'OFFICE',
          isOfficeEmployee,
        };
      }

      const {
        isLate,
        lateMinutes,
        timingStatus,
        timingMessage,
        geofenceRemark,
      } = this.computeCheckInTiming(now, isFieldEmployee, shift, office.name, isWithin, distanceMeters);

      const updatedRecord = await this.prisma.attendanceRecord.update({
        where: { id: attendanceRecord.id },
        data: {
          firstCheckIn: now,
          status: AttendanceStatus.PRESENT,
          isLate,
          lateMinutes,
          remarks: `${geofenceRemark} [${timingMessage}]`,
        },
      });

      // If employmentType === 'FIELD': Record punch-in coordinates as their starting point
      if (!isOfficeEmployee) {
        try {
          const todayIso = now.toISOString().split('T')[0];
          const sessionId = `session_${user.id}_${todayIso}`;
          const session = await this.prisma.trackingSession.upsert({
            where: { id: sessionId },
            create: {
              id: sessionId,
              userId: user.id,
              employeeId: employee.id,
              companyId: employee.companyId,
              startTime: now,
              distanceKm: 0.0,
              areaName: 'Field Operations - Day Start',
              state: 'Active Duty',
              isOfficeHours: true,
            },
            update: {
              startTime: now,
              updatedAt: now,
            },
          });

          await this.prisma.routePoint.create({
            data: {
              sessionId: session.id,
              userId: user.id,
              latitude: dto.latitude,
              longitude: dto.longitude,
              accuracy: dto.accuracyMeters,
              speed: 0,
              timestamp: now,
            },
          });

          await this.prisma.checkpoint.create({
            data: {
              sessionId: session.id,
              latitude: dto.latitude,
              longitude: dto.longitude,
              arrivedAt: now,
              pointIndex: 1,
              notes: 'Field Departure / Starting Point',
            },
          });
        } catch (sessionErr) {
          console.error('Failed to record field starting point:', sessionErr);
        }
      }

      const eventResult = {
        success: true,
        heldForReview: false,
        eventId: event.id,
        eventType: dto.eventType,
        time: istTimeFormatted,
        officeName: office.name,
        distanceMeters,
        radiusMeters: office.radiusMeters,
        isWithinGeofence: isWithin,
        validationStatus,
        faceMatched,
        faceMatchScore,
        isLate,
        lateMinutes,
        timingStatus,
        timingMessage,
        batteryPercentage: dto.batteryPercentage,
        status: updatedRecord.status,
        message: isFieldEmployee
          ? `${timingMessage} (Field/GPS Punch verified)`
          : (isWithin
              ? `${timingMessage} (Geofence verified: ${office.name})`
              : `Punch recorded (${Math.round(distanceMeters)}m from ${office.name}). ${timingMessage}`),
        workLocationType: employee.workLocationType,
        employmentType: isFieldEmployee ? 'FIELD' : 'OFFICE',
        isOfficeEmployee,
      };

      return {
        ...eventResult,
        data: eventResult,
      };
    }

    // 6. Handle CHECK_OUT
    if (dto.eventType === AttendanceEventType.CHECK_OUT) {
      if (!attendanceRecord.firstCheckIn) {
        throw new BadRequestException('Cannot punch out before punching in for the day');
      }

      const officeRadius = Number(office.radiusMeters) > 0 ? Number(office.radiusMeters) : 50;
      if (isOfficeEmployee && distanceMeters > officeRadius) {
        throw new BadRequestException(
          `Punch-out rejected: You must be inside the office geofence perimeter to punch out (${Math.round(distanceMeters)}m from ${office.name}, allowed radius: ${officeRadius}m). Office employees must punch out from inside the office boundary.`,
        );
      }

      if (holdForReview) {
        const heldCheckOutResult = {
          success: true,
          heldForReview: true,
          eventId: event.id,
          eventType: dto.eventType,
          time: now.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }),
          officeName: office.name,
          distanceMeters,
          radiusMeters: office.radiusMeters,
          isWithinGeofence: isWithin,
          validationStatus,
          reviewReasons: suspicionNotes,
          batteryPercentage: dto.batteryPercentage,
          message: 'Check-out captured and held for HR verification.',
          workLocationType: employee.workLocationType,
          employmentType: isFieldEmployee ? 'FIELD' : 'OFFICE',
          isOfficeEmployee,
        };
        return {
          ...heldCheckOutResult,
          data: heldCheckOutResult,
        };
      }

      const diffMs = Math.max(0, now.getTime() - attendanceRecord.firstCheckIn.getTime());
      const totalWorkMinutes = Math.floor(diffMs / (1000 * 60));
      const hours = Math.floor(totalWorkMinutes / 60);
      const mins = totalWorkMinutes % 60;
      const totalWorkingHoursFormatted = `${hours} hrs ${mins} mins`;

      await this.prisma.attendanceRecord.update({
        where: { id: attendanceRecord.id },
        data: {
          lastCheckOut: now,
          totalWorkMinutes,
          remarks: `Total working hours: ${hours}h ${mins}m${!isWithin ? ` [Outside geofence: ${Math.round(distanceMeters)}m]` : ''}${dto.batteryPercentage != null ? ` [Battery: ${dto.batteryPercentage}%]` : ''}`,
        },
      });

      const checkOutResult = {
        success: true,
        heldForReview: false,
        eventId: event.id,
        eventType: dto.eventType,
        time: now.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }),
        officeName: office.name,
        distanceMeters,
        radiusMeters: office.radiusMeters,
        isWithinGeofence: isWithin,
        validationStatus,
        totalWorkMinutes,
        totalWorkingHoursFormatted,
        batteryPercentage: dto.batteryPercentage,
        message: `Punched Out Successfully! Today's Total Working Hours: ${totalWorkingHoursFormatted}.`,
        workLocationType: employee.workLocationType,
        employmentType: isFieldEmployee ? 'FIELD' : 'OFFICE',
        isOfficeEmployee,
      };

      return {
        ...checkOutResult,
        data: checkOutResult,
      };
    }
  }

  private computeCheckInTiming(
    now: Date,
    isFieldEmployee: boolean,
    shift: { startTime?: string; endTime?: string; gracePeriodMinutes?: number | null } | null | undefined,
    officeName: string,
    isWithin: boolean,
    distanceMeters: number,
  ) {
    const shiftStartTimeStr = shift?.startTime || '09:00';
    const shiftEndTimeStr = shift?.endTime || '17:30';
    const istTimeFormatted = now.toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
    });

    if (isFieldEmployee) {
      return {
        isLate: false,
        lateMinutes: 0,
        timingStatus: 'FLEXIBLE' as const,
        timingMessage: `Flexible Field Hours: Punched in at ${istTimeFormatted}. No fixed shift timing applied.`,
        geofenceRemark: 'Field check-in recorded (Flexible timing, GPS verified)',
      };
    }

    const istHours = Number(
      now.toLocaleTimeString('en-US', {
        timeZone: 'Asia/Kolkata',
        hour12: false,
        hour: '2-digit',
      }),
    );
    const istMinutes = Number(
      now.toLocaleTimeString('en-US', {
        timeZone: 'Asia/Kolkata',
        hour12: false,
        minute: '2-digit',
      }),
    );
    const checkInMinutesOfDay = istHours * 60 + istMinutes;

    const shiftStartMinutes = shift?.startTime
      ? parseInt(shift.startTime.split(':')[0], 10) * 60 + parseInt(shift.startTime.split(':')[1], 10)
      : 540;
    const gracePeriod = shift?.gracePeriodMinutes ?? 30;
    const lateThreshold = shiftStartMinutes + gracePeriod;

    const isLate = checkInMinutesOfDay > lateThreshold;
    const lateMinutes = isLate ? checkInMinutesOfDay - shiftStartMinutes : 0;
    const timingStatus = isLate ? ('LATE' as const) : ('ON_TIME' as const);
    const timingMessage = isLate
      ? `Late Arrival: Punched in at ${istTimeFormatted} (${lateMinutes} mins late, Shift begins at ${shiftStartTimeStr})`
      : `On Time: Punched in at ${istTimeFormatted} within shift hours (${shiftStartTimeStr} - ${shiftEndTimeStr}). Have a productive day!`;
    const geofenceRemark = isWithin
      ? isLate
        ? `Late check-in by ${lateMinutes} minutes (Grace: ${gracePeriod}m)`
        : 'On-time check-in within geofence'
      : `Check-in recorded outside 50m geofence (${Math.round(distanceMeters)}m from ${officeName})`;

    return {
      isLate,
      lateMinutes,
      timingStatus,
      timingMessage,
      geofenceRemark,
    };
  }

  /**
   * List flagged / suspicious attendance punch events awaiting HR review
   */
  async getFlaggedAttendanceEvents(user: AuthenticatedUser, companyIdQuery?: string) {
    const targetCompanyId =
      companyIdQuery ||
      user.activeCompanyId ||
      (user.isSuperAdmin ? undefined : user.companyId);

    const events = await this.prisma.attendanceEvent.findMany({
      where: {
        validationStatus: GeofenceValidationStatus.SUSPICIOUS,
        reviewedAt: null,
        ...(targetCompanyId ? { employee: { companyId: targetCompanyId } } : {}),
      },
      include: {
        employee: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            employeeCode: true,
            workLocationType: true,
            employmentType: true,
            facePhotoUrl: true,
            faceEnrolledAt: true,
            department: { select: { name: true } },
            officeLocation: { select: { name: true, radiusMeters: true } },
          },
        },
        officeLocation: {
          select: { name: true, radiusMeters: true },
        },
      },
      orderBy: { timestamp: 'desc' },
      take: 100,
    });

    return events.map((e) => {
      const hasPhoto = e.remarks?.includes('[FacePhoto: ');
      const photoUrl = hasPhoto ? e.remarks!.split('[FacePhoto: ')[1].split(']')[0] : null;
      return {
        ...e,
        latitude: Number(e.latitude),
        longitude: Number(e.longitude),
        distanceMeters: Number(e.distanceMeters),
        accuracyMeters: Number(e.accuracyMeters),
        photoUrl,
      };
    });
  }

  /**
   * Approve or reject a flagged attendance punch event (HR/Admin)
   */
  async reviewFlaggedEvent(
    eventId: string,
    dto: ReviewAttendanceEventDto,
    user: AuthenticatedUser,
  ) {
    const event = await this.prisma.attendanceEvent.findUnique({
      where: { id: eventId },
      include: {
        attendanceRecord: true,
        employee: {
          include: {
            shift: true,
            officeLocation: true,
          },
        },
        officeLocation: true,
      },
    });

    if (!event) {
      throw new NotFoundException('Attendance event not found');
    }

    if (!user.isSuperAdmin && event.employee.companyId !== user.companyId) {
      throw new ForbiddenException('Cannot review attendance event from another company');
    }

    const reviewedAt = new Date();
    const isApprove = dto.decision === 'APPROVE';

    return this.prisma.$transaction(async (tx) => {
      const updatedEvent = await tx.attendanceEvent.update({
        where: { id: event.id },
        data: {
          validationStatus: isApprove
            ? GeofenceValidationStatus.VALID
            : GeofenceValidationStatus.SUSPICIOUS,
          reviewedById: user.id,
          reviewedAt,
          reviewRemarks: dto.reviewRemarks || (isApprove ? 'Approved by HR' : 'Rejected by HR'),
        },
      });

      if (isApprove && event.attendanceRecord) {
        const rec = event.attendanceRecord;
        const isFieldEmployee = this.isFieldStaff(event.employee as any);
        const officeName =
          event.officeLocation?.name || event.employee.officeLocation?.name || 'Office';

        if (event.eventType === AttendanceEventType.CHECK_IN) {
          const timing = this.computeCheckInTiming(
            event.timestamp,
            isFieldEmployee,
            event.employee.shift,
            officeName,
            event.isWithinGeofence,
            Number(event.distanceMeters),
          );
          await tx.attendanceRecord.update({
            where: { id: rec.id },
            data: {
              status: AttendanceStatus.PRESENT,
              firstCheckIn: rec.firstCheckIn || event.timestamp,
              isLate: rec.firstCheckIn ? rec.isLate : timing.isLate,
              lateMinutes: rec.firstCheckIn ? rec.lateMinutes : timing.lateMinutes,
              remarks: `HR approved flagged punch (${dto.reviewRemarks || 'Verified'}) [${timing.timingMessage}]`,
            },
          });
        } else if (event.eventType === AttendanceEventType.CHECK_OUT && rec.firstCheckIn) {
          const diffMs = Math.max(0, event.timestamp.getTime() - rec.firstCheckIn.getTime());
          const totalWorkMinutes = Math.floor(diffMs / (1000 * 60));
          await tx.attendanceRecord.update({
            where: { id: rec.id },
            data: {
              lastCheckOut: event.timestamp,
              totalWorkMinutes,
              remarks: `HR approved flagged check-out (${dto.reviewRemarks || 'Verified'})`,
            },
          });
        }
      }

      await tx.auditLog.create({
        data: {
          companyId: event.employee.companyId,
          actorId: user.id,
          actorEmail: user.email,
          action: `ATTENDANCE_EVENT_${dto.decision}`,
          entityName: 'AttendanceEvent',
          entityId: event.id,
          afterJson: JSON.stringify({
            decision: dto.decision,
            reviewRemarks: dto.reviewRemarks,
            reviewedAt: reviewedAt.toISOString(),
          }),
          reason: dto.reviewRemarks || `HR ${dto.decision.toLowerCase()} flagged punch`,
        },
      });

      return updatedEvent;
    });
  }

  /**
   * Get Today's Attendance State for Employee App
   */
  async getTodayStatus(user: AuthenticatedUser) {
    if (!user.employeeId) {
      throw new BadRequestException('No employee profile associated');
    }

    const employee = await this.prisma.employee.findUnique({
      where: { id: user.employeeId },
      include: {
        officeLocation: true,
        shift: true,
      },
    });

    const now = new Date();
    const istDateString = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
    const today = new Date(`${istDateString}T00:00:00.000Z`);

    const isFieldEmployee = this.isFieldStaff(employee as any);

    let record = await this.prisma.attendanceRecord.findFirst({
      where: {
        employeeId: user.employeeId,
        date: today,
      },
      include: {
        events: {
          orderBy: { timestamp: 'desc' },
        },
      },
    });

    if (isFieldEmployee && !record?.firstCheckIn) {
      const openFieldRecord = await this.findOpenFieldRecord(user.employeeId, now);
      if (openFieldRecord) {
        record = openFieldRecord;
      }
    }

    return {
      date: istDateString,
      employeeName: `${employee?.firstName} ${employee?.lastName}`,
      employeeCode: employee?.employeeCode,
      workLocationType: employee?.workLocationType || 'ON_SITE',
      employmentType: isFieldEmployee ? 'FIELD' : 'OFFICE',
      isOfficeEmployee: !isFieldEmployee,
      flexibleTiming: isFieldEmployee,
      office: employee?.officeLocation
        ? {
            id: employee.officeLocation.id,
            name: employee.officeLocation.name,
            address: employee.officeLocation.address,
            latitude: Number(employee.officeLocation.latitude),
            longitude: Number(employee.officeLocation.longitude),
            radiusMeters: employee.officeLocation.radiusMeters,
          }
        : null,
      availableOffices: employee?.companyId
        ? (
            await this.prisma.officeLocation.findMany({
              where: { companyId: employee.companyId },
              select: {
                id: true,
                name: true,
                code: true,
                address: true,
                latitude: true,
                longitude: true,
                radiusMeters: true,
              },
            })
          ).map((o) => ({
            ...o,
            latitude: Number(o.latitude),
            longitude: Number(o.longitude),
          }))
        : [],
      shift: employee?.shift
        ? {
            name: employee.shift.name,
            startTime: employee.shift.startTime,
            endTime: employee.shift.endTime,
            gracePeriodMinutes: employee.shift.gracePeriodMinutes,
          }
        : null,
      isCheckedIn: !!record?.firstCheckIn,
      isCheckedOut: !!record?.lastCheckOut,
      hasCheckedIn: !!record?.firstCheckIn,
      hasCheckedOut: !!record?.lastCheckOut,
      firstCheckIn: record?.firstCheckIn || null,
      lastCheckOut: record?.lastCheckOut || null,
      status: record?.status || 'ABSENT',
      isLate: record?.isLate || false,
      lateMinutes: record?.lateMinutes || 0,
      totalWorkMinutes: record?.totalWorkMinutes || 0,
      events:
        record?.events.map((e) => {
          const hasPhoto = e.remarks?.includes('[FacePhoto: ');
          const photoUrl = hasPhoto ? e.remarks!.split('[FacePhoto: ')[1].split(']')[0] : null;
          return {
            ...e,
            latitude: Number(e.latitude),
            longitude: Number(e.longitude),
            distanceMeters: Number(e.distanceMeters),
            photoUrl,
          };
        }) || [],
    };
  }

  /**
   * Attendance History (for Employee or HR)
   */
  async getAttendanceHistory(
    user: AuthenticatedUser,
    params: {
      employeeId?: string;
      companyId?: string;
      startDate?: string;
      endDate?: string;
      page?: number;
      limit?: number;
    },
  ) {
    const isHrOrAdmin =
      user.isSuperAdmin ||
      user.roles.includes('HR_ADMIN') ||
      user.roles.includes('HR_MANAGER');

    const targetEmployeeId = isHrOrAdmin ? params.employeeId : user.employeeId;
    const targetCompanyId =
      params.companyId ||
      user.activeCompanyId ||
      (user.isSuperAdmin ? undefined : user.companyId);

    const page = params.page ? Number(params.page) : 1;
    const limit = params.limit ? Number(params.limit) : 31;
    const skip = (page - 1) * limit;

    const where: any = {};
    if (targetCompanyId) {
      where.companyId = targetCompanyId;
    }
    if (targetEmployeeId) {
      where.employeeId = targetEmployeeId;
    }

    if (params.startDate && params.endDate) {
      where.date = {
        gte: new Date(params.startDate),
        lte: new Date(params.endDate),
      };
    }

    const [total, items] = await Promise.all([
      this.prisma.attendanceRecord.count({ where }),
      this.prisma.attendanceRecord.findMany({
        where,
        include: {
          employee: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              employeeCode: true,
              department: { select: { name: true } },
              officeLocation: { select: { name: true, radiusMeters: true } },
            },
          },
          events: {
            orderBy: { timestamp: 'desc' },
          },
        },
        skip,
        take: limit,
        orderBy: { date: 'desc' },
      }),
    ]);

    return {
      items: items.map((rec) => ({
        ...rec,
        events: rec.events.map((e) => {
          const hasPhoto = e.remarks?.includes('[FacePhoto: ');
          const photoUrl = hasPhoto ? e.remarks!.split('[FacePhoto: ')[1].split(']')[0] : null;
          return {
            ...e,
            latitude: Number(e.latitude),
            longitude: Number(e.longitude),
            distanceMeters: Number(e.distanceMeters),
            photoUrl,
          };
        }),
      })),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Request Attendance Correction
   */
  async requestCorrection(dto: RequestCorrectionDto, user: AuthenticatedUser) {
    if (!user.employeeId) {
      throw new BadRequestException('Employee profile required');
    }

    const reqDate = new Date(dto.requestDate);
    reqDate.setHours(0, 0, 0, 0);

    const record = await this.prisma.attendanceRecord.findUnique({
      where: {
        employeeId_date: {
          employeeId: user.employeeId,
          date: reqDate,
        },
      },
    });

    return this.prisma.attendanceCorrectionRequest.create({
      data: {
        employeeId: user.employeeId,
        companyId: user.companyId!,
        attendanceRecordId: record?.id || null,
        requestDate: reqDate,
        requestedCheckIn: dto.requestedCheckIn ? new Date(dto.requestedCheckIn) : null,
        requestedCheckOut: dto.requestedCheckOut ? new Date(dto.requestedCheckOut) : null,
        reason: dto.reason,
        status: CorrectionStatus.PENDING,
      },
    });
  }

  /**
   * Review Attendance Correction (HR)
   */
  async reviewCorrection(id: string, dto: ReviewCorrectionDto, user: AuthenticatedUser) {
    const correction = await this.prisma.attendanceCorrectionRequest.findUnique({
      where: { id },
      include: { employee: true },
    });

    if (!correction) {
      throw new NotFoundException('Correction request not found');
    }

    if (!user.isSuperAdmin && user.companyId !== correction.companyId) {
      throw new ForbiddenException('Cannot review correction for another company');
    }

    return this.prisma.$transaction(async (tx) => {
      const updatedCorrection = await tx.attendanceCorrectionRequest.update({
        where: { id },
        data: {
          status: dto.status,
          reviewedById: user.id,
          reviewRemarks: dto.reviewRemarks,
          reviewedAt: new Date(),
        },
      });

      // If approved, update or create AttendanceRecord
      if (dto.status === CorrectionStatus.APPROVED) {
        let rec = await tx.attendanceRecord.findUnique({
          where: {
            employeeId_date: {
              employeeId: correction.employeeId,
              date: correction.requestDate,
            },
          },
        });

        if (!rec) {
          rec = await tx.attendanceRecord.create({
            data: {
              employeeId: correction.employeeId,
              companyId: correction.companyId,
              date: correction.requestDate,
              status: AttendanceStatus.PRESENT,
              firstCheckIn: correction.requestedCheckIn,
              lastCheckOut: correction.requestedCheckOut,
              isManualEntry: true,
              manualEntryBy: user.email,
              manualEntryReason: `Approved correction: ${correction.reason}`,
            },
          });
        } else {
          await tx.attendanceRecord.update({
            where: { id: rec.id },
            data: {
              status: AttendanceStatus.PRESENT,
              firstCheckIn: correction.requestedCheckIn || rec.firstCheckIn,
              lastCheckOut: correction.requestedCheckOut || rec.lastCheckOut,
              isManualEntry: true,
              manualEntryBy: user.email,
              manualEntryReason: `Approved correction: ${correction.reason}`,
            },
          });
        }
      }

      // Audit Log
      await tx.auditLog.create({
        data: {
          companyId: correction.companyId,
          actorId: user.id,
          actorEmail: user.email,
          action: `ATTENDANCE_CORRECTION_${dto.status}`,
          entityName: 'AttendanceCorrectionRequest',
          entityId: id,
          afterJson: JSON.stringify(dto),
          reason: dto.reviewRemarks || 'Attendance correction review',
        },
      });

      return updatedCorrection;
    });
  }

  /**
   * Manual Attendance Override (HR Admin)
   */
  async manualOverride(dto: ManualAttendanceOverrideDto, user: AuthenticatedUser) {
    const employee = await this.prisma.employee.findUnique({
      where: { id: dto.employeeId },
    });

    if (!employee) {
      throw new NotFoundException('Employee not found');
    }

    if (!user.isSuperAdmin && user.companyId !== employee.companyId) {
      throw new ForbiddenException('Cannot modify attendance of another company');
    }

    const targetDate = new Date(dto.date);
    targetDate.setHours(0, 0, 0, 0);

    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.attendanceRecord.findUnique({
        where: {
          employeeId_date: {
            employeeId: employee.id,
            date: targetDate,
          },
        },
      });

      const updated = await tx.attendanceRecord.upsert({
        where: {
          employeeId_date: {
            employeeId: employee.id,
            date: targetDate,
          },
        },
        update: {
          status: dto.status,
          firstCheckIn: dto.firstCheckIn ? new Date(dto.firstCheckIn) : existing?.firstCheckIn,
          lastCheckOut: dto.lastCheckOut ? new Date(dto.lastCheckOut) : existing?.lastCheckOut,
          isManualEntry: true,
          manualEntryBy: user.email,
          manualEntryReason: dto.reason,
        },
        create: {
          employeeId: employee.id,
          companyId: employee.companyId,
          date: targetDate,
          status: dto.status,
          firstCheckIn: dto.firstCheckIn ? new Date(dto.firstCheckIn) : null,
          lastCheckOut: dto.lastCheckOut ? new Date(dto.lastCheckOut) : null,
          isManualEntry: true,
          manualEntryBy: user.email,
          manualEntryReason: dto.reason,
        },
      });

      await tx.auditLog.create({
        data: {
          companyId: employee.companyId,
          actorId: user.id,
          actorEmail: user.email,
          action: 'MANUAL_ATTENDANCE_OVERRIDE',
          entityName: 'AttendanceRecord',
          entityId: updated.id,
          beforeJson: existing ? JSON.stringify(existing) : null,
          afterJson: JSON.stringify(updated),
          reason: dto.reason,
        },
      });

      return updated;
    });
  }

  /**
   * Pending Correction Requests (HR)
   */
  async getMyCorrections(user: AuthenticatedUser) {
    if (!user.employeeId) return [];
    const corrections = await this.prisma.attendanceCorrectionRequest.findMany({
      where: { employeeId: user.employeeId },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    return corrections;
  }

  async getPendingCorrections(user: AuthenticatedUser, companyIdQuery?: string) {
    const targetCompanyId = companyIdQuery || user.activeCompanyId || (user.isSuperAdmin ? undefined : user.companyId);

    const where: any = { status: CorrectionStatus.PENDING };
    if (targetCompanyId) {
      where.companyId = targetCompanyId;
    }

    return this.prisma.attendanceCorrectionRequest.findMany({
      where,
      include: {
        employee: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            employeeCode: true,
            department: { select: { name: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getInOutReport(reportDate: string, user: AuthenticatedUser, companyIdQuery?: string) {
    const targetDate = reportDate ? new Date(reportDate) : new Date();
    targetDate.setHours(0, 0, 0, 0);

    const nextDate = new Date(targetDate);
    nextDate.setDate(nextDate.getDate() + 1);

    const companyId = companyIdQuery || user.activeCompanyId || (user.isSuperAdmin ? undefined : user.companyId);

    const employees = await this.prisma.employee.findMany({
      where: companyId ? { companyId, employmentStatus: { in: ['FULL_TIME', 'PROBATION', 'CONTRACT'] } } : { employmentStatus: { in: ['FULL_TIME', 'PROBATION', 'CONTRACT'] } },
      include: {
        department: true,
        attendanceRecords: {
          where: {
            date: {
              gte: targetDate,
              lt: nextDate,
            },
          },
          include: {
            events: {
              orderBy: { timestamp: 'asc' },
              take: 2,
            },
          },
        },
      },
      orderBy: { employeeCode: 'asc' },
    });

    return employees.map((emp) => {
      const rec = emp.attendanceRecords[0];
      const checkin = rec?.firstCheckIn ? new Date(rec.firstCheckIn).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null;
      const checkout = rec?.lastCheckOut ? new Date(rec.lastCheckOut).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null;
      const hours = rec?.totalWorkMinutes ? Math.round((rec.totalWorkMinutes / 60) * 10) / 10 : 0;
      const isField = emp.workLocationType === 'OFF_SITE';

      let status = 'absent';
      if (rec) {
        if (rec.status === AttendanceStatus.PRESENT) status = 'present';
        else if (rec.status === AttendanceStatus.HALF_DAY) status = 'half_day';
        else if (rec.status === AttendanceStatus.ON_LEAVE) status = 'leave';
      }

      return {
        id: emp.id,
        name: `${emp.firstName} ${emp.lastName}`.trim(),
        employee_code: emp.employeeCode,
        department: emp.department?.name || null,
        source: isField ? 'gps' : 'biometric',
        checkin,
        checkout,
        total_hours: hours,
        location: isField ? 'Field / WFH' : 'In Office',
        status,
        is_late: rec?.isLate || false,
      };
    });
  }

  async getDailyReport(reportDate: string, user: AuthenticatedUser, companyIdQuery?: string) {
    const targetDate = reportDate ? new Date(reportDate) : new Date();
    targetDate.setHours(0, 0, 0, 0);

    const nextDate = new Date(targetDate);
    nextDate.setDate(nextDate.getDate() + 1);

    const companyId = companyIdQuery || user.activeCompanyId || (user.isSuperAdmin ? undefined : user.companyId);

    const employees = await this.prisma.employee.findMany({
      where: companyId ? { companyId, employmentStatus: { in: ['FULL_TIME', 'PROBATION', 'CONTRACT'] } } : { employmentStatus: { in: ['FULL_TIME', 'PROBATION', 'CONTRACT'] } },
      include: {
        department: true,
        designation: true,
        attendanceRecords: {
          where: {
            date: {
              gte: targetDate,
              lt: nextDate,
            },
          },
        },
      },
      orderBy: { employeeCode: 'asc' },
    });

    const dateStr = reportDate || targetDate.toISOString().split('T')[0];

    return employees.map((emp) => {
      const rec = emp.attendanceRecords[0];
      let status = 'absent';
      if (rec) {
        if (rec.status === AttendanceStatus.PRESENT) status = rec.isLate ? 'late' : 'present';
        else if (rec.status === AttendanceStatus.HALF_DAY) status = 'half_day';
        else if (rec.status === AttendanceStatus.ON_LEAVE) status = 'leave';
      }

      const hours = rec?.totalWorkMinutes ? Math.round((rec.totalWorkMinutes / 60) * 10) / 10 : 0;
      const isLate = rec?.isLate || (rec?.lateMinutes ? rec.lateMinutes > 0 : false);

      let notes = 'Absent';
      if (status === 'present') notes = isLate ? `Late by ${rec?.lateMinutes || 0} mins` : 'On Time';
      else if (status === 'late') notes = `Late by ${rec?.lateMinutes || 0} mins`;
      else if (status === 'half_day') notes = 'Half Day';
      else if (status === 'leave') notes = 'Approved Leave';

      return {
        date: dateStr,
        employee_id: emp.id,
        employee_name: `${emp.firstName} ${emp.lastName}`.trim(),
        employee_code: emp.employeeCode,
        department_name: emp.department?.name || 'General',
        designation_name: emp.designation?.title || 'Specialist',
        joining_date: emp.joiningDate ? emp.joiningDate.toISOString().split('T')[0] : '',
        status,
        first_in: rec?.firstCheckIn || null,
        last_out: rec?.lastCheckOut || null,
        total_hours: hours,
        is_late: isLate ? 'Yes' : 'No',
        late_minutes: rec?.lateMinutes || 0,
        early_exit: false,
        early_exit_minutes: 0,
        notes,
      };
    });
  }

  async getMonthlyReport(month: number, year: number, user: AuthenticatedUser, companyIdQuery?: string) {
    const start = new Date(year, month - 1, 1);
    const end = new Date(year, month, 1);
    const totalWorkingDays = 22; // Typical standard working days

    const companyId = companyIdQuery || user.activeCompanyId || (user.isSuperAdmin ? undefined : user.companyId);

    const employees = await this.prisma.employee.findMany({
      where: companyId ? { companyId, employmentStatus: { in: ['FULL_TIME', 'PROBATION', 'CONTRACT'] } } : { employmentStatus: { in: ['FULL_TIME', 'PROBATION', 'CONTRACT'] } },
      include: {
        department: true,
        designation: true,
        attendanceRecords: {
          where: {
            date: {
              gte: start,
              lt: end,
            },
          },
        },
      },
      orderBy: { employeeCode: 'asc' },
    });

    const monthNames = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December',
    ];
    const periodLabel = `${monthNames[month - 1] || 'Month'} ${year}`;

    return employees.map((emp) => {
      const recs = emp.attendanceRecords;
      const presentDays = recs.filter((r) => r.status === AttendanceStatus.PRESENT).length;
      const halfDays = recs.filter((r) => r.status === AttendanceStatus.HALF_DAY).length;
      const lateDays = recs.filter((r) => r.isLate).length;
      const absentDays = Math.max(0, totalWorkingDays - (presentDays + halfDays * 0.5));
      const percentage = Math.round(((presentDays + halfDays * 0.5) / totalWorkingDays) * 100);

      let remarks = 'Excellent Attendance';
      if (percentage < 75) remarks = 'Critical / Low Attendance';
      else if (percentage < 90) remarks = 'Average Attendance';

      return {
        period: periodLabel,
        employee_id: emp.id,
        employee_name: `${emp.firstName} ${emp.lastName}`.trim(),
        employee_code: emp.employeeCode,
        department_name: emp.department?.name || 'General',
        designation_name: emp.designation?.title || 'Specialist',
        joining_date: emp.joiningDate ? emp.joiningDate.toISOString().split('T')[0] : '',
        total_working_days: totalWorkingDays,
        present_days: presentDays,
        absent_days: absentDays,
        late_days: lateDays,
        half_days: halfDays,
        attendance_percentage: percentage,
        remarks,
      };
    });
  }

  /**
   * Automated Punch-Out Fallback after 17:30 IST
   * If an office employee verified inside the geofence forgets to punch out,
   * automatically record punch-out at 17:30 (Shift End).
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async handleAutoCheckOutAfter1730() {
    const now = new Date();
    const istTimeStr = now.toLocaleTimeString('en-US', {
      timeZone: 'Asia/Kolkata',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
    });
    const [hours, minutes] = istTimeStr.split(':').map(Number);
    const totalMinutes = (hours || 0) * 60 + (minutes || 0);
    const shiftEndMinutes = 17 * 60 + 30; // 17:30 IST

    // Run only after 17:30 IST
    if (totalMinutes < shiftEndMinutes) {
      return;
    }

    const istDateString = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
    const today = new Date(`${istDateString}T00:00:00.000Z`);

    try {
      const openOfficeRecords = await this.prisma.attendanceRecord.findMany({
        where: {
          date: today,
          firstCheckIn: { not: null },
          lastCheckOut: null,
          employee: {
            workLocationType: 'ON_SITE',
          },
        },
        include: {
          employee: {
            include: {
              officeLocation: true,
            },
          },
          events: {
            orderBy: { timestamp: 'desc' },
            take: 1,
          },
        },
      });

      for (const record of openOfficeRecords) {
        const lastEvent = record.events?.[0];
        // If employee was verified inside geofence on their check-in / last event
        const wasInGeofence = lastEvent ? lastEvent.isWithinGeofence : true;

        if (wasInGeofence && record.firstCheckIn) {
          const shiftEndTime = new Date(`${istDateString}T17:30:00.000+05:30`);
          const checkOutTime = now > shiftEndTime ? shiftEndTime : now;
          const diffMs = Math.max(0, checkOutTime.getTime() - record.firstCheckIn.getTime());
          const totalWorkMinutes = Math.floor(diffMs / (1000 * 60));

          await this.prisma.attendanceRecord.update({
            where: { id: record.id },
            data: {
              lastCheckOut: checkOutTime,
              totalWorkMinutes,
              remarks: `Auto Punch-Out at 17:30 (Shift End: verified inside geofence)`,
            },
          });

          await this.prisma.attendanceEvent.create({
            data: {
              attendanceRecordId: record.id,
              employeeId: record.employeeId,
              officeLocationId: record.employee.officeLocationId,
              eventType: AttendanceEventType.CHECK_OUT,
              timestamp: checkOutTime,
              latitude: lastEvent?.latitude || record.employee.officeLocation?.latitude || 0,
              longitude: lastEvent?.longitude || record.employee.officeLocation?.longitude || 0,
              accuracyMeters: lastEvent?.accuracyMeters || 10,
              isWithinGeofence: true,
              distanceMeters: lastEvent?.distanceMeters || 0,
              validationStatus: GeofenceValidationStatus.VALID,
              remarks: 'Auto-Checkout after 17:30 (Shift End fallback)',
            },
          });
        }
      }
    } catch (_) {}
  }
}
