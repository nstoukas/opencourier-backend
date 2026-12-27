module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  moduleDirectories: ['node_modules', 'src', 'test'],
  moduleNameMapper: {
    '^src/(.*)$': '<rootDir>/src/$1',
    '^@prisma/types$': '<rootDir>/prisma/client',
  },
  testMatch: ['**/*.active.spec.ts'],
  // Only turns TypeScript into JavaScript, one file at a time (tsconfig.jest.json). Types are checked once, by
  // `yarn typecheck`, not again by every test process: a third less CPU, and a one file run takes under a second.
  transform: { '^.+\\.tsx?$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.jest.json' }] },
  // On disk: Jest's own choice is /tmp, which is emptied at every restart, so everything was compiled again.
  cacheDirectory: '<rootDir>/node_modules/.cache/jest',
  // A fixed number of test processes, because Jest's default is one per CPU thread minus one (15 here). Measured
  // 2026-12-27, 608 files, compiled files kept: 2 took 90 s, 190 CPU seconds and 2.3 GB; 4 took 52 s, 214 and 3.7 GB.
  // 2 leaves room for the rest of the machine. `--maxWorkers=N` still overrides it.
  maxWorkers: 2,
  // testMatch: ['**/*.active.spec.ts', '**/*.integration.spec.ts'],
}
