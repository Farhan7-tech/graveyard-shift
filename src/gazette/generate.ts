/**
 * Renders the Gazette from scratch and writes gazette.html and gazette.md. Each file is written to a temporary
 * file in its directory and renamed, so a reader sees the old complete page or the new one. Both pages are
 * rendered before either is written: a failure while reading or rendering leaves the old files untouched.
 */
import { join, relative, sep } from "node:path";
import { redactDeep, redactSecrets } from "../env.js";
import { writeFileAtomic } from "../fs/atomic.js";
import { buildDocument } from "./build.js";
import { collectGazetteData, type GazetteOptions } from "./collect.js";
import type { GazetteDocument } from "./doc.js";
import { morningBrief } from "./morning.js";
import { readPublishContext, type PublishOptions } from "./publish.js";
import { renderHtml } from "./render-html.js";
import { renderMarkdown } from "./render-markdown.js";

export const GAZETTE_HTML = "gazette.html";
export const GAZETTE_MARKDOWN = "gazette.md";

export interface GenerateOptions extends GazetteOptions {
  /** Absolute output directory; the state directory when omitted. */
  readonly outDir?: string;
  /** Makes this a published edition: certificate links and replay commands follow what the repository holds. */
  readonly publish?: PublishOptions;
}

export interface GazetteFiles {
  readonly html: string;
  readonly markdown: string;
  readonly brief: string;
}

/** Path from the output directory to the state directory, URL-encoded, with a trailing "/" ("" when the same). */
export function hrefBaseOf(outDir: string, stateDir: string): string {
  const rel = relative(outDir, stateDir);
  if (rel === "") return "";
  return `${rel.split(sep).map(encodeURIComponent).join("/")}/`;
}

/** Both pages as text, from the state; nothing is written. */
export function renderGazette(options: GenerateOptions): GazetteFiles {
  const outDir = options.outDir ?? options.stateDir;
  // Redact every raw text value (spans, labels, captions, titles, hrefs) before rendering: once the renderers have
  // escaped it (Markdown turns "_" into "\_"), a secret no longer has the shape the patterns look for.
  const data = collectGazetteData(options);
  const publish = options.publish === undefined ? undefined : readPublishContext(options.publish, outDir, options.stateName, data.certificates.certificates);
  const doc = redactDeep(buildDocument(data, hrefBaseOf(outDir, options.stateDir), publish)) as GazetteDocument;
  // The second check: the rendered output is scanned again for anything the walk could not see.
  return { brief: morningBrief(data), html: redactSecrets(renderHtml(doc)), markdown: redactSecrets(renderMarkdown(doc)) };
}

/** Renders and writes both files; returns their paths. */
export function generateGazette(options: GenerateOptions): GazetteFiles {
  const outDir = options.outDir ?? options.stateDir;
  const files = renderGazette(options);
  const html = join(outDir, GAZETTE_HTML);
  const markdown = join(outDir, GAZETTE_MARKDOWN);
  writeFileAtomic(html, files.html);
  writeFileAtomic(markdown, files.markdown);
  return { html, markdown, brief: files.brief };
}
