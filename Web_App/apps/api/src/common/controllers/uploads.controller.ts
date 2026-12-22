import {
  Controller,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import * as fs from 'fs';
import * as path from 'path';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtAuthGuard } from '../guards/jwt-auth.guard';
import { CurrentUser, AuthenticatedUser } from '../decorators/current-user.decorator';

const SAFE_FILENAME_RE = /^[a-zA-Z0-9._-]+$/;
const OWNER_ID_FROM_FILE_RE = /^face-(?:enrolled-)?([0-9a-f-]{36})-\d+\.[a-z0-9]+$/i;

@ApiTags('Protected Media Uploads')
@Controller('uploads')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class UploadsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get(':bucket/:filename')
  @ApiOperation({ summary: 'Serve protected biometric face and attendance photos to authorized users' })
  async getProtectedMedia(
    @Param('bucket') bucket: string,
    @Param('filename') filename: string,
    @CurrentUser() user: AuthenticatedUser,
    @Res() res: Response,
  ) {
    if (bucket !== 'faces' && bucket !== 'attendance') {
      throw new NotFoundException('File not found');
    }

    const cleanName = path.basename(filename || '');
    if (!cleanName || cleanName !== filename || !SAFE_FILENAME_RE.test(cleanName)) {
      throw new NotFoundException('File not found');
    }

    const bucketDir = path.resolve(process.cwd(), 'uploads', bucket);
    const resolvedPath = path.resolve(bucketDir, cleanName);
    if (!resolvedPath.startsWith(bucketDir + path.sep)) {
      throw new NotFoundException('File not found');
    }

    const relativeUrl = `/uploads/${bucket}/${cleanName}`;
    const owner = await this.resolveOwnerEmployee(bucket, cleanName, relativeUrl);
    if (!owner) {
      throw new ForbiddenException('Access denied to unverified media file');
    }

    const isSuperAdmin = Boolean(user.isSuperAdmin || user.roles?.includes('SUPER_ADMIN'));
    if (!isSuperAdmin) {
      if (!user.companyId || owner.companyId !== user.companyId) {
        throw new ForbiddenException('Cross-company access to biometric media denied');
      }
      const isHr = Boolean(
        user.roles?.includes('HR_ADMIN') || user.roles?.includes('HR_MANAGER'),
      );
      if (!isHr && owner.userId !== user.id) {
        throw new ForbiddenException('You are only authorized to view your own photo');
      }
    }

    if (!fs.existsSync(resolvedPath)) {
      throw new NotFoundException('File not found');
    }

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Disposition', 'inline');

    return res.sendFile(resolvedPath);
  }

  private async resolveOwnerEmployee(
    bucket: 'faces' | 'attendance',
    cleanName: string,
    relativeUrl: string,
  ): Promise<{ id: string; userId: string; companyId: string } | null> {
    if (bucket === 'faces') {
      const empByUrl = await this.prisma.employee.findFirst({
        where: { facePhotoUrl: relativeUrl },
        select: { id: true, userId: true, companyId: true },
      });
      if (empByUrl) return empByUrl;
    } else {
      const evt = await this.prisma.attendanceEvent.findFirst({
        where: { remarks: { contains: relativeUrl } },
        select: {
          employee: { select: { id: true, userId: true, companyId: true } },
        },
      });
      if (evt?.employee) return evt.employee;
    }

    const match = cleanName.match(OWNER_ID_FROM_FILE_RE);
    if (match?.[1]) {
      return this.prisma.employee.findUnique({
        where: { id: match[1] },
        select: { id: true, userId: true, companyId: true },
      });
    }

    return null;
  }
}
