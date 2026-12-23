import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  MessageBody,
  ConnectedSocket,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { TrackingService } from './tracking.service';
import { PrismaService } from '../prisma/prisma.service';
import { parseCookieValue } from '../common/utils/cookies.util';

function parseCorsOrigins(): string[] {
  const raw = process.env.CORS_ORIGINS || process.env.CORS_ORIGIN || '';
  return raw
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
}

/**
 * TrackingGateway — Socket.io WebSocket gateway for real-time employee tracking.
 *
 * Events from Flutter mobile (client → server):
 *   location_ping   : Employee sends a GPS coordinate update
 *   session_start   : Employee starts a tracking session
 *   session_end     : Employee ends a tracking session
 *
 * Events broadcast to HR dashboard (server → client):
 *   employee_location_updated : Single employee location changed
 *   employee_online           : Employee just connected
 *   employee_offline          : Employee disconnected
 *   geofence_breach           : Employee left office boundary during work hours
 *   tracking_stats            : Aggregate stats update (online count etc.)
 */
@WebSocketGateway({
  cors: {
    origin: (origin, callback) => {
      const allowed = parseCorsOrigins();
      if (!origin || allowed.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error('Origin not allowed by CORS'), false);
    },
    credentials: true,
  },
  namespace: '/tracking',
  transports: ['websocket', 'polling'],
})
export class TrackingGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(TrackingGateway.name);

  // Maps socketId → { userId, employeeId, companyId, role }
  private connectedClients = new Map<
    string,
    { userId: string; employeeId?: string; companyId?: string; role: 'EMPLOYEE' | 'HR' }
  >();

  constructor(
    private readonly trackingService: TrackingService,
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
  ) {}

  afterInit(server: Server) {
    this.trackingService.setGateway(this);
    this.logger.log('✅ TrackingGateway WebSocket server initialised on /tracking');
  }

  // ─── Connection lifecycle ────────────────────────────────────────────────────

  async handleConnection(client: Socket) {
    try {
      // Authenticate via JWT token passed as handshake auth, query param, Authorization header, or httpOnly cookie
      let token =
        (client.handshake.auth?.token as string) ||
        (client.handshake.query?.token as string) ||
        (client.handshake.headers?.authorization as string) ||
        parseCookieValue(client.handshake.headers?.cookie as string | undefined, 'hrms_access_token') ||
        '';

      if (token.startsWith('Bearer ')) {
        token = token.slice(7).trim();
      }

      if (!token) {
        client.emit('auth_error', { message: 'Authentication token required' });
        client.disconnect(true);
        return;
      }

      let payload: any;
      try {
        const jwtSecret = this.configService.getOrThrow<string>('JWT_SECRET');
        payload = this.jwtService.verify(token, {
          secret: jwtSecret,
        });
      } catch (err: any) {
        this.logger.warn(`Token verification failed for ${client.id}: ${err.message}`);
        client.emit('auth_error', { message: 'Invalid or expired JWT token' });
        client.disconnect(true);
        return;
      }

      const userId: string = payload.sub || payload.userId || payload.id;

      // Look up the user role, company, employment status & password reset state
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        include: {
          company: { select: { status: true } },
          roles: { select: { role: { select: { name: true } } } },
          employee: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              employeeCode: true,
              employmentStatus: true,
            },
          },
        },
      });

      if (!user || user.status !== 'ACTIVE') {
        client.emit('auth_error', { message: 'User not found or inactive' });
        client.disconnect(true);
        return;
      }

      if (
        user.employee?.employmentStatus &&
        ['TERMINATED', 'RESIGNED'].includes(String(user.employee.employmentStatus))
      ) {
        client.emit('auth_error', { message: 'Employee access has been terminated' });
        client.disconnect(true);
        return;
      }

      if (!user.isSuperAdmin && user.company && user.company.status !== 'ACTIVE') {
        client.emit('auth_error', { message: 'Company account is suspended or inactive' });
        client.disconnect(true);
        return;
      }

      const tokenIssuedMs =
        typeof payload.authTime === 'number'
          ? payload.authTime
          : typeof payload.iat === 'number'
            ? payload.iat * 1000
            : null;
      if (tokenIssuedMs !== null) {
        if (user.passwordChangedAt) {
          const changedMs =
            typeof payload.authTime === 'number'
              ? user.passwordChangedAt.getTime()
              : Math.floor(user.passwordChangedAt.getTime() / 1000) * 1000;
          if (tokenIssuedMs < changedMs) {
            client.emit('auth_error', { message: 'Password has been changed. Please log in again.' });
            client.disconnect(true);
            return;
          }
        } else {
          const lastReset = await this.prisma.auditLog?.findFirst?.({
            where: {
              entityName: 'User',
              entityId: user.id,
              action: 'EMPLOYEE_PASSWORD_RESET',
            },
            orderBy: { createdAt: 'desc' },
            select: { createdAt: true },
          });
          if (lastReset?.createdAt) {
            const resetMs =
              typeof payload.authTime === 'number'
                ? lastReset.createdAt.getTime()
                : Math.floor(lastReset.createdAt.getTime() / 1000) * 1000;
            if (tokenIssuedMs < resetMs) {
              client.emit('auth_error', { message: 'Password was reset. Please log in again.' });
              client.disconnect(true);
              return;
            }
          }
        }
      }

      const roleNames = user.roles.map((r) => r.role.name);
      const isSuperAdmin = user.isSuperAdmin || roleNames.includes('SUPER_ADMIN');
      const isHr =
        isSuperAdmin ||
        roleNames.includes('HR_ADMIN') ||
        roleNames.includes('HR_MANAGER');

      const clientInfo = {
        userId,
        employeeId: user.employee?.id,
        companyId: user.companyId || undefined,
        role: (isHr ? 'HR' : 'EMPLOYEE') as 'HR' | 'EMPLOYEE',
      };

      this.connectedClients.set(client.id, clientInfo);

      if (user.companyId) {
        client.join(`company:${user.companyId}`);
      }

      // HR clients join only their own company's HR room (Super Admin also joins hr:super_admin)
      if (isHr) {
        if (user.companyId) {
          client.join(`hr:${user.companyId}`);
        }
        if (isSuperAdmin) {
          client.join('hr:super_admin');
        }
        this.logger.log(
          `HR client connected: ${user.email} [${client.id}] (joined hr:${user.companyId || 'super_admin'})`,
        );
      } else {
        // Employee joins their personal room
        client.join(`employee:${userId}`);
        this.logger.log(
          `Employee connected: ${user.email} [${client.id}]`,
        );

        // Notify HR that this employee is now online
        if (user.employee && user.companyId) {
          this.server.to(`hr:${user.companyId}`).to('hr:super_admin').emit('employee_online', {
            employeeId: user.employee.id,
            userId,
            fullName: `${user.employee.firstName} ${user.employee.lastName}`,
            employeeCode: user.employee.employeeCode,
            timestamp: new Date().toISOString(),
          });
        }
      }

      client.emit('connected', {
        message: 'WebSocket connection established',
        role: clientInfo.role,
        socketId: client.id,
      });

      // Push current online count to all HR clients
      this._broadcastStats(user.companyId || '');
    } catch (err) {
      this.logger.error(`Auth failed for ${client.id}: ${err.message}`);
      client.emit('auth_error', { message: 'Invalid or expired JWT token' });
      client.disconnect(true);
    }
  }

  async handleDisconnect(client: Socket) {
    const info = this.connectedClients.get(client.id);
    if (info) {
      this.connectedClients.delete(client.id);

      if (info.role === 'EMPLOYEE' && info.employeeId) {
        if (info.companyId) {
          this.server.to(`hr:${info.companyId}`).to('hr:super_admin').emit('employee_offline', {
            employeeId: info.employeeId,
            userId: info.userId,
            timestamp: new Date().toISOString(),
          });
        }

        this._broadcastStats(info.companyId || '');
      }

      this.logger.log(
        `Client disconnected: ${client.id} (${info.role})`,
      );
    }
  }

  // ─── Events from Flutter mobile ─────────────────────────────────────────────

  /**
   * location_ping — Employee sends GPS coordinate.
   *
   * Payload: {
   *   latitude: number,
   *   longitude: number,
   *   accuracy?: number,
   *   altitude?: number,
   *   speed?: number,
   *   heading?: number,
   *   batteryLevel?: number,
   *   isMoving?: boolean,
   *   timestamp?: number  // epoch ms
   * }
   */
  @SubscribeMessage('location_ping')
  @SubscribeMessage('track:location')
  async handleLocationPing(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: any,
  ) {
    const info = this.connectedClients.get(client.id);
    if (!info || info.role !== 'EMPLOYEE' || !data || typeof data !== 'object') return;

    try {
      const latitude = Number(data.latitude ?? data.lat);
      const longitude = Number(data.longitude ?? data.lng);
      if (
        !Number.isFinite(latitude) ||
        !Number.isFinite(longitude) ||
        latitude < -90 ||
        latitude > 90 ||
        longitude < -180 ||
        longitude > 180
      ) {
        client.emit('location_ack', { success: false, error: 'Invalid GPS coordinates' });
        return;
      }

      const rawAcc = data.accuracy != null ? Number(data.accuracy) : undefined;
      const rawAlt = data.altitude != null ? Number(data.altitude) : undefined;
      const rawSpd = data.speed != null ? Number(data.speed) : undefined;
      const rawHead = data.heading != null ? Number(data.heading) : undefined;
      const rawBat =
        data.batteryLevel != null
          ? Number(data.batteryLevel)
          : data.battery != null
            ? Number(data.battery)
            : undefined;

      const dto = {
        latitude,
        longitude,
        accuracy: rawAcc !== undefined && Number.isFinite(rawAcc) && rawAcc >= 0 ? rawAcc : undefined,
        altitude: rawAlt !== undefined && Number.isFinite(rawAlt) ? rawAlt : undefined,
        speed: rawSpd !== undefined && Number.isFinite(rawSpd) && rawSpd >= 0 ? rawSpd : undefined,
        heading: rawHead !== undefined && Number.isFinite(rawHead) ? rawHead : undefined,
        batteryLevel: rawBat !== undefined && Number.isFinite(rawBat) ? Math.max(0, Math.min(100, rawBat)) : undefined,
        isMoving: typeof data.isMoving === 'boolean' ? data.isMoving : undefined,
      };

      // Run geofence + DB upsert via existing TrackingService
      const result = await this.trackingService.updateLiveLocation(dto, {
        id: info.userId,
        employeeId: info.employeeId,
        companyId: info.companyId,
        email: '',
        roles: [],
        isSuperAdmin: false,
      } as any);

      if ((result as any)?.trackingActive === false) {
        client.emit('location_ack', {
          success: true,
          trackingActive: false,
        });
        return;
      }

      const locationPayload = {
        employeeId: info.employeeId,
        userId: info.userId,
        latitude: dto.latitude,
        longitude: dto.longitude,
        accuracy: dto.accuracy,
        speed: dto.speed,
        heading: dto.heading,
        batteryLevel: dto.batteryLevel,
        isMoving: dto.isMoving ?? false,
        isWithinGeofence: result.meta?.isWithinGeofence ?? false,
        isWithinOfficeHours: result.meta?.isWithinOfficeHours ?? false,
        distanceToOfficeMeters: result.meta?.distanceToOfficeMeters ?? null,
        timestamp: new Date().toISOString(),
      };

      // Immediately broadcast updated location strictly to the employee's company HR room and Super Admin room
      if (info.companyId) {
        this.server.to(`hr:${info.companyId}`).to('hr:super_admin').emit('employee_location_updated', locationPayload);
        this.server.to(`hr:${info.companyId}`).to('hr:super_admin').emit('track:location_update', locationPayload);
      }

      // Emit field-tracking event via Socket.io scoped to company HR room
      const fieldTrackingPayload = {
        employeeId: info.employeeId,
        latitude: dto.latitude,
        longitude: dto.longitude,
        speed: dto.speed ?? 0,
        battery: dto.batteryLevel ?? 100,
        timestamp: new Date().toISOString(),
      };
      if (info.companyId) {
        this.server.to(`hr:${info.companyId}`).to('hr:super_admin').emit('field-tracking', fieldTrackingPayload);
      }

      // If breach detected during working hours outside lunch break, fire dedicated event
      if (
        info.companyId &&
        result.meta?.isWithinOfficeHours &&
        !result.meta?.isLunchBreak &&
        !result.meta?.isWithinGeofence &&
        (result.meta?.distanceToOfficeMeters ?? 0) > 50
      ) {
        this.server.to(`hr:${info.companyId}`).to('hr:super_admin').emit('geofence_breach', {
          employeeId: info.employeeId,
          userId: info.userId,
          distanceMeters: result.meta?.distanceToOfficeMeters,
          officeName: result.meta?.officeName,
          timestamp: new Date().toISOString(),
        });
      }

      // Acknowledge back to the mobile app
      client.emit('location_ack', {
        success: true,
        isWithinGeofence: result.meta?.isWithinGeofence,
        distanceToOfficeMeters: result.meta?.distanceToOfficeMeters,
      });
    } catch (err) {
      this.logger.error(`location_ping error for ${client.id}: ${err.message}`);
      client.emit('location_ack', { success: false, error: 'Failed to process location ping' });
    }
  }

  /**
   * session_start — Employee starts a field tracking session.
   */
  @SubscribeMessage('session_start')
  async handleSessionStart(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: any,
  ) {
    const info = this.connectedClients.get(client.id);
    if (!info || info.role !== 'EMPLOYEE' || !info.employeeId) return;

    const sessionId = typeof data?.sessionId === 'string' ? data.sessionId.trim().slice(0, 100) : undefined;
    if (sessionId) {
      const existing = await this.prisma.trackingSession.findUnique({
        where: { id: sessionId },
        select: { userId: true },
      });
      if (existing && existing.userId !== info.userId) return;
    }

    if (info.companyId) {
      this.server.to(`hr:${info.companyId}`).to('hr:super_admin').emit('employee_session_started', {
        employeeId: info.employeeId,
        sessionId,
        timestamp: new Date().toISOString(),
      });
    }

    client.emit('session_start_ack', { success: true });
  }

  /**
   * session_end — Employee ends their session.
   */
  @SubscribeMessage('session_end')
  async handleSessionEnd(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: any,
  ) {
    const info = this.connectedClients.get(client.id);
    if (!info || info.role !== 'EMPLOYEE' || !info.employeeId) return;

    const sessionId = typeof data?.sessionId === 'string' ? data.sessionId.trim().slice(0, 100) : undefined;
    let verifiedDistanceKm: number | undefined;
    if (sessionId) {
      const existing = await this.prisma.trackingSession.findUnique({
        where: { id: sessionId },
        select: { userId: true, distanceKm: true },
      });
      if (existing) {
        if (existing.userId !== info.userId) return;
        verifiedDistanceKm = Number(existing.distanceKm);
      }
    }

    if (info.companyId) {
      this.server.to(`hr:${info.companyId}`).to('hr:super_admin').emit('employee_session_ended', {
        employeeId: info.employeeId,
        sessionId,
        distanceKm: verifiedDistanceKm,
        timestamp: new Date().toISOString(),
      });
    }

    client.emit('session_end_ack', { success: true });
  }

  // ─── Server-initiated broadcasts (called from TrackingService if needed) ────

  /**
   * Push a field tracking ping to connected clients.
   * Emits field-tracking event with { employeeId, latitude, longitude, speed, battery, timestamp }.
   */
  broadcastFieldTracking(
    payload: {
      employeeId?: string;
      latitude: number;
      longitude: number;
      speed?: number;
      battery?: number;
      timestamp?: string;
    },
    companyId?: string | null,
  ) {
    if (!this.server) return;
    if (companyId) {
      this.server.to(`hr:${companyId}`).to('hr:super_admin').emit('field-tracking', payload);
    } else {
      this.server.to('hr:super_admin').emit('field-tracking', payload);
    }
  }

  /**
   * Push a location update from outside the gateway (e.g. HTTP fallback POST).
   * Called by TrackingService after updateLiveLocation completes.
   */
  broadcastLocationUpdate(companyId: string, payload: object) {
    if (!this.server || !companyId) return;
    this.server.to(`hr:${companyId}`).to('hr:super_admin').emit('employee_location_updated', payload);
    this.server.to(`hr:${companyId}`).to('hr:super_admin').emit('track:location_update', payload);
    this.server.to(`hr:${companyId}`).to('hr:super_admin').emit('attendance:update', payload);
  }

  // ─── Private helpers ─────────────────────────────────────────────────────────

  private _broadcastStats(companyId: string) {
    if (!companyId) return;
    const onlineEmployees = [...this.connectedClients.values()].filter(
      (c) => c.role === 'EMPLOYEE' && c.companyId === companyId,
    ).length;

    this.server.to(`hr:${companyId}`).emit('tracking_stats', {
      onlineEmployees,
      timestamp: new Date().toISOString(),
    });
  }

  /** Expose online employee count for a company (used by REST endpoints) */
  getOnlineCount(companyId: string): number {
    return [...this.connectedClients.values()].filter(
      (c) => c.role === 'EMPLOYEE' && c.companyId === companyId,
    ).length;
  }
}
