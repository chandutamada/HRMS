import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, IsOptional, IsEnum, MaxLength } from 'class-validator';
import { TicketPriority, TicketStatus } from '@prisma/client';

export class CreateTicketDto {
  @ApiProperty({ example: 'ATTENDANCE', description: 'Category: ATTENDANCE, HR, IT, PAYROLL, GENERAL' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(100)
  category: string;

  @ApiProperty({ enum: TicketPriority, default: TicketPriority.MEDIUM })
  @IsOptional()
  @IsEnum(TicketPriority)
  priority?: TicketPriority;

  @ApiProperty({ example: 'Geofence check-in issue at South Gate' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(200)
  subject: string;

  @ApiProperty({ example: 'When entering the premises, GPS showed outside geofence by 15m.' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(5000)
  description: string;
}

export class AddTicketMessageDto {
  @ApiProperty({ example: 'We have updated the entrance coordinates. Please test again tomorrow.' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(5000)
  message: string;
}

export class UpdateTicketStatusDto {
  @ApiProperty({ enum: TicketStatus, example: TicketStatus.RESOLVED })
  @IsNotEmpty()
  @IsEnum(TicketStatus)
  status: TicketStatus;

  @ApiProperty({ required: false, example: 'Resolved after checking device GPS settings' })
  @IsOptional()
  @IsString()
  @MaxLength(5000)
  resolutionNotes?: string;
}
