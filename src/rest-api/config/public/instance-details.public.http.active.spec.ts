import 'reflect-metadata'
import { INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import request from 'supertest'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { UserDomainService } from 'src/domains/user/user.domain.service'
import { InstanceDetailsPublicRestApiController } from './instance-details.public.rest-api.controller'
import { markdownToSafeHtml } from './public-page'

// Review of spec 0078 slice 4: pictures are dropped on the privacy notice pages only (a picture from another site would
// hand readers' IP addresses to it, on a page that says there is no tracking), and the about page escapes what admins typed.
const PICTURE_MARKDOWN =
  'before ![logo](https://tracker.example/pixel.png) after\n\n<img src="https://tracker.example/raw.png" alt="raw">'

describe('markdownToSafeHtml, pictures', () => {
  test('by default a markdown picture and a raw <img> are kept (rules and description pages)', async () => {
    const html = await markdownToSafeHtml(PICTURE_MARKDOWN)
    expect(html).toContain('<img src="https://tracker.example/pixel.png"')
    expect(html).toContain('<img src="https://tracker.example/raw.png"')
  })

  test('with images: false both are gone, and the words around them stay', async () => {
    const html = await markdownToSafeHtml(PICTURE_MARKDOWN, { images: false })
    expect(html).not.toMatch(/<img/i)
    expect(html).not.toContain('tracker.example')
    expect(html).toContain('before')
    expect(html).toContain('after')
  })

  test('with images: false the rest still works: headings, links and lists', async () => {
    const html = await markdownToSafeHtml('## Title\n\n- [a link](https://example.org)\n- item', { images: false })
    expect(html).toContain('<h2>Title</h2>')
    expect(html).toContain('<a href="https://example.org">a link</a>')
    expect(html).toContain('<li>item</li>')
  })

  test('with images: false script tags and javascript: hrefs are still stripped', async () => {
    const html = await markdownToSafeHtml('<script>alert(1)</script> <a href="javascript:alert(2)">x</a>', {
      images: false,
    })
    expect(html).not.toMatch(/<script|href="javascript:/i)
  })
})

describe('the instance pages over HTTP', () => {
  let app: INestApplication
  let details: Record<string, unknown>
  const HTML = { Accept: 'text/html' }

  beforeEach(async () => {
    details = { name: 'Co-op', link: 'http://localhost:3000', imageUrl: '' }
    const moduleRef = await Test.createTestingModule({
      controllers: [InstanceDetailsPublicRestApiController],
      providers: [
        { provide: ConfigDomainService, useValue: { instanceConfig: { getDetails: async () => details } } },
        { provide: UserDomainService, useValue: {} },
      ],
    }).compile()
    app = moduleRef.createNestApplication()
    await app.init()
  })
  afterEach(async () => {
    await app.close()
  })

  test.each(['rules', 'description'])('the %s page still allows pictures', async (page) => {
    details[page === 'rules' ? 'rulesContent' : 'descriptionContent'] = '![logo](https://example.org/a.png)'
    const res = await request(app.getHttpServer()).get(`/${page}`).set(HTML)
    expect(res.text).toContain('<img src="https://example.org/a.png"')
  })

  describe('the about page escapes what an admin typed', () => {
    test('the name, the link and the two URLs are text, never markup', async () => {
      details.name = 'A <script>alert(1)</script> Co'
      details.link = 'http://x.test/"><script>alert(2)</script>'
      details.privacyPolicyUrl = 'http://p.test/"><img src=x onerror=alert(3)>'
      details.termsOfServiceUrl = 'http://t.test/"><b>bold</b>'
      const res = await request(app.getHttpServer()).get('/about').set(HTML)
      expect(res.status).toBe(200)
      expect(res.text).not.toContain('<script>alert')
      expect(res.text).not.toContain('<img src=x')
      expect(res.text).not.toContain('<b>bold</b>')
      // Each value turns up with its characters made harmless, so a quote can't end the href early.
      expect(res.text).toContain('A &lt;script&gt;alert(1)&lt;/script&gt; Co')
      expect(res.text).toContain('href="http://x.test/&quot;&gt;&lt;script&gt;alert(2)&lt;/script&gt;"')
      expect(res.text).toContain('href="http://p.test/&quot;&gt;&lt;img src=x onerror=alert(3)&gt;"')
      expect(res.text).toContain('href="http://t.test/&quot;&gt;&lt;b&gt;bold&lt;/b&gt;"')
    })

    test('an ordinary instance still shows its name and links', async () => {
      details.privacyPolicyUrl = 'https://co-op.example/privacy'
      const res = await request(app.getHttpServer()).get('/about').set(HTML)
      expect(res.text).toContain('<h2>About Co-op</h2>')
      expect(res.text).toContain('<a href="http://localhost:3000" target="_blank">http://localhost:3000</a>')
      expect(res.text).toContain('href="https://co-op.example/privacy"')
    })
  })
})
