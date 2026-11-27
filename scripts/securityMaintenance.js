import 'dotenv/config';
import { runSecurityRetention } from '../src/services/securityRetention.js';
import { securityDb } from '../src/services/securityProtection.js';
try {
  const result = await runSecurityRetention();
  console.log(JSON.stringify(result));
  if (result.failed) process.exitCode = 1;
} finally { await securityDb.$disconnect(); }
