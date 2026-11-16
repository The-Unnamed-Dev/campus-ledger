import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { ReportExportService } from './report-export.service.js';
import { ReportGenerator } from './report-generator.js';
import { ReportSlots } from './report-slots.js';
import { ReportSource } from './report-source.js';
import { ReportsController } from './reports.controller.js';

@Module({
  imports: [AuthModule],
  controllers: [ReportsController],
  providers: [ReportSource, ReportGenerator, ReportSlots, ReportExportService],
})
export class ReportsModule {}
