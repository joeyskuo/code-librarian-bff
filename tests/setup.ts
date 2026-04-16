process.env.NODE_ENV = "test";
process.env.ANTHROPIC_API_KEY ??= "test-anthropic-key";
process.env.CL_API_URL ??= "http://code-librarian.test";
process.env.CL_API_KEY ??= "test-cl-key";
process.env.REDIS_URL ??= "redis://localhost:6379/15";
process.env.CORS_ORIGINS ??= "http://localhost:5173";
process.env.LOG_LEVEL ??= "silent";
