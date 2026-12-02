process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'postgres://yc_app:app_pw@127.0.0.1:5432/yapecool_test';
process.env.MIGRATION_DATABASE_URL ??= 'postgres://yc_owner:owner_pw@127.0.0.1:5432/yapecool_test';
process.env.JWT_SECRET = 'test-jwt-secret-test-jwt-secret-1234567890';
process.env.APP_ENCRYPTION_KEY = 'test-encryption-key-test-encryption-key-12';
process.env.GOOGLE_CLIENT_ID = 'test-client.apps.googleusercontent.com';
process.env.LOG_LEVEL = 'silent';
