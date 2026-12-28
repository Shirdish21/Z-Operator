export interface BuiltinVocabEntry {
  term: string;
  category: "tech" | "website" | "tanglish" | "output" | "action";
  hints?: string;
}

export const BUILTIN_VOICE_VOCABULARY: BuiltinVocabEntry[] = [
  // Tech & Z-Operator terminology
  { term: "Gemini", category: "tech", hints: "often heard as jemini, jimini, jeminai" },
  { term: "Playwright", category: "tech", hints: "often heard as play right, plaivrait, playwrite" },
  { term: "Chromium", category: "tech", hints: "often heard as chrome ium, kroomium, chromium" },
  { term: "Firebase", category: "tech", hints: "often heard as fire base, phayarbeys, firebest" },
  { term: "Firestore", category: "tech", hints: "often heard as fire store" },
  { term: "DOM", category: "tech", hints: "Document Object Model; often heard as dom, d.o.m." },
  { term: "API", category: "tech", hints: "often heard as a.p.i., appy" },
  { term: "OAuth", category: "tech", hints: "often heard as o auth, oath, o-ath" },
  { term: "Excel", category: "output", hints: "often heard as x l, eksal, xl sheet" },
  { term: "XLSX", category: "output", hints: "Excel spreadsheet format" },
  { term: "CSV", category: "output", hints: "comma separated values" },
  { term: "JSON", category: "output", hints: "often heard as jason, j-son" },
  { term: "PDF", category: "output" },
  { term: "Z-Operator", category: "tech" },
  { term: "CAPTCHA", category: "tech", hints: "often heard as capcha, catcha" },
  { term: "MFA", category: "tech", hints: "multi-factor auth" },
  { term: "screenshot", category: "tech" },
  { term: "download", category: "action" },

  // Popular e-commerce & Google websites in India / Chennai
  { term: "Amazon", category: "website", hints: "amazon.in" },
  { term: "Flipkart", category: "website", hints: "often heard as flip card, phlipkart, flipcot" },
  { term: "Zepto", category: "website", hints: "often heard as jepto, zeptoe, septo" },
  { term: "Blinkit", category: "website", hints: "often heard as blink it, plinkit" },
  { term: "Swiggy", category: "website", hints: "often heard as swiggy, sviggi" },
  { term: "Zomato", category: "website", hints: "often heard as somato, jomato" },
  { term: "Myntra", category: "website", hints: "often heard as mintra, myntra" },
  { term: "Meesho", category: "website", hints: "often heard as misho, meeshu" },
  { term: "BigBasket", category: "website", hints: "big basket" },
  { term: "Croma", category: "website", hints: "chroma electronics" },
  { term: "Gmail", category: "website", hints: "g mail" },
  { term: "Google Drive", category: "website" },
  { term: "Google Docs", category: "website" },
  { term: "Google Sheets", category: "website" },
  { term: "YouTube", category: "website" },
  { term: "GitHub", category: "website" },
  { term: "LinkedIn", category: "website" },

  // Chennai-style colloquial Tanglish task phrases
  { term: "thedu / thedunga", category: "tanglish", hints: "search / please search" },
  { term: "paaru / paarunga", category: "tanglish", hints: "look / check / inspect" },
  { term: "eduthu kodu / edu", category: "tanglish", hints: "extract / fetch / collect" },
  { term: "pannu / pannunga", category: "tanglish", hints: "do / perform" },
  { term: "venum", category: "tanglish", hints: "want / needed" },
  { term: "vendam / vendaam", category: "tanglish", hints: "do NOT want (negation!)" },
  { term: "koodathu / panna koodathu", category: "tanglish", hints: "must NOT do (negation!)" },
  { term: "illama", category: "tanglish", hints: "without (negation!)" },
  { term: "pannathe / click pannathe / buy pannathe", category: "tanglish", hints: "do NOT do / do NOT click / do NOT buy (critical negation!)" },
  { term: "keela / kulla", category: "tanglish", hints: "below / under (price limit e.g. 1000 kulla = under 1000)" },
  { term: "mela", category: "tanglish", hints: "above / over (e.g. 4 star mela = above 4 stars)" },
  { term: "mattum", category: "tanglish", hints: "only" },
  { term: "cart-la podu", category: "tanglish", hints: "add to cart" },
  { term: "checkout pannathe", category: "tanglish", hints: "do NOT checkout / do NOT pay (critical negation!)" },
  { term: "roobai / ruba / rupees", category: "tanglish", hints: "INR currency (₹)" },
  { term: "aayiram / 1000", category: "tanglish", hints: "one thousand" },
  { term: "rendu aayiram / 2000", category: "tanglish", hints: "two thousand" },
  { term: "anjhu / anju / 5", category: "tanglish", hints: "five" },
  { term: "moonu / 3", category: "tanglish", hints: "three" },
  { term: "rendu / 2", category: "tanglish", hints: "two" },
  { term: "patthu / 10", category: "tanglish", hints: "ten" },
  { term: "aaru / 6", category: "tanglish", hints: "six" },
  { term: "ezhu / 7", category: "tanglish", hints: "seven" },
  { term: "ettu / 8", category: "tanglish", hints: "eight" },
  { term: "ombathu / 9", category: "tanglish", hints: "nine" },
  { term: "naalu / 4", category: "tanglish", hints: "four" },
  { term: "compare pannu", category: "tanglish", hints: "compare items" },
  { term: "export pannu / Excel-la kodu", category: "tanglish", hints: "export to Excel report" },
  { term: "save pannu", category: "tanglish", hints: "save / download file" },
];

export const KNOWN_SITE_URLS: Record<string, string> = {
  amazon: "https://www.amazon.in",
  "amazon.in": "https://www.amazon.in",
  "amazon.com": "https://www.amazon.com",
  flipkart: "https://www.flipkart.com",
  zepto: "https://www.zeptonow.com",
  blinkit: "https://blinkit.com",
  swiggy: "https://www.swiggy.com",
  zomato: "https://www.zomato.com",
  myntra: "https://www.myntra.com",
  meesho: "https://www.meesho.com",
  bigbasket: "https://www.bigbasket.com",
  croma: "https://www.croma.com",
  youtube: "https://www.youtube.com",
  github: "https://github.com",
  linkedin: "https://www.linkedin.com",
  gmail: "https://mail.google.com",
  "google drive": "https://drive.google.com",
  "google docs": "https://docs.google.com",
  "google sheets": "https://docs.google.com/spreadsheets",
  wikipedia: "https://en.wikipedia.org",
  "example.com": "https://example.com",
  "quotes.toscrape.com": "https://quotes.toscrape.com",
};

export function formatVocabularyForPrompt(
  customTerms: Array<{ term: string; category?: string; hints?: string | null }> = []
): string {
  const builtinLines = BUILTIN_VOICE_VOCABULARY.map((e) =>
    e.hints ? `- ${e.term} (${e.category}: ${e.hints})` : `- ${e.term} (${e.category})`
  );
  const customLines = customTerms
    .filter((c) => c && typeof c.term === "string" && c.term.trim())
    .map((c) =>
      c.hints
        ? `- ${c.term.trim()} (custom ${c.category || "term"}: ${c.hints})`
        : `- ${c.term.trim()} (custom ${c.category || "term"})`
    );
  return [...builtinLines, ...customLines].join("\n");
}
