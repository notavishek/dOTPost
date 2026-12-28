import { assertProductionEnv } from '../src/app.js';

// Fail cold on Vercel if required security environment variables are missing.
assertProductionEnv(process.env);

const { default: app } = await import('../server.js');
export default app;
