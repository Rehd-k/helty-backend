import {
  IsString,
  IsEmail,
  IsOptional,
  IsDateString,
  IsEnum,
  IsBoolean,
  IsInt,
  Min,
  Max,
  MinLength,
  MaxLength,
  IsUUID,
  ValidateIf,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { PatientStatus } from '@prisma/client';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { transformForceCreateFlag } from './similar-matches.dto';

export enum Title {
  MR = 'Mr',
  MRS = 'Mrs',
  MS = 'Miss',
  DR = 'Dr',
  PROF = 'Prof',
  CHIEF = 'Chief',
  HON = 'Hon',
  MASTER = 'Master',
}

export enum Gender {
  MALE = 'Male',
  FEMALE = 'Female',
  OTHER = 'Other',
}

export enum MaritalStatus {
  SINGLE = 'Single',
  MARRIED = 'Married',
  DIVORCED = 'Divorced',
  WIDOWED = 'Widowed',
  SEPARATED = 'Separated',
}

export class CreatePatientDto {
  @IsEnum(Title)
  @IsOptional()
  title?: string;

  @IsString()
  @MinLength(2)
  @MaxLength(50)
  surname: string;

  @IsString()
  @MinLength(2)
  @MaxLength(50)
  firstName: string;

  @IsString()
  @IsOptional()
  @MaxLength(50)
  otherName?: string;

  @IsDateString()
  @IsOptional()
  dob?: string;

  @ApiPropertyOptional({
    description:
      'Reported age in whole years when date of birth is unknown. Printed on diagnostic results.',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(150)
  ageYears?: number;

  @IsEnum(Gender)
  @IsOptional()
  gender?: string;

  @IsEnum(MaritalStatus)
  @IsOptional()
  maritalStatus?: string;

  @IsString()
  @IsOptional()
  nationality?: string;

  @IsString()
  @IsOptional()
  @MaxLength(50)
  stateOfOrigin?: string;

  @IsString()
  @IsOptional()
  @MaxLength(50)
  lga?: string;

  @IsString()
  @IsOptional()
  @MaxLength(50)
  town?: string;

  @IsString()
  @IsOptional()
  permanentAddress?: string;

  @IsString()
  @IsOptional()
  religion?: string;

  @IsEmail()
  @IsOptional()
  email?: string;

  @IsString()
  @IsOptional()
  @MaxLength(20)
  preferredLanguage?: string;

  @IsString()
  @IsOptional()
  phoneNumber?: string;

  @IsString()
  @IsOptional()
  addressOfResidence?: string;

  @IsString()
  @IsOptional()
  @MaxLength(100)
  profession?: string;

  @IsString()
  @IsOptional()
  nextOfKinName?: string;

  @IsString()
  @IsOptional()
  nextOfKinPhone?: string;

  @IsString()
  @IsOptional()
  nextOfKinAddress?: string;

  @IsString()
  @IsOptional()
  nextOfKinRelationship?: string;

  @IsString()
  @IsOptional()
  hmo?: string;

  @ApiPropertyOptional({
    description:
      'Preferred: link patient to an HMO record (GET /hmos). Syncs legacy `hmo` text to the HMO name.',
  })
  @IsOptional()
  @IsUUID()
  hmoId?: string;

  @ApiPropertyOptional({
    description: 'Optional: assign patient to a ward (GET /wards).',
  })
  @IsOptional()
  @IsUUID()
  wardId?: string;

  @IsString()
  @IsOptional()
  fingerprintData?: string;

  @IsString()
  @IsOptional()
  cardNo?: string;

  @ApiPropertyOptional({
    description:
      'When true, skip similar-name+DOB conflict and create anyway. Phone uniqueness is still enforced.',
  })
  @IsOptional()
  @Transform(transformForceCreateFlag)
  @IsBoolean()
  forceCreate?: boolean;
}

export class UpdatePatientDto {
  @IsString()
  @IsOptional()
  patientId?: string;

  @IsString()
  @IsOptional()
  title?: string;

  @IsString()
  @IsOptional()
  cardNo?: string;

  @IsString()
  @IsOptional()
  @MinLength(2)
  @MaxLength(50)
  surname?: string;

  @IsString()
  @IsOptional()
  @MinLength(2)
  @MaxLength(50)
  firstName?: string;

  @IsString()
  @IsOptional()
  @MaxLength(50)
  otherName?: string;

  @IsDateString()
  @IsOptional()
  dob?: string | null;

  @ApiPropertyOptional({
    description:
      'Reported age in whole years when date of birth is unknown. Send null to clear.',
  })
  @IsOptional()
  @ValidateIf((_o, v) => v !== null && v !== undefined)
  @IsInt()
  @Min(0)
  @Max(150)
  ageYears?: number | null;

  @IsEnum(Gender)
  @IsOptional()
  gender?: string;

  @IsEnum(MaritalStatus)
  @IsOptional()
  maritalStatus?: string;

  @IsString()
  @IsOptional()
  nationality?: string;

  @IsString()
  @IsOptional()
  @MaxLength(50)
  stateOfOrigin?: string;

  @IsString()
  @IsOptional()
  @MaxLength(50)
  lga?: string;

  @IsString()
  @IsOptional()
  @MaxLength(50)
  town?: string;

  @IsString()
  @IsOptional()
  permanentAddress?: string;

  @IsString()
  @IsOptional()
  religion?: string | null;

  @IsEmail()
  @IsOptional()
  email?: string | null;

  @IsString()
  @IsOptional()
  @MaxLength(20)
  preferredLanguage?: string | null;

  @IsString()
  @IsOptional()
  phoneNumber?: string;

  @IsString()
  @IsOptional()
  addressOfResidence?: string | null;

  @IsString()
  @IsOptional()
  @MaxLength(100)
  profession?: string | null;

  @IsString()
  @IsOptional()
  hmo?: string;

  @ApiPropertyOptional({
    description:
      'Link patient to an HMO (GET /hmos). When set, updates legacy `hmo` text to match HMO name; use null to clear.',
  })
  @IsOptional()
  @ValidateIf((_o, v) => v !== null && v !== undefined)
  @IsUUID()
  hmoId?: string | null;

  @IsString()
  @IsOptional()
  nextOfKinName?: string;

  @IsString()
  @IsOptional()
  nextOfKinPhone?: string;

  @IsString()
  @IsOptional()
  nextOfKinAddress?: string;

  @IsString()
  @IsOptional()
  nextOfKinRelationship?: string;

  @IsString()
  @IsOptional()
  fingerprintData?: string;

  @IsEnum(PatientStatus)
  @IsOptional()
  status?: PatientStatus;

  @ApiPropertyOptional({
    description:
      'Assign patient to a ward (GET /wards). Send null to clear ward on the patient record.',
  })
  @IsOptional()
  @ValidateIf((_o, v) => v !== null && v !== undefined)
  @IsUUID()
  wardId?: string | null;
}

export class PatientResponseDto {
  id?: string;
  patientId?: string;
  title?: string;
  surname?: string;
  firstName?: string;
  otherName?: string;
  dob?: Date;
  ageYears?: number | null;
  gender: string;
  maritalStatus: string;
  nationality?: string;
  stateOfOrigin?: string;
  lga?: string;
  town?: string;
  email?: string;
  phoneNumber?: string;
  hmo?: string;
  hmoId?: string | null;
  createdAt: Date;
  updatedAt: Date;
  status: string;
  avatarUrl?: string | null;
}
