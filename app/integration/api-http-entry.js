import { Headers as NativeHeaders } from 'whatwg-fetch';
import { ApiClient } from '../src/api/client';

global.__apiHttpIntegration = { ApiClient, NativeHeaders };
