// Spec 0080: `yarn test:db`, the tests that run raw SQL on a real Postgres. It needs Docker; `yarn test` never does.
module.exports = {
  ...require('./jest.config.js'),
  testMatch: ['**/*.db.spec.ts'],
  maxWorkers: 2,
  testTimeout: 30000,
  globalSetup: '<rootDir>/test-db/start.js',
  globalTeardown: '<rootDir>/test-db/stop.js',
}
