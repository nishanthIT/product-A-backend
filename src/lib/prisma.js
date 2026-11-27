import { PrismaClient } from '@prisma/client';

// Reuse the pool warmed by service readiness. A product miss must not open
// separate remote database pools for security, session, search and hydration.
export const prisma = new PrismaClient();
export default prisma;
