import 'dotenv/config';

const sensitivePrefixes = [
  'DARAJA_', 'MPESA_', 'SMTP_', 'CLOUDINARY_', 'FIREBASE_',
  'BONGA_', 'QSTASH_', 'UPSTASH_', 'GEMINI_', 'AT_',
];

const required = ['MONGO_URI', 'JWT_SECRET', 'ENCRYPTION_KEY', 'PORT', 'PHASE4_TEST_PASSWORD'];

const getDatabaseName = (mongoUri) => {
  const match = mongoUri.match(/^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]*)/i);
  return match?.[1] ?? '';
};

export const assertPhase4Environment = () => {
  const missing = required.filter((key) => !String(process.env[key] ?? '').trim());
  if (missing.length) {
    throw new Error(`Phase 4 environment is incomplete. Missing: ${missing.join(', ')}`);
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error('Phase 4 environment refuses NODE_ENV=production.');
  }

  const mongoUri = String(process.env.MONGO_URI).trim();
  const localMongo = /^mongodb(?:\+srv)?:\/\/(?:[^@/]+@)?(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\//i.test(mongoUri);
  const databaseName = getDatabaseName(mongoUri);
  if (!localMongo || !/(phase4|cert|test)/i.test(databaseName) || /(prod|live|production)/i.test(databaseName)) {
    throw new Error('Phase 4 environment requires a local MongoDB URI whose database name clearly identifies a test/certification database.');
  }

  const enabledIntegrations = sensitivePrefixes.filter((prefix) => Object.keys(process.env)
    .some((key) => key.startsWith(prefix) && String(process.env[key] ?? '').trim()));
  if (enabledIntegrations.length) {
    throw new Error(`Phase 4 environment refuses live integration configuration: ${enabledIntegrations.join(', ')}`);
  }

  const port = Number(process.env.PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('Phase 4 PORT must be an integer between 1024 and 65535.');
  }

  return { databaseName, port };
};

if (process.argv[1]?.endsWith('validatePhase4Env.mjs')) {
  const result = assertPhase4Environment();
  console.log(`Phase 4 environment accepted: local database ${result.databaseName}, port ${result.port}.`);
}
