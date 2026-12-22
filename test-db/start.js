// Spec 0080: `yarn test:db` runs this once, before any test (Jest's `globalSetup`). It starts a throwaway Postgres of
// its own in Docker, brings it to today's schema, and leaves its address in TEST_DB_URL. Plain JavaScript, because Jest
// loads it before the `src/...` import paths work.
const { execFileSync } = require('child_process')
const { randomBytes } = require('crypto')
const path = require('path')
const { Client } = require('pg')
const stop = require('./stop')
const { image, user, password, template } = require('./database.json')

const DOCKER_ANSWER_MS = 5000
const READY_MS = 30000
// The container ends by itself after this, so a run that was killed leaves nothing behind for long. It is also
// the longest a whole run may take: past it the server is gone and the tests left fail with connection errors. Raise it
// before `yarn test:db` comes near 15 minutes.
const LIFETIME_SECONDS = 900

// Runs a docker command and gives back what it printed. A failure throws, with docker's own words.
function docker(args, options = {}) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }).trim()
}

function refuseUnlessDockerAnswers() {
  try {
    // An older docker prints nothing here, instead of failing, when only the command is installed.
    if (docker(['info', '--format', '{{.ServerVersion}}'], { timeout: DOCKER_ANSWER_MS, killSignal: 'SIGKILL' })) return
  } catch {
    // Off, not installed, or too slow: one answer for all three, below.
  }
  throw new Error(
    'Docker is not running, so no database test ran. Start it, then run this again:\n' +
      '  systemctl --user start docker-desktop'
  )
}

function sayIfTheImageMustBeDownloaded() {
  try {
    docker(['image', 'inspect', image])
  } catch {
    console.log(`\nDownloading ${image}, about 800 MB. This happens once.`)
  }
}

// Starts it and gives back its id, which Docker prints.
function startContainer(name) {
  return docker([
    ...['run', '--detach', '--rm', '--name', name],
    // Its files live in memory: quick, and gone with the container.
    ...['--tmpfs', '/var/lib/postgresql/data', '--memory', '1g'],
    // Only this machine can reach it, on a free port that Docker picks.
    ...['--publish', '127.0.0.1::5432'],
    ...['--env', `POSTGRES_USER=${user}`, '--env', `POSTGRES_PASSWORD=${password}`, '--env', `POSTGRES_DB=${template}`],
    // `timeout` runs the server and ends it when the time is up. INT makes Postgres stop at once, open connections or not.
    ...['--entrypoint', 'timeout', image, '--signal=INT', '--kill-after=10', String(LIFETIME_SECONDS)],
    // Greek time on purpose: the backend keeps UTC by itself, and tests here fail if it stops (scope row 303).
    ...['docker-entrypoint.sh', 'postgres', '-c', 'fsync=off', '-c', 'TimeZone=Europe/Athens'],
  ])
}

function addressOf(name, database) {
  // `docker port` prints "127.0.0.1:49153".
  const [address] = docker(['port', name, '5432/tcp']).split('\n')
  return `postgresql://${user}:${password}@${address}/${database}`
}

async function query(connectionString, sql) {
  const client = new Client({ connectionString, connectionTimeoutMillis: 2000 })
  // A connection lost while waiting is already an answer below; without this line it would end the whole process.
  client.on('error', () => {})
  try {
    await client.connect()
    await client.query(sql)
  } finally {
    await client.end().catch(() => {})
  }
}

// Asked over TCP: over its own socket the image answers too early, during its first setup.
async function waitUntilItAnswers(name, connectionString) {
  const giveUpAt = Date.now() + READY_MS
  for (;;) {
    try {
      return await query(connectionString, 'SELECT 1')
    } catch (error) {
      if (Date.now() > giveUpAt) {
        throw new Error(
          `The test database did not answer within ${READY_MS / 1000} seconds (${error.message}). ` +
            `Its log:\n${logOf(name)}`
        )
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
}

// Postgres writes its log to the error output, so both are read.
function logOf(name) {
  try {
    return execFileSync('sh', ['-c', 'docker logs "$1" 2>&1', 'sh', name], { encoding: 'utf8' })
  } catch {
    return '(no log: the container is already gone)'
  }
}

// DB_URL is set for this one command only, so nothing else here ever learns it.
function migrate(url) {
  const root = path.resolve(__dirname, '..')
  try {
    execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      cwd: root,
      env: { ...process.env, DB_URL: url, CHECKPOINT_DISABLE: '1' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    throw new Error(`The migrations failed on the test database:\n${error.stdout}\n${error.stderr}`)
  }
}

module.exports = async function start() {
  refuseUnlessDockerAnswers()
  sayIfTheImageMustBeDownloaded()
  // The random part: two CI jobs that share one Docker can both be process 30.
  const name = `opencourier-test-db-${process.pid}-${randomBytes(4).toString('hex')}`
  // Outside the `try`: when this line fails there is no container of ours to stop. The id is kept, not the name, so
  // the stop below can never reach a container that another run started (row 304).
  process.env.TEST_DB_CONTAINER = startContainer(name)
  try {
    const server = addressOf(name, 'postgres')
    await waitUntilItAnswers(name, server)
    migrate(addressOf(name, template))
    // Every test's database is a copy of this one, and Postgres copies only a database nobody is connected to.
    await query(server, `ALTER DATABASE ${template} ALLOW_CONNECTIONS false`)
    // Jest hands this process's environment to its test processes.
    process.env.TEST_DB_URL = server
  } catch (error) {
    // Jest does not run the stop hook when this one fails.
    stop()
    throw error
  }
}
