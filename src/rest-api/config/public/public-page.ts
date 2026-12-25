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
    // `tel`: a phone number a reader can tap (row 408).
    allowedSchemes: ['http', 'https', 'mailto', 'tel'],
  })
}

// Text put inside HTML as text, never as markup (an instance name with a < in it stays a name).
export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

// Row 357: the look is the design system's (`design-system-new/opencourier/tokens.css` in the workspace), written out
// because the page loads nothing from anywhere else: a colour changed there is changed here by hand.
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
            * { box-sizing: border-box; }
            body {
              margin: 0;
              padding: 32px 16px 48px;
              font: 16px/24px ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
              color: #393938;
              background-color: #ffffff;
              overflow-wrap: break-word;
            }
            .container { max-width: 720px; margin: 0 auto; }
            .header {
              display: flex;
              align-items: center;
              gap: 16px;
              margin-bottom: 32px;
              padding-bottom: 24px;
              border-bottom: 1px solid #e9e7e2;
            }
            .logo img { display: block; width: 56px; height: 56px; object-fit: contain; border-radius: 10px; }
            .header-text { min-width: 0; }
            .header-text h1 { margin: 0; font-size: 24px; line-height: 32px; font-weight: 600; letter-spacing: -0.025em; }
            .header-text p { margin: 0; color: #62615f; }
            .content h1 { margin: 32px 0 8px; font-size: 24px; line-height: 32px; font-weight: 600; letter-spacing: -0.025em; }
            .content h2 { margin: 32px 0 8px; font-size: 18px; line-height: 28px; font-weight: 600; }
            .content h3 { margin: 24px 0 8px; font-size: 16px; line-height: 24px; font-weight: 600; }
            .content > :first-child { margin-top: 0; }
            .content p { margin: 0 0 16px; }
            .content a { color: inherit; text-decoration: underline; text-underline-offset: 4px; }
            .content a:focus-visible { outline: 2px solid #393938; outline-offset: 2px; border-radius: 6px; }
            .content ul, .content ol { margin: 0 0 16px; padding-left: 24px; }
            .content li { margin: 4px 0; }
            .content li > ul, .content li > ol { margin: 0; }
            /* A line indented by four spaces becomes a code block: it wraps like any other text. */
            .content pre { margin: 0 0 16px; font: inherit; white-space: pre-wrap; }
            .content code { font: inherit; }
            .content img { max-width: 100%; height: auto; }
            /* A wide table scrolls by itself, so the page never does. */
            .content table { display: block; max-width: 100%; overflow-x: auto; border-collapse: collapse; margin: 0 0 16px; }
            .content th, .content td { padding: 8px 12px; border: 1px solid #e9e7e2; text-align: left; vertical-align: top; }
            .content .notice-status { margin: 0 0 24px; padding: 12px 16px; border-radius: 10px; background-color: #f6f6f6; }
            .content .notice-status.draft { background-color: #fdf7dc; font-weight: 600; }
            .content .notice-links { margin: 0 0 24px; }
            @media print {
              .content table { display: table; }
              .content .notice-status { border: 1px solid #393938; }
            }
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
