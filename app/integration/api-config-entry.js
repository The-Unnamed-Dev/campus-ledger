import { API_BASE_URL, isProductionEnv } from '../src/api/config';
import { resetLinkUrl } from '../src/auth/resetLink';
import { directRegistrationEnabled } from '../src/auth/registrationMode';

import { phoneAuthEnabled } from '../src/auth/phoneAuth';

global.__apiConfigIntegration = {
  baseUrl: API_BASE_URL,
  production: isProductionEnv(),
  resetLinkUrl,
  directRegistration: directRegistrationEnabled(),
  phoneAuth: phoneAuthEnabled(),
  ledgerInstallments: process.env.LEDGER_INSTALLMENTS === 'enabled',
  injectedDirectRegistration: process.env.AUTH_DIRECT_REGISTRATION,
};
