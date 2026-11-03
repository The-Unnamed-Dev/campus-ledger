import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { UsersController } from './users.controller.js';
import { UsersService } from './users.service.js';
import { AvatarStorage } from './avatar-storage.js';
import { AvatarDecoder } from './avatar-decoder.js';
import { ProfileBodyGuard } from './profile-body.guard.js';

@Module({ imports: [AuthModule], controllers: [UsersController],
  providers: [UsersService, AvatarStorage, AvatarDecoder, ProfileBodyGuard], exports: [UsersService, AvatarStorage] })
export class UsersModule {}
