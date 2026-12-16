import {
  Controller,
  Get,
  NotFoundException,
  Param,
  Query,
  Res,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Public } from '../../../common/decorators';
import { verifyLabReportSignature } from '../../../common/security/lab-report-url';
import { LabReportStorageService } from './lab-report-storage.service';

@ApiTags('Lab – Report files')
@Controller('uploads/lab-reports')
export class LabReportFileController {
  constructor(private readonly storage: LabReportStorageService) {}

  @Public()
  @Get(':filename')
  @ApiOperation({
    summary: 'Serve a stored laboratory report PDF (used by WhatsApp document links)',
  })
  serve(
    @Param('filename') filename: string,
    @Query('exp') exp: string | undefined,
    @Query('sig') sig: string | undefined,
    @Res() res: Response,
  ) {
    if (!verifyLabReportSignature({ filename, exp, sig })) {
      throw new NotFoundException('Laboratory report not found');
    }
    const filePath = this.storage.resolvePath(filename);
    if (!filePath) {
      throw new NotFoundException('Laboratory report not found');
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader(
      'Content-Disposition',
      'inline; filename="Lab_Results.pdf"',
    );
    return res.sendFile(filePath);
  }
}
