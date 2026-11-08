import { API_BASE_URL, isProductionEnv } from '../src/api/config';
import { resetLinkUrl } from '../src/auth/resetLink';

global.__apiConfigIntegration = {
  baseUrl: API_BASE_URL,
  production: isProductionEnv(),
  resetLinkUrl,
};
