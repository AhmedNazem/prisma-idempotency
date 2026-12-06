module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/test/integration'],
  globalSetup: '<rootDir>/test/integration/setup.js',
  testTimeout: 60000,
};
