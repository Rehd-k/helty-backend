import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsNotEmpty,
  IsOptional,
  IsString,
} from 'class-validator';
import { toQueryBoolean } from './appointment-list.query.dto';

/**
 * Query for GET /appointments/calendar-counts.
 * fromDate / toDate use the same hospital-day window as GET /appointments.
 */
export class AppointmentCalendarCountsQueryDto {
  @ApiProperty({
    description:
      'Start of range (ISO 8601). Normalized to the start of the hospital day (Africa/Lagos), like GET /appointments.',
    example: '2026-05-01T00:00:00.000Z',
  })
  @IsNotEmpty()
  @IsDateString()
  fromDate!: string;

  @ApiProperty({
    description:
      'End of range (ISO 8601). Normalized to end-of-day like GET /appointments.',
    example: '2026-05-31T23:59:59.999Z',
  })
  @IsNotEmpty()
  @IsDateString()
  toDate!: string;

  @ApiPropertyOptional({
    description:
      'When true, include appointments whose status is cancelled. Default false (cancelled excluded from counts).',
    default: false,
  })
  @IsOptional()
  @Transform(toQueryBoolean)
  @IsBoolean()
  includeCancelled?: boolean = false;

  @ApiPropertyOptional({ description: 'Only appointments for this doctor' })
  @IsOptional()
  @IsString()
  staffId?: string;

  @ApiPropertyOptional({
    description: 'With staffId, also include appointments without a doctor',
  })
  @IsOptional()
  @Transform(toQueryBoolean)
  @IsBoolean()
  includeUnassigned?: boolean;
}
