import { Headers as NativeHeaders } from 'whatwg-fetch';
import { ApiClient } from '../src/api/client';
import { SessionManager } from '../src/auth/session';
import { changePassword } from '../src/auth/passwordChange';
import { PasswordReset } from '../src/auth/passwordReset';
import { parseResetLink } from '../src/auth/resetLink';

global.__accountHttpIntegration = {
  ApiClient,
  SessionManager,
  changePassword,
  PasswordReset,
  NativeHeaders,
  parseResetLink,
};
