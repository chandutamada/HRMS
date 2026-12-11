import { BadRequestException } from '@nestjs/common';
import * as fs from 'fs';
import { AttendanceEventType, AttendanceStatus, GeofenceValidationStatus } from '@prisma/client';
import { AttendanceService } from './attendance.service';
import { AuthenticatedUser } from '../common/decorators/current-user.decorator';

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

describe('AttendanceService - Flexible Field Staff Timing & Security Controls', () => {
  const baseUser: AuthenticatedUser = {
    id: 'user-1',
    email: 'emp@company.com',
    isSuperAdmin: false,
    companyId: 'comp-1',
    employeeId: 'emp-1',
    roles: ['EMPLOYEE'],
    permissions: [],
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

  function createPrismaMock(employeeOverride: Record<string, any> = {}) {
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
          officeLocation: office,
          shift,
          ...employeeOverride,
        }),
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

  beforeEach(() => {
    jest.spyOn(fs.promises, 'writeFile').mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('allows field staff to punch in at any hour without being marked late', async () => {
    // 14:30 IST = 09:00 UTC (well past 09:00 + 30m grace period)
    jest.useFakeTimers().setSystemTime(new Date('2026-12-11T09:00:00.000Z'));

    const prisma = createPrismaMock({
      workLocationType: 'OFF_SITE',
      employmentType: 'FIELD',
    });
    const service = new AttendanceService(prisma);

    const res: any = await service.recordAttendanceEvent(
      {
        eventType: AttendanceEventType.CHECK_IN,
        latitude: 13.2, // far from HQ geofence
        longitude: 77.8,
        accuracyMeters: 12,
        isMocked: false,
        photoUrl: createValidSelfieDataUri(),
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

    const prisma = createPrismaMock({
      workLocationType: 'ON_SITE',
      employmentType: 'OFFICE',
    });
    const service = new AttendanceService(prisma);

    // Outside geofence still rejected for office staff
    await expect(
      service.recordAttendanceEvent(
        {
          eventType: AttendanceEventType.CHECK_IN,
          latitude: 13.2,
          longitude: 77.8,
          accuracyMeters: 10,
          isMocked: false,
          photoUrl: createValidSelfieDataUri(),
        },
        baseUser,
      ),
    ).rejects.toThrow(BadRequestException);

    // Inside geofence at 14:30 IST still marked LATE
    const res: any = await service.recordAttendanceEvent(
      {
        eventType: AttendanceEventType.CHECK_IN,
        latitude: office.latitude,
        longitude: office.longitude,
        accuracyMeters: 10,
        isMocked: false,
        photoUrl: createValidSelfieDataUri(),
      },
      baseUser,
    );

    expect(res.isLate).toBe(true);
    expect(res.lateMinutes).toBe(330);
    expect(res.timingStatus).toBe('LATE');
    expect(res.employmentType).toBe('OFFICE');
  });

  it('still enforces mock-GPS rejection and selfie requirement for field staff', async () => {
    const prisma = createPrismaMock({
      workLocationType: 'OFF_SITE',
      employmentType: 'FIELD',
    });
    const service = new AttendanceService(prisma);

    await expect(
      service.recordAttendanceEvent(
        {
          eventType: AttendanceEventType.CHECK_IN,
          latitude: 13.2,
          longitude: 77.8,
          accuracyMeters: 10,
          isMocked: true,
          photoUrl: 'face_verified_token',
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
    const prisma = createPrismaMock();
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

    const service = new AttendanceService(prisma);
    const outRes: any = await service.recordAttendanceEvent(
      {
        eventType: AttendanceEventType.CHECK_OUT,
        latitude: 13.2,
        longitude: 77.8,
        accuracyMeters: 15,
        isMocked: false,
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
    const prismaExpired = createPrismaMock();
    prismaExpired.attendanceRecord.findFirst.mockResolvedValue(null);
    const serviceExpired = new AttendanceService(prismaExpired);

    await expect(
      serviceExpired.recordAttendanceEvent(
        {
          eventType: AttendanceEventType.CHECK_OUT,
          latitude: 13.2,
          longitude: 77.8,
          accuracyMeters: 15,
          isMocked: false,
        },
        baseUser,
      ),
    ).rejects.toThrow('Cannot punch out before punching in for the day');
  });
});
