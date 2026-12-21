// The public pages the backend serves itself (rules, description, the privacy notices): markdown made safe, inside one
// plain page with the instance's name and logo. Shared by InstanceDetailsPublicRestApiController and the privacy notice
// pages (spec 0078).
import { marked } from 'marked'
import sanitizeHtml from 'sanitize-html'
import { InstanceDetails } from 'src/shared-types/config'

// Markdown to HTML, then through the sanitizer, which strips anything that could run in the reader's browser.
// `images: false` drops pictures too (the privacy notices): a picture from another site would hand every reader's IP
// address to that site, on a page that tells them there is no tracking.
export async function markdownToSafeHtml(
  markdown: string | null | undefined,
  options: { images?: boolean } = {}
): Promise<string> {
  if (!markdown) return ''
  const html = await marked(markdown)
  const images = options.images !== false
  return sanitizeHtml(html, {
    allowedTags: sanitizeHtml.defaults.allowedTags.concat([...(images ? ['img'] : []), 'h1', 'h2', 'h3']),
    allowedAttributes: {
      ...sanitizeHtml.defaults.allowedAttributes,
      ...(images ? { img: ['src', 'alt', 'title'] } : {}),
      a: ['href', 'name', 'target', 'rel'],
    },
    allowedSchemes: ['http', 'https', 'mailto'],
  })
}

// Text put inside HTML as text, never as markup (an instance name with a < in it stays a name).
export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

// `content` is HTML already made safe (markdownToSafeHtml, or built from escaped parts). `language` sets the page's
// `lang`, so a screen reader reads Greek as Greek.
export function renderPublicPage(
  title: string,
  content: string,
  details: Pick<InstanceDetails, 'name' | 'imageUrl'>,
  language = 'en'
): string {
  const name = escapeHtml(details.name)
  return `
      <!DOCTYPE html>
      <html lang="${escapeHtml(language)}">
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>${name} - ${escapeHtml(title)}</title>
          <style>
            body {
              font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Roboto', 'Oxygen', 'Ubuntu', 'Cantarell', sans-serif;
              max-width: 900px;
              margin: 0 auto;
              padding: 40px 20px;
              line-height: 1.6;
              color: #333;
              background-color: #f9f9f9;
            }
            .container {
              background-color: white;
              padding: 40px;
              border-radius: 8px;
              box-shadow: 0 2px 8px rgba(0,0,0,0.1);
            }
            .header {
              display: flex;
              align-items: center;
              margin-bottom: 30px;
              border-bottom: 2px solid #eee;
              padding-bottom: 20px;
            }
            .logo {
              width: 60px;
              height: 60px;
              margin-right: 20px;
              border-radius: 8px;
              background-color: #f0f0f0;
              overflow: hidden;
              flex: 0 0 60px;
            }
            .logo img {
              width: 60px;
              height: 60px;
              object-fit: cover;
              border-radius: 8px;
            }
            .header-text h1 {
              margin: 0;
              font-size: 28px;
            }
            .header-text p {
              margin: 0px 0 0 0;
              color: #666;
              font-size: 16px;
            }
            .content {
              font-size: 16px;
              line-height: 1.8;
              color: #444;
            }
            .content h2, .content h3 { color: #222; }
            .content a { color: #0066cc; text-decoration: none; }
            .content a:hover { text-decoration: underline; }
            .content ul, .content ol { margin: 15px 0; }
            .content li { margin: 8px 0; }
            .notice-status { margin: 0 0 24px 0; padding: 12px 16px; border-radius: 6px; background-color: #f0f0f0; }
            .notice-status.draft { background-color: #fff4d6; font-weight: 600; }
            .notice-links { margin: 0 0 24px 0; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              ${
                details.imageUrl
                  ? `<div class="logo"><img src="${escapeHtml(details.imageUrl)}" alt="${name}"></div>`
                  : ''
              }
              <div class="header-text">
                <h1>${name}</h1>
                <p>${escapeHtml(title)}</p>
              </div>
            </div>
            <div class="content">
              ${content}
            </div>
          </div>
        </body>
      </html>
    `
}
