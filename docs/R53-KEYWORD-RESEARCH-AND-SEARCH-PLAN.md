# R53 — SEO / GEO / AEO research and implementation plan

Research reviewed: **26 November 2026**. Working market assumption: the existing English-language website serves international teams using their own email accounts. No local-office/location pages, translated pages or invented geographic business claims were created.

## What was researched

Qualitative search-result and public-page research, not access to a paid keyword-volume database. Search themes included “cold email software bring your own SMTP”, “email verification software”, “bulk email list verification”, Google AI Search requirements, search crawler access and Bing AI citation measurement. Exact search volumes, CPC, keyword difficulty and current Emavanta rankings were **not available** and are not fabricated. Priorities below combine product fit, search intent and specificity, not a claim of measured demand or ranking difficulty.

Public competitor pages establish terminology and search intent only. Their marketing claims, prices, guarantees, reviews and customer counts have NOT been copied into Emavanta copy or schema.

## Keyword-to-page map

| Priority | Topic / example searches | Search intent | Primary destination | Reason |
|---|---|---|---|---|
| P1 | email campaign software with own SMTP; bring your own SMTP campaign software; SMTP email campaign tool | Commercial / setup | `/features/campaigns`, `/guides/smtp-email-campaigns` | Direct fit with the product's customer-owned sending model |
| P1 | bulk email verification; email list verification; verify email list before sending | Commercial / workflow | `/features/verification` | Existing explicit verification workflow, not an invented capability |
| P1 | email verification vs bounce tracking; valid email still bounces; mailbox full soft bounce | Informational / troubleshooting | `/guides/email-verification-vs-bounce-tracking` | Specific answer gap tied to actual user questions and safe interpretation |
| P1 | email campaign metrics; estimated email delivery; sent vs delivered email; campaign bounce rate | Informational | `/guides/email-campaign-metrics`, `/features/analytics` | Explains the actual measurement model instead of promising inbox delivery |
| P1 | visual email template builder; HTML email template builder; upload images email template; personalization tokens email | Commercial / how-to | `/features/templates` | R51/R52 implemented capabilities with a concrete workflow |
| P2 | SMTP cold email software; email outreach software; personalized email campaigns | Commercial | `/features/outreach` | Broader and more competitive category terms; use naturally, not repeated stuffing |
| P2 | email campaign scheduling; email sending daily limits; email timezone scheduling | Setup | `/features/campaigns`, SMTP guide | Useful supporting terms for existing schedules and pacing |
| P2 | email verification credits; email verification pricing; SMTP campaign software pricing | Purchase | `/pricing` | Direct users to real current plans and separate verification packs |
| P2 | email follow up automation; email workflow software | Commercial | `/features/automation` | Existing product module; avoid unsupported AI-writer/lead-database claims |
| P2 | agency email campaign workspace; client email campaign management | Commercial | `/features/agency` | Existing agency/workspace positioning, without unverified comparison claims |
| P3 | Emavanta; Emavanta pricing; Emavanta verification; Emavanta SMTP | Navigational | Home, pricing and relevant feature | Consistent entity naming, canonical paths and site identity |

A machine-readable version is included as `R53-KEYWORD-MAP.csv`. Do not interpret P1 as low difficulty or guaranteed traffic.

## Implemented technical SEO

- Unique canonical-aware titles, descriptions, Open Graph and Twitter metadata for major public feature, guide, pricing, company and policy pages.
- A generated local 1200 × 630 PNG social-preview card; no external CDN/font dependency for generating the image.
- Stable Organization / WebSite IDs, SoftwareApplication on the homepage, Article and BreadcrumbList data on the guides. JSON-LD is escaped to prevent embedded closing-script injection. No fake reviews, invented ratings, pricing offers, certification badges or founder/person identities are added.
- A server-rendered guide hub and three substantive, statically generated guides. Direct answers, ordered checklists, comparison tables, relevant questions and product links are present in rendered HTML, not hidden crawler-only copy.
- Visible guide links from the homepage, feature pages and marketing footer. Canonical guide URLs are included in the sitemap. Guide reviewed dates are editorial values, not a fake “updated today” on every request.
- Existing dashboard and auth noindex remain; robots excludes private dashboard/API and authentication paths. Wildcard public access already covers Googlebot, Bingbot and search crawlers without a narrower bot-specific rule accidentally opening private paths.
- Optional ownership-verification environment values for Google Search Console / Bing Webmaster Tools. No invented verification token or claim of property ownership.
- Optional `/llms.txt` navigation summary of public product pages and metric definitions. It is not a robots permission file, not required for Google AI eligibility, and not a ranking guarantee.

## GEO and AEO approach

GEO means Generative Engine Optimization here, not a collection of fabricated location landing pages. AEO means presenting useful, extractable answers—not a separate secret ranking algorithm.

1. Use one clear product identity: Emavanta is software around customer-owned sending accounts, not a replacement email provider.
2. Answer real buyer and operator questions early in the page, with supporting detail below.
3. Explain important limits: verification does not guarantee delivery; Sent is acceptance; Delivered is estimated; mailbox reports may be delayed; tests/verification are not content sends.
4. Use crawlable internal links, headings, tables and honest entity/article schema.
5. Keep search access distinct from model-training permissions. OAI-SearchBot is a search crawler; GPTBot is a separate training preference. The site-wide wildcard policy has not been changed to opt out of previously allowed bots. Review policy with the owner if a different training preference is desired.
6. Do not promise a Google FAQ rich-result treatment. Visible questions remain useful, but FAQ rich-result eligibility has changed over time; R53 does not rely on it or emit marketing claims that schema guarantees a rich result.

## Primary guidance used

- Google Search Central, **AI features and your website**: https://developers.google.com/search/docs/appearance/ai-features — standard Search eligibility, snippet eligibility, crawl access and useful content; no extra AI-specific technical requirement.
- Google Search Central, **SEO Starter Guide**: https://developers.google.com/search/docs/fundamentals/seo-starter-guide — useful content, links, title/snippet guidance; no ranking benefit from a meta-keywords tag.
- Google Search Central, **Supported meta tags**: https://developers.google.com/search/docs/crawling-indexing/special-tags — supported preview/indexing controls; meta-keywords is not used for indexing/ranking.
- OpenAI crawler documentation: https://developers.openai.com/api/docs/bots — OAI-SearchBot search access and GPTBot training controls are independent; also consider edge/WAF access rather than robots alone.
- Bing Webmaster Blog, **Introducing AI Performance in Bing Webmaster Tools Public Preview**: https://blogs.bing.com/webmaster/2026/2/Introducing-AI-Performance-in-Bing-Webmaster-Tools-Public-Preview/ — cited pages, grounding queries and citation trends, with crawl preferences respected.

## Market-language sources reviewed

- https://coldmailer.ai/cold-email-software — category phrasing around cold email software / bring-your-own SMTP. This is a third-party marketing page, not independent evidence for outcomes.
- https://outsends.com/ — category phrasing around owned sending accounts and campaigns (search-result research).
- https://clearout.io/email-verifier/ — bulk email verifier / list verification wording and intent. Their numerical performance claims do not apply to Emavanta.
- https://hunter.io/email-verification-guide/best-email-verifiers/ — email-verification comparison terminology (search-result research).

## Required owner/deployment follow-through

1. Deploy the frontend with the real `NEXT_PUBLIC_SITE_URL`; never a localhost/example origin in production canonicals. Build-time environment must match deployment.
2. Confirm the public domain is not behind login, a staging noindex header or WAF challenge for intended crawlers. Robots is not authentication and does not override a blocked CDN.
3. Verify the actual property in Google Search Console and Bing Webmaster Tools; optional meta tokens are supplied by the owner. Submit `/sitemap.xml` after deployment and inspect representative URLs.
4. Validate structured data and actual rendered canonicals using the public deployment. No rich-result or AI-citation guarantee is made.
5. Review actual impressions, query/page coverage, conversion quality and AI referral/citation reporting where available. Establish a baseline before claiming uplift.
6. Use real customer evidence and independently verifiable expertise for future content; do not fabricate reviews, case studies or rankings.
7. Revisit the keyword map using Search Console data and a paid keyword tool if numerical demand/difficulty estimates are required. Consider a country/language-specific plan only after the owner specifies those markets.

No search-console login, sitemap submission, indexing request, live-domain deployment, ranking improvement or AI citation was performed/verified in this sandbox.
