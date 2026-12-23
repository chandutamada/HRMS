import { ApiProperty } from '@nestjs/swagger';
import {
  IsNotEmpty,
  IsString,
  IsArray,
  ArrayMinSize,
  MaxLength,
  IsOptional,
  IsBoolean,
  IsEnum,
} from 'class-validator';
import { CircularStatus } from '@prisma/client';

export class CreateCircularDto {
  @ApiProperty({ example: 'Annual Performance Appraisal Cycle 2026' })
  @IsNotEmpty()
  @IsString()
  @MaxLength(200)
  title: string;

  @ApiProperty({
    example: 'All employees are requested to complete self-appraisals by end of month.',
  })
  @IsNotEmpty()
  @IsString()
  @MaxLength(10000)
  content: string;

  @ApiProperty({
    example: ['SUPERBEE', 'GTIDS', 'CUTMAP'],
    description: 'Target company codes selected via checkboxes',
  })
  @IsNotEmpty()
  @IsArray()
  @ArrayMinSize(1)
  @IsString({ each: true })
  targetCompanyCodes: string[];

  @ApiProperty({ required: false, default: true })
  @IsOptional()
  @IsBoolean()
  requiresAcknowledgement?: boolean;

  @ApiProperty({ enum: CircularStatus, default: CircularStatus.PUBLISHED })
  @IsOptional()
  @IsEnum(CircularStatus)
  status?: CircularStatus;
}
