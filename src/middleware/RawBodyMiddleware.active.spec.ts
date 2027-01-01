// Scope row 439: RawBodyMiddleware lost its Stripe raw-body hook, but it still parses every JSON
// request body over HTTP. Without it a JSON POST arrives at its handler with an undefined body.
import { Body, Controller, INestApplication, Post } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import request from 'supertest'
import rawBodyMiddleware from './RawBodyMiddleware'

@Controller('echo')
class EchoController {
  @Post()
  echo(@Body() body: unknown) {
    return { received: body }
  }
}

describe('rawBodyMiddleware over HTTP (row 439)', () => {
  let app: INestApplication

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [EchoController],
    }).compile()

    // `bodyParser: false` disables Nest's built-in parser so rawBodyMiddleware is the only JSON parser.
    app = moduleRef.createNestApplication({ bodyParser: false, logger: false })
    app.use(rawBodyMiddleware())
    await app.init()
  })

  afterAll(async () => {
    await app?.close()
  })

  it('delivers a JSON POST body to the route handler', async () => {
    const payload = { deliveryId: 'del-439', count: 2, nested: { area: 'Νέα Ιωνία' } }

    const res = await request(app.getHttpServer())
      .post('/echo')
      .set('Content-Type', 'application/json')
      .send(payload)

    expect(res.status).toBe(201)
    expect(res.body).toEqual({ received: payload })
  })

  it('delivers an empty JSON object as {}', async () => {
    const res = await request(app.getHttpServer())
      .post('/echo')
      .set('Content-Type', 'application/json')
      .send({})

    expect(res.status).toBe(201)
    expect(res.body).toEqual({ received: {} })
  })

  it('rejects malformed JSON with 400 instead of passing undefined to the handler', async () => {
    const res = await request(app.getHttpServer())
      .post('/echo')
      .set('Content-Type', 'application/json')
      .send('{not valid json')

    expect(res.status).toBe(400)
  })
})
