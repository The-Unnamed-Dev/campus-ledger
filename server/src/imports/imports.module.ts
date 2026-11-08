import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { ImportCleanupService } from './import-cleanup.service.js';
import { ImportPreviewController } from './import-preview.controller.js';
import { ImportPreviewService } from './import-preview.service.js';

@Module({ imports: [AuthModule, PrismaModule], controllers: [ImportPreviewController], providers: [ImportPreviewService, ImportCleanupService] })
export class ImportsModule {}
