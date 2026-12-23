const HTML_TAG = /<\/?[a-z][^>]*>/i;

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

type TextAttrs = { text: string; plain?: boolean };

export function isRichText(text?: string): boolean {
  return !!text && HTML_TAG.test(text);
}

/** The class for a text part, with a leading space, or "" when it needs none. */
export function richTextClass({ text, plain }: TextAttrs): string {
  return !plain && isRichText(text) ? " pws-text--rich" : "";
}

/** Headlines collapse line breaks by default; marked ones must keep them. */
export function headlineClass({ plain }: TextAttrs): string {
  return plain ? " pws-headline--plain" : "";
}

/**
 * The HTML to insert for a headline, heading or text part. Unmarked text is the Message author's
 * HTML and is returned as is; text marked `plain` is escaped, so it shows as sent.
 */
export function textHtml({ text, plain }: TextAttrs): string {
  return plain ? text.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]) : text;
}
