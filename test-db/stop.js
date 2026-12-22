// Spec 0080: `yarn test:db` runs this once, after the last test (Jest's `globalTeardown`). It stops the container this
// run started, by its name, and Docker then removes it (`--rm`).
const { spawnSync } = require('child_process')

module.exports = function stop() {
  const name = process.env.TEST_DB_CONTAINER
  if (!name) return
  const { status, stderr } = spawnSync('docker', ['stop', '--time', '5', name], { encoding: 'utf8' })
  // Already gone is fine: its own time limit may have ended it.
  if (status !== 0 && !/no such container/i.test(stderr ?? '')) {
    console.error(`Could not stop the test database ${name}; it ends by itself within 15 minutes. ${stderr ?? ''}`)
  }
}
