import { Headers as NativeHeaders } from 'whatwg-fetch';
import { ApiClient } from '../src/api/client';
import { SessionManager } from '../src/auth/session';
import { parseResetLink } from '../src/auth/resetLink';

global.__accountHttpIntegration = {
  ApiClient,
  SessionManager,
  NativeHeaders,
  parseResetLink,
};
