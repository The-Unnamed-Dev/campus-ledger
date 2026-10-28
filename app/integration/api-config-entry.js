import { API_BASE_URL, isProductionEnv } from '../src/api/config';

global.__apiConfigIntegration = {
  baseUrl: API_BASE_URL,
  production: isProductionEnv(),
};
