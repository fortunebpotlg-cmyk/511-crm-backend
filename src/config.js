require('dotenv').config();

module.exports = {
  port: parseInt(process.env.PORT, 10) || 3000,
  jwtSecret: process.env.JWT_SECRET || (process.env.NODE_ENV === 'production' ? (() => { throw new Error('JWT_SECRET is required in production'); })() : 'dev-secret-not-for-production'),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  databaseUrl: process.env.DATABASE_URL,
  oldDatabaseUrl: process.env.OLD_DATABASE_URL,

  // Defaults — overridden by system_config table at runtime
  defaults: {
    latesToAbsenceRatio: 3,
    halfDayDeductionRatio: 0.5,
    staleLeadHours: 24,
    defaultBufferThreshold: 30,
  },
};
