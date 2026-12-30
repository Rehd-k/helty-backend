import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsOptional, IsString } from 'class-validator';
import { DateRangeSkipTakeDto } from '../../../common/dto/date-range.dto';

export const toQueryBoolean = ({ value }: { value: unknown }) =>
  value === true || value === 'true';

export class AppointmentListQueryDto extends DateRangeSkipTakeDto {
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

  @ApiPropertyOptional({ description: 'Exclude cancelled appointments' })
  @IsOptional()
  @Transform(toQueryBoolean)
  @IsBoolean()
  excludeCancelled?: boolean;

  @ApiPropertyOptional({ enum: ['asc', 'desc'], default: 'desc' })
  @IsOptional()
  @IsIn(['asc', 'desc'])
  order?: 'asc' | 'desc';
}
