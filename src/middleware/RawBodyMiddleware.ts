import { json } from 'body-parser'

// Reads the JSON body of every request (main.ts puts it in front of the whole app). Without it a POST arrives empty.
function rawBodyMiddleware() {
  return json()
}

export default rawBodyMiddleware
