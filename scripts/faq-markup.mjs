// The home page's FAQ as structured data (schema.org FAQPage), so search engines and AI answer tools
// quote MesoVibe's own answers about bans, privacy and safety instead of paraphrasing them. The data
// is built from the visible questions and answers in web/index.html, never written by hand:
//
//   node scripts/faq-markup.mjs      rewrites the <script id="faq-data"> block after a FAQ edit
//
// scripts/site-assets.test.mjs fails when the block and the visible FAQ differ.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PAGE = fileURLToPath(new URL("../web/index.html", import.meta.url));
const BLOCK = /(<script type="application\/ld\+json" id="faq-data">)([\s\S]*?)(<\/script>)/;

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** An element's text as a reader sees it: tags dropped, entities decoded, spaces collapsed. */
function text(html) {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) => {
      if (name[0] === "#") return String.fromCodePoint(name[1] === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1)));
      return ENTITIES[name.toLowerCase()] ?? whole;
    })
    .replace(/\s+/g, " ")
    .replace(/ ([.,:;!?)])/g, "$1")
    .trim();
}

/** Every question in the FAQ section with its answer, in page order. */
export function faqFromHtml(html) {
  const faq = html.slice(html.indexOf('id="faq"'));
  const items = [];
  for (const [, body] of faq.matchAll(/<details[^>]*>([\s\S]*?)<\/details>/g)) {
    const question = body.match(/<summary><span>([\s\S]*?)<\/span>/);
    const answer = body.match(/<div class="answer">([\s\S]*)<\/div>\s*$/);
    if (question && answer) items.push({ question: text(question[1]), answer: text(answer[1]) });
  }
  return items;
}

/** The FAQPage object for the page's FAQ. */
export function faqJsonLd(html) {
  return {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: faqFromHtml(html).map(({ question, answer }) => ({
      "@type": "Question",
      name: question,
      acceptedAnswer: { "@type": "Answer", text: answer },
    })),
  };
}

/** The FAQPage object currently written into the page. */
export function writtenJsonLd(html) {
  const block = html.match(BLOCK);
  return block ? JSON.parse(block[2]) : null;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const html = readFileSync(PAGE, "utf8");
  const data = JSON.stringify(faqJsonLd(html), null, 2).replace(/\n/g, "\n  ");
  writeFileSync(PAGE, html.replace(BLOCK, `$1\n  ${data}\n  $3`));
  console.log(`Wrote ${faqFromHtml(html).length} questions to web/index.html (faq-data).`);
}
