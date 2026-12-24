import { existsSync, readFileSync } from 'fs'
import { parse } from 'dotenv'

// Spec 0107: the settings of the whole server in a test, set before anything reads them. No address here answers, so a
// stand in that was forgotten fails instead of reaching the dev machine's own services. Holds no test of its own.
//
// `@nestjs/config` keeps a value already set over the one in `.env`, so every name in it is emptied first.
if (existsSync('.env')) for (const name of Object.keys(parse(readFileSync('.env')))) process.env[name] = ''

Object.assign(process.env, {
  NODE_ENV: 'test',
  DB_URL: 'postgresql://nobody:nobody@127.0.0.1:1/none',
  REDIS_URL: 'redis://127.0.0.1:1',
  OSRM_URL: 'http://127.0.0.1:1',
  GEOCODER_URL: 'http://127.0.0.1:1',
  JWT_SECRET_KEY: 'test-login-secret',
  JWT_REFRESH_SECRET_KEY: 'test-refresh-secret',
  JWT_EXPIRATION: '1h',
  JWT_REFRESH_EXPIRATION: '1h',
  BCRYPT_SALT: '4',
  WEBHOOK_SECRET_KEY: 'test-webhook-secret-test-webhook-secret',
})
