import { BadRequestException } from '@nestjs/common';
import * as crypto from 'crypto';
import * as fs from 'fs';
import { AttendanceEventType, AttendanceStatus, GeofenceValidationStatus } from '@prisma/client';
import { AttendanceService } from './attendance.service';
import { AuthenticatedUser } from '../common/decorators/current-user.decorator';
import { FaceRecognitionService } from '../common/services/face-recognition.service';

function createValidSelfieDataUri(width = 120, height = 120, size = 2500): string {
  const buf = Buffer.alloc(size, 0);
  Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]).copy(buf, 0);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return `data:image/png;base64,${buf.toString('base64')}`;
}

function createSignedDeviceContext() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const deviceId = 'android-test-device-1';
  return {
    deviceId,
    publicKeyPem,
    signPunch(params: {
      nonce: string;
      eventType: string;
      latitude: number;
      longitude: number;
      timestamp: number;
      photoUrl?: string;
    }): string {
      let selfieSha256 = '';
      if (params.photoUrl) {
        const rawB64 = params.photoUrl.replace(/^data:[^;]+;base64,/, '').trim();
        selfieSha256 = crypto
          .createHash('sha256')
          .update(Buffer.from(rawB64, 'base64'))
          .digest('hex');
      }
      const payload = AttendanceService.buildPunchSignaturePayload({
        ...params,
        selfieSha256,
      });
      return crypto.sign('sha256', Buffer.from(payload, 'utf8'), privateKey).toString('base64');
    },
  };
}

function createFaceRecognitionMock(matched = true) {
  const realCompare = new FaceRecognitionService();
  const enrolledDescriptor = new Array(128).fill(0.1);
  const probeDescriptor = matched ? new Array(128).fill(0.1) : new Array(128).fill(0.9);
  return {
    enrolledDescriptor,
    service: {
      extractFaceDescriptor: jest.fn().mockResolvedValue({
        descriptor: probeDescriptor,
        detectionScore: 0.99,
      }),
      parseStoredDescriptor: jest.fn((raw: unknown) => realCompare.parseStoredDescriptor(raw)),
      compareDescriptors: jest.fn((a: number[], b: number[]) =>
        realCompare.compareDescriptors(a, b),
      ),
    } as unknown as FaceRecognitionService,
  };
}

describe('AttendanceService - Flexible Field Staff Timing & Security Controls', () => {
  const baseUser: AuthenticatedUser = {
    id: 'user-1',
    email: 'emp@company.com',
    isSuperAdmin: false,
    companyId: 'comp-1',
    employeeId: 'emp-1',
    roles: ['EMPLOYEE'],
    permissions: [],
    sessionId: 'sess-1',
  };

  const office = {
    id: 'office-1',
    name: 'HQ Office',
    latitude: 13.049835,
    longitude: 77.620242,
    radiusMeters: 50,
  };

  const shift = {
    id: 'shift-1',
    name: 'General Day',
    startTime: '09:00',
    endTime: '17:30',
    gracePeriodMinutes: 30,
  };

  function createPrismaMock(
    employeeOverride: Record<string, any> = {},
    trustedDeviceOverride: any = null,
  ) {
    const faceDescriptor = new Array(128).fill(0.1);
    const prisma: any = {
      employee: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'emp-1',
          companyId: 'comp-1',
          firstName: 'Ravi',
          lastName: 'Kumar',
          employeeCode: 'FLD001',
          workLocationType: 'OFF_SITE',
          employmentType: 'FIELD',
          faceDescriptor,
          officeLocation: office,
          shift,
          ...employeeOverride,
        }),
      },
      trustedDevice: {
        findMany: jest.fn().mockResolvedValue(trustedDeviceOverride ? [trustedDeviceOverride] : []),
        findFirst: jest.fn().mockResolvedValue(trustedDeviceOverride),
        create: jest.fn().mockResolvedValue(trustedDeviceOverride),
        update: jest.fn().mockResolvedValue(trustedDeviceOverride),
      },
      officeLocation: {
        findMany: jest.fn().mockResolvedValue([office]),
      },
      attendanceRecord: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(async ({ data }) => ({
          id: 'att-1',
          ...data,
          firstCheckIn: null,
          lastCheckOut: null,
          isLate: false,
          lateMinutes: 0,
        })),
        update: jest.fn().mockImplementation(async ({ where, data }) => ({
          id: where.id,
          ...data,
        })),
      },
      attendanceEvent: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'evt-1' }),
      },
      liveLocation: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockResolvedValue({ id: 'live-1' }),
      },
      trackingSession: {
        upsert: jest.fn().mockResolvedValue({ id: 'sess-1' }),
      },
      routePoint: {
        create: jest.fn().mockResolvedValue({ id: 'rp-1' }),
      },
      checkpoint: {
        create: jest.fn().mockResolvedValue({ id: 'cp-1' }),
      },
    };
    return prisma;
  }

  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv, REQUIRE_PLAY_INTEGRITY: 'false' };
    jest.spyOn(fs.promises, 'writeFile').mockResolvedValue(undefined);
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('allows field staff to punch in at any hour without being marked late', async () => {
    // 14:30 IST = 09:00 UTC (well past 09:00 + 30m grace period)
    jest.useFakeTimers().setSystemTime(new Date('2026-12-11T09:00:00.000Z'));

    const dev = createSignedDeviceContext();
    const { service: faceMock } = createFaceRecognitionMock(true);
    const prisma = createPrismaMock(
      { workLocationType: 'OFF_SITE', employmentType: 'FIELD' },
      { id: 'td-1', userId: baseUser.id, deviceId: dev.deviceId, publicKeyPem: dev.publicKeyPem, isActive: true },
    );
    const service = new AttendanceService(prisma, undefined, faceMock);
    const challenge = await service.issuePunchChallenge(baseUser, dev.deviceId);
    const photoUrl = createValidSelfieDataUri();
    const ts = Date.now();

    const res: any = await service.recordAttendanceEvent(
      {
        eventType: AttendanceEventType.CHECK_IN,
        latitude: 13.2, // far from HQ geofence
        longitude: 77.8,
        accuracyMeters: 12,
        isMocked: false,
        punchNonce: challenge.nonce,
        timestamp: ts,
        deviceId: dev.deviceId,
        deviceSignature: dev.signPunch({
          nonce: challenge.nonce,
          eventType: AttendanceEventType.CHECK_IN,
          latitude: 13.2,
          longitude: 77.8,
          timestamp: ts,
          photoUrl,
        }),
        photoUrl,
      },
      baseUser,
    );

    expect(res.success).toBe(true);
    expect(res.isLate).toBe(false);
    expect(res.lateMinutes).toBe(0);
    expect(res.timingStatus).toBe('FLEXIBLE');
    expect(res.employmentType).toBe('FIELD');
    expect(prisma.attendanceRecord.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: AttendanceStatus.PRESENT,
          isLate: false,
          lateMinutes: 0,
        }),
      }),
    );
  });

  it('keeps strict shift late calculation and geofence enforcement for office staff', async () => {
    // 14:30 IST = 09:00 UTC (330 mins after 09:00 shift start)
    jest.useFakeTimers().setSystemTime(new Date('2026-12-11T09:00:00.000Z'));

    const dev = createSignedDeviceContext();
    const { service: faceMock } = createFaceRecognitionMock(true);
    const prisma = createPrismaMock(
      { workLocationType: 'ON_SITE', employmentType: 'OFFICE' },
      { id: 'td-1', userId: baseUser.id, deviceId: dev.deviceId, publicKeyPem: dev.publicKeyPem, isActive: true },
    );
    prisma.liveLocation.findUnique.mockResolvedValue({
      latitude: office.latitude,
      longitude: office.longitude,
      updatedAt: new Date(Date.now() - 60 * 1000),
    });
    const service = new AttendanceService(prisma, undefined, faceMock);
    const photoUrl = createValidSelfieDataUri();

    // Outside geofence still rejected for office staff
    const ch1 = await service.issuePunchChallenge(baseUser, dev.deviceId);
    const ts1 = Date.now();
    await expect(
      service.recordAttendanceEvent(
        {
          eventType: AttendanceEventType.CHECK_IN,
          latitude: 13.2,
          longitude: 77.8,
          accuracyMeters: 10,
          isMocked: false,
          punchNonce: ch1.nonce,
          timestamp: ts1,
          deviceId: dev.deviceId,
          deviceSignature: dev.signPunch({
            nonce: ch1.nonce,
            eventType: AttendanceEventType.CHECK_IN,
            latitude: 13.2,
            longitude: 77.8,
            timestamp: ts1,
            photoUrl,
          }),
          photoUrl,
        },
        baseUser,
      ),
    ).rejects.toThrow(BadRequestException);

    // Inside geofence at 14:30 IST with corroborating live location still marked LATE
    const ch2 = await service.issuePunchChallenge(baseUser, dev.deviceId);
    const ts2 = Date.now();
    const res: any = await service.recordAttendanceEvent(
      {
        eventType: AttendanceEventType.CHECK_IN,
        latitude: office.latitude,
        longitude: office.longitude,
        accuracyMeters: 10,
        isMocked: false,
        punchNonce: ch2.nonce,
        timestamp: ts2,
        deviceId: dev.deviceId,
        deviceSignature: dev.signPunch({
          nonce: ch2.nonce,
          eventType: AttendanceEventType.CHECK_IN,
          latitude: office.latitude,
          longitude: office.longitude,
          timestamp: ts2,
          photoUrl,
        }),
        photoUrl,
      },
      baseUser,
    );

    expect(res.isLate).toBe(true);
    expect(res.lateMinutes).toBe(330);
    expect(res.timingStatus).toBe('LATE');
    expect(res.employmentType).toBe('OFFICE');
  });

  it('still enforces mock-GPS rejection and selfie requirement for field staff', async () => {
    const dev = createSignedDeviceContext();
    const { service: faceMock } = createFaceRecognitionMock(true);
    const prisma = createPrismaMock(
      { workLocationType: 'OFF_SITE', employmentType: 'FIELD' },
      { id: 'td-1', userId: baseUser.id, deviceId: dev.deviceId, publicKeyPem: dev.publicKeyPem, isActive: true },
    );
    const service = new AttendanceService(prisma, undefined, faceMock);
    const photoUrl = createValidSelfieDataUri();
    const ch1 = await service.issuePunchChallenge(baseUser, dev.deviceId);
    const ts1 = Date.now();

    await expect(
      service.recordAttendanceEvent(
        {
          eventType: AttendanceEventType.CHECK_IN,
          latitude: 13.2,
          longitude: 77.8,
          accuracyMeters: 10,
          isMocked: true,
          punchNonce: ch1.nonce,
          timestamp: ts1,
          deviceId: dev.deviceId,
          deviceSignature: dev.signPunch({
            nonce: ch1.nonce,
            eventType: AttendanceEventType.CHECK_IN,
            latitude: 13.2,
            longitude: 77.8,
            timestamp: ts1,
            photoUrl,
          }),
          photoUrl,
        },
        baseUser,
      ),
    ).rejects.toThrow('Mock GPS location provider detected');

    await expect(
      service.recordAttendanceEvent(
        {
          eventType: AttendanceEventType.CHECK_IN,
          latitude: 13.2,
          longitude: 77.8,
          accuracyMeters: 10,
          isMocked: false,
          timestamp: Date.now(),
          photoUrl: '',
        },
        baseUser,
      ),
    ).rejects.toThrow('selfie photo is required');
  });

  it('supports overnight field punch-out within 24h and rejects stale >24h open records', async () => {
    // Now = Dec 12, 02:00 IST (Dec 11, 20:30 UTC)
    const now = new Date('2026-12-11T20:30:00.000Z');
    jest.useFakeTimers().setSystemTime(now);

    // Checked in at Dec 11, 22:00 IST (Dec 11, 16:30 UTC) -> 4 hours prior
    const fourHoursAgo = new Date('2026-12-11T16:30:00.000Z');
    const dev = createSignedDeviceContext();
    const { service: faceMock } = createFaceRecognitionMock(true);
    const prisma = createPrismaMock(
      {},
      { id: 'td-1', userId: baseUser.id, deviceId: dev.deviceId, publicKeyPem: dev.publicKeyPem, isActive: true },
    );
    prisma.attendanceRecord.findFirst
      .mockResolvedValueOnce(null) // today (Dec 12) has no record
      .mockResolvedValueOnce({
        id: 'att-overnight',
        employeeId: 'emp-1',
        date: new Date('2026-12-11T00:00:00.000Z'),
        firstCheckIn: fourHoursAgo,
        lastCheckOut: null,
        status: AttendanceStatus.PRESENT,
      });

    const service = new AttendanceService(prisma, undefined, faceMock);
    const ch1 = await service.issuePunchChallenge(baseUser, dev.deviceId);
    const ts1 = Date.now();
    const outRes: any = await service.recordAttendanceEvent(
      {
        eventType: AttendanceEventType.CHECK_OUT,
        latitude: 13.2,
        longitude: 77.8,
        accuracyMeters: 15,
        isMocked: false,
        punchNonce: ch1.nonce,
        timestamp: ts1,
        deviceId: dev.deviceId,
        deviceSignature: dev.signPunch({
          nonce: ch1.nonce,
          eventType: AttendanceEventType.CHECK_OUT,
          latitude: 13.2,
          longitude: 77.8,
          timestamp: ts1,
        }),
      },
      baseUser,
    );

    expect(outRes.success).toBe(true);
    expect(outRes.totalWorkMinutes).toBe(240);
    expect(prisma.attendanceRecord.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'att-overnight' },
        data: expect.objectContaining({
          lastCheckOut: now,
          totalWorkMinutes: 240,
        }),
      }),
    );
    expect(prisma.attendanceEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          validationStatus: GeofenceValidationStatus.VALID,
        }),
      }),
    );

    // If no open record within 24h is returned, CHECK_OUT fails closed
    const prismaExpired = createPrismaMock(
      {},
      { id: 'td-1', userId: baseUser.id, deviceId: dev.deviceId, publicKeyPem: dev.publicKeyPem, isActive: true },
    );
    prismaExpired.attendanceRecord.findFirst.mockResolvedValue(null);
    const serviceExpired = new AttendanceService(prismaExpired, undefined, faceMock);
    const ch2 = await serviceExpired.issuePunchChallenge(baseUser, dev.deviceId);
    const ts2 = Date.now();

    await expect(
      serviceExpired.recordAttendanceEvent(
        {
          eventType: AttendanceEventType.CHECK_OUT,
          latitude: 13.2,
          longitude: 77.8,
          accuracyMeters: 15,
          isMocked: false,
          punchNonce: ch2.nonce,
          timestamp: ts2,
          deviceId: dev.deviceId,
          deviceSignature: dev.signPunch({
            nonce: ch2.nonce,
            eventType: AttendanceEventType.CHECK_OUT,
            latitude: 13.2,
            longitude: 77.8,
            timestamp: ts2,
          }),
        },
        baseUser,
      ),
    ).rejects.toThrow('Cannot punch out before punching in for the day');
  });
});
