export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizeHeaderLine(input: string): string {
  return input.replace(/[\r\n]+/g, ' ').trim();
}

export function extractTemplateVariables(template: string): string[] {
  const found = new Set<string>();
  const regex = /\{\{\{?\s*([a-zA-Z0-9_.-]+)\s*\}?\}\}/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(template)) !== null) {
    found.add(match[1]);
  }
  return Array.from(found);
}

function lookupVariable(variables: Record<string, unknown>, key: string): string {
  if (Object.prototype.hasOwnProperty.call(variables, key)) {
    const val = variables[key];
    return val === null || val === undefined ? '' : String(val);
  }
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(variables)) {
    if (k.toLowerCase() === lower) {
      return v === null || v === undefined ? '' : String(v);
    }
  }
  return '';
}

export function renderSubjectTemplate(
  subjectTemplate: string,
  variables: Record<string, unknown>
): string {
  const rendered = subjectTemplate.replace(
    /\{\{\{?\s*([a-zA-Z0-9_.-]+)\s*\}?\}\}/g,
    (_full, key: string) => lookupVariable(variables, key)
  );
  return sanitizeHeaderLine(rendered);
}

export function renderBodyHtmlTemplate(
  bodyTemplate: string,
  variables: Record<string, unknown>
): string {
  // Triple braces {{{key}}} render raw string; double braces {{key}} escape HTML entities
  const withRaw = bodyTemplate.replace(
    /\{\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}\}/g,
    (_full, key: string) => lookupVariable(variables, key)
  );

  return withRaw.replace(
    /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g,
    (_full, key: string) => escapeHtml(lookupVariable(variables, key))
  );
}

export function htmlToPlainText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<\/li>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function wrapInEditorialEmailLayout(params: {
  bodyHtml: string;
  senderName: string;
  senderEmail: string;
  subject: string;
}): string {
  const safeSender = escapeHtml(params.senderName || params.senderEmail);
  const safeSubject = escapeHtml(params.subject);
  const year = new Date().getFullYear();

  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeSubject}</title>
</head>
<body style="margin:0;padding:0;background-color:#F7F6F3;color:#111111;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;line-height:1.65;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#F7F6F3;padding:36px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:620px;background-color:#FFFFFF;border:1px solid #EAEAEA;border-radius:10px;overflow:hidden;">
          <tr>
            <td style="padding:24px 32px 18px 32px;border-bottom:1px solid #EAEAEA;">
              <div style="font-size:12px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#787774;">
                ${safeSender}
              </div>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 32px 32px 32px;font-size:15px;color:#111111;line-height:1.7;">
              ${params.bodyHtml}
            </td>
          </tr>
          <tr>
            <td style="padding:18px 32px;background-color:#FBFBFA;border-top:1px solid #EAEAEA;font-size:12px;color:#787774;">
              Pesan ini dikirim oleh <strong>${safeSender}</strong> (${escapeHtml(params.senderEmail)}). &copy; ${year}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}
