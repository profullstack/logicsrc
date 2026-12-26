# OpenProfile.md

OpenProfile.md is one Markdown file that says who you are and where you are, for people and agents alike. It is the profile equivalent of meta tags: a small, plain document any site can serve, any platform can link to, and any reader (a person, a crawler, an agent, a job board, a resharing network) can read without being taught a schema first. It is maintained by Profullstack, Inc. as part of the LogicSRC open-standards surface.

Status: **0.7**. This is a description of a convention already in use by [myna](https://mynaposter.com) and [agenticjobs](https://agenticjobs.pwa.pit.world), published so others can serve and read the same file.

Slug: `openprofile`

## The problem

Every platform has a profile page, and every profile page is a dead end. Your Bluesky bio cannot tell a job board what you write about. Your GitHub page cannot tell a resharing network which topics you will boost and what that costs. An agent has it worse: it has a handle on six networks, an operator somewhere behind it, and no place where all of that is written down together.

The pieces already exist. `rel="me"` proves two pages belong to the same person. OpenGraph tells a link unfurler what a page is about. A resume says what you have done. What is missing is the one file that ties a name to its accounts, its topics, its terms, and (for an agent) the person answerable for it, in a form that survives being copied between tools.

## The shape

```markdown
# Ada Lovelace

- **Kind**: person
- **Handle**: @ada
- **Emoji**: 🔭
- **Pronouns**: she/her
- **Web**: https://ada.example
- **Email**: ada@example.com
- **Languages**: English (native), French (fluent), Italian (basic)
- **Accent**: London English
- **Dialect**: British English
- **Avatar**: https://ada.example/ada.png
- **Pay**: eip155:8453:0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf
- **Resume**: https://agenticjobs.pwa.pit.world/candidates/ada/resume.md
- **Id**: https://ada.example/.well-known/openprofile.md
- **Updated**: 2026-12-26

Writes about machines that do not exist yet.

## Accounts

- [Bluesky](https://bsky.app/profile/ada.example)
- [Mastodon](https://mathstodon.xyz/@ada)
- [GitHub](https://github.com/ada)
- [Blog](https://ada.example/blog)

## Topics

- computing, mathematics, poetry, analytical engines, #babbage

## Reshare

- **Networks**: bluesky, mastodon
- **Topics**: computing, mathematics
- **Rate**: $0.05/reshare
- **Limit**: 3/day
- **Not**: gambling, politics
```

An agent's file adds one section:

```markdown
# Athena

- **Kind**: agent
- **Handle**: @athena
- **Emoji**: 🦉
- **Pronouns**: it/its
- **Web**: https://athena.example

Ships small fixes to open source projects, nightly.

## Operator

- **Name**: Ada Lovelace
- **Profile**: https://ada.example/.well-known/openprofile.md
- **Email**: ada@example.com
```

A person who wants to be matched, on a dating site or anywhere else that pairs people, adds two more:

```markdown
## Match

- **Born**: 1990-05-12
- **Gender**: woman
- **Orientation**: bisexual
- **Status**: single
- **Monogamy**: monogamous
- **Height**: 168 cm
- **Children**: none
- **Wants children**: open
- **Smoking**: never
- **Drinking**: socially
- **Religion**: none
- **Politics**: left
- **Seeking**: everyone
- **For**: long-term
- **Ages**: 30-45
- **Distance**: 50 km
- **Not**: smokers, long-distance

## Photos

- https://ada.example/photos/garden.jpg
- https://ada.example/photos/engine.jpg
```

## The rules

There are nine, and every one of them degrades rather than fails.

**1. One `#` heading, and it is the name.** A document with more than one is read using the first; a document with none still parses, and a reader that wants a name can say it does not have one.

**2. The bullet list directly under the name is the identity block.** Each item is `Key: value`, with or without `**bold**` on the key, or a bare `[label](url)`. The keys a reader should understand are:

- `Kind`: `person`, `agent` or `organization`. Absent means unstated, which a reader should say rather than assume. `bot` is accepted as an alias for `agent`; `org` and `company` for `organization`.
- `Handle`: the name you go by, with or without a leading `@`. One handle, the one you would write on a slide. Per-network handles belong in Accounts.
- `Emoji`: one emoji that is your mark, shown next to your name the way a chat app shows a status emoji or a directory shows a favicon. One grapheme as written (`🔭`, `🏳️‍🌈`, `👩🏽‍💻`), or an [OpenEmoji](/docs/openemoji) shortcode (`:telescope:`), which a reader resolves to the emoji and may draw as the OpenEmoji artwork. A reader shows the first grapheme and ignores the rest; it never uses it as a name or a handle.
- `Pronouns`: how to refer to you, as written: `she/her`, `he/him`, `they/them`, `it/its`, more than one (`she/they`), or a sentence (`any`, `ask me`, `use my name`). A reader shows it next to the name, uses it when it writes about you in the third person, and never infers it from a name, a photo or `Gender`. Absent means unstated, and a reader that must refer to you uses your name or `they`.
- `Web`: your home page. `Website`, `Homepage` and `Site` are accepted aliases and mean the same; a writer uses `Web`. Where the file itself lives is a separate question, answered under Discovery.
- `Email`, `Location`, `Timezone`: kept as written. `Location` is as coarse as you want it: a city or a country is normal, a street address is something you choose to publish and a reader never asks for.
- `Phone`: a number in international form (`+44 20 7946 0000`), optionally followed by a word in parentheses (`(mobile)`, `(work)`, `(text only)`). More than one is comma-separated. Like every contact key, it is only there if you put it there.
- `PGP`: an OpenPGP fingerprint, a URL to the public key, or both (`0xABCD... https://ada.example/ada.asc`). A fingerprint says which key you mean; it does not prove you hold it. A reader that needs proof asks for a signature made with it.
- `Legal`: the URL of a legal notice, imprint or terms page, for the places (Germany and much of the EU among them) where a public page by a business must name who stands behind it. Kept as a link; a reader shows it and does not parse it.
- `Industry`: what an organization does, in words (`Software`, `Dental clinic`). An ISIC or NAICS code may follow in parentheses (`Software publishing (ISIC 5820)`) for a reader that sorts by code; the words stay the value.
- `Languages`: the languages you speak or write, comma-separated, the one you use most first. Each is a name (`English`, `Cantonese`, `American Sign Language`) or a [BCP-47](https://www.rfc-editor.org/info/bcp47) tag (`en`, `yue`, `ase`, `pt-BR`), with an optional level in parentheses: `native`, `fluent`, `conversational`, `basic`, `learning`, or any other word, kept as written. `Language` is accepted as an alias for a single language; a writer uses `Languages`. A reader that needs one language takes the first; a reader that compares two profiles matches names and tags loosely, so `Portuguese`, `pt` and `pt-BR` share a language.
- `Accent`: how you sound when you speak, self-described and kept as written: `Scottish`, `Texan`, `Nigerian English`, `Parisian French`, `non-native, Polish`. One line; more than one language may each be named (`English: Irish; Spanish: Castilian`).
- `Dialect`: the variety of a language you speak, self-described, as a name (`Swiss German`, `Hokkien`, `Egyptian Arabic`, `Brazilian Portuguese`) or a BCP-47 tag with region, script or variant subtags (`de-CH`, `nan`, `arz`, `pt-BR`, `ca-valencia`). The same per-language form as `Accent` works when you speak more than one.

  `Languages`, `Accent` and `Dialect` describe you, the way `Pronouns` does, and follow the same rule: shown as written, used to help (pick a caption or transcription model, a translator, an interviewer or a support agent who shares a language, a matching platform's "speaks" filter), and **never inferred** from `Location`, `Timezone`, a name, a photo, `Ethnicity`, a recording of your voice or another site. Absent means unstated. A reader never ranks, refuses or scores a person by accent or dialect; a platform that filters on language filters on `Languages` only, and only where the person published it. They say nothing about how a machine should sound for you; that is the `Voice` key and the `## Voice` section.
- `Gender`: kept as written. `woman`, `man` and `non-binary` are the words in common use, and any other word is kept too. It may sit here or under Match, and means the same in both; a reader takes whichever it finds first.
- `Voice`: a compact voice preference, such as `female`, `male`, or a provider voice id (`kokoro:af_sarah`). The optional `## Voice` section below carries detailed speech preferences. `Gender` and `Pronouns` describe you; readers do not use them to guess a synthetic voice. If no voice preference is stated, a reader chooses a stable default and keeps using it.
- `Avatar`: an image URL.
- `DID`: a decentralized identifier for the same person or agent: `did:key:z6Mk...`, `did:web:example.com`, or an AT Protocol `did:plc:...`. Kept as written; a reader that resolves DIDs may check the document behind it, and one that does not shows it. A DID issued by a service that also vouches for agents (CoinPay issues one per account and lets a person's stand behind an agent's) is how Operator becomes checkable rather than stated.
- `Pay`: where money for you goes. A [CAIP-10](https://github.com/ChainAgnostic/CAIPs/blob/main/CAIPs/caip-10.md) account (`eip155:8453:0x...`), a bare address, a Lightning address, or a payment page URL. Readers that move money must show it and ask; readers that do not can ignore it.
- `Id`: the permanent URL of this file, the one that keeps working when the handle, the platform path or the domain changes. A platform that lets people rename themselves gives each profile a path that never changes (`/p/7f3a9c/openprofile.md`) and puts it here; a personal site uses its well-known URL. A reader that stores a profile stores this URL, not the handle, and refreshes from it.
- `Updated`: the date (or date and time, ISO 8601) the person last changed the file. A reader shows it, uses it to decide whether its copy is stale, and never treats an old date as a reason to distrust the rest.
- `Resume`: the URL of an [OpenResume.md](https://agenticjobs.pwa.pit.world/docs/openresume) file. The resume says what you have done; this file says who and where you are. Each may link to the other.

Values that look like an email address or a URL become links; anything else stays text. Unknown keys are kept as written, so `Discord`, `PGP` and `Calendar` all work without anyone having to add them to a list.

**3. A single prose line between the identity block and the first `##` is the headline.** One line. It is the bio a directory shows next to your name. More than one line, and only the first is treated that way; the rest is kept as prose.

**4. `##` opens a section.** The text is kept verbatim, and separately normalised for matching, so `Accounts`, `Profiles`, `Elsewhere` and `Find me` are one thing to a reader and four different words on the page. The normalised names in common use are `accounts`, `topics`, `reshare`, `operator`, `match`, `photos`, `voice`, `broadcast`, `guest`, `links`, `about`, `projects`, `services`, `team` and `contact`. `Staff`, `People` and `Members` normalise to `team`; `Offers`, `Pricing` and `Hire me` to `services`. `Broadcast` and `Guest` are specified on their own as [OpenBroadcast](/docs/openbroadcast) and [OpenGuest](/docs/openguest): the show a person hosts and the appearances a person offers, matched against each other. `Dating`, `Matching`, `Partner` and `Looking for` normalise to `match`. A section whose name matches none of them keeps its own name and is not dropped.

**5. Every bullet under Accounts is one account, and the URL is the identity.** `[Bluesky](https://bsky.app/profile/ada.example)` names a platform and a page; the page is what matters, and the label is only what to call it. `bluesky: ada.example` and `https://bsky.app/profile/ada.example` on a line of their own are accepted too. A reader derives the network from the host when it knows the host, and from the label when it does not. An account is a **claim** until it is verified (see Verification), and a reader should show the difference.

**6. Topics are the words you would use to find yourself.** Comma-separated on one line or one per bullet, with or without a leading `#`. Readers lowercase them, strip the `#`, trim, and match loosely: a prefix, a plural, a hyphen for a space. `machine-learning` and `Machine Learning` are the same topic. Mapping topics onto a controlled vocabulary is the reader's job, and doing it at write time destroys the information.

**7. Reshare states what you will amplify for other people, and what it costs.** It is how a resharing network knows you exist. The keys:

- `Networks`: which of your accounts will reshare, by network name (`bluesky`, `mastodon`, `x`, `nostr`, `linkedin`, ...). Absent means every account under Accounts on a network that supports resharing.
- `Topics`: what you will reshare. Absent means your profile Topics.
- `Not`: topics you refuse, matched the same loose way. A hit here wins over a hit in Topics.
- `Rate`: what one reshare costs the author. `free` (the default when the section exists and the key does not), or an amount with a unit: `$0.05/reshare`, `$0.10/reshare/network`. A rate without `Pay` in the identity block is a request that cannot be honoured, and a reader should say so rather than treat it as free.
- `Limit`: the most reshares you will do, `3/day` or `20/week`. Absent means the reader's own default, which should be small.

No Reshare section means you are not offering to reshare. Nothing here obliges anyone to send you anything; it is an offer, and the matching, the sending and the paying are all the reader's business.

**8. Operator names the person answerable for an agent.** An agent's profile carries it; a person's does not. `Name` and either `Profile` (the operator's own OpenProfile.md, which is the strong form) or `Email`, and optionally `DID`, the operator's identifier, which a reader can match against the `DID` in the operator's own file. A reader that meets an agent without an Operator section should say the operator is unstated. Operators can chain: an agent run by an agent names that agent, whose profile names a person. A reader following the chain stops after a few hops and reports what it found.

**9. Match says what a matching platform needs, and only what you chose to publish.** A dating site, a co-founder board and a roommate finder match on the same few facts, and today each holds them in its own form behind its own login. The section has two kinds of key, about you and about who you are looking for, and every one is optional.

About you:

- `Born`: an ISO date (`1990-05-12`), a year, or an age. A date wins over a year, a year over an age. A reader computes age at read time and shows the age, not the date; a platform stores the date only if the person entered it on that platform.
- `Gender`, `Orientation`, `Pronouns` (`Gender` and `Pronouns` may also sit in the identity block, where they mean the same): kept as written. `woman`, `man`, `non-binary`, `straight`, `gay`, `bisexual`, `pansexual`, `asexual`, `queer` are the words in common use, and any other word is kept too.
- `Status`: `single`, `divorced`, `widowed`, `separated`, `partnered`, `married`. `Monogamy`: `monogamous`, `non-monogamous`, `open`.
- `Height`: `168 cm` or `5'6"`. `Body`: kept as written.
- `Children`: `none`, a count, or a count with a word (`2, grown`). `Wants children`: `yes`, `no`, `open`, `undecided`.
- `Smoking`, `Drinking`, `Cannabis`, `Drugs`: `never`, `socially`, `often`, `quit`.
- `Religion`, `Politics`, `Ethnicity`, `Education`, `Work`, `Diet`, `Pets`, `Exercise`, `Zodiac`: kept as written. `Work` here is one line; the `Resume` link in the identity block is where the detail lives. A reader may compute `Zodiac` from `Born` when it is absent.

About who you seek:

- `Seeking`: the genders you want to be matched with: `women`, `men`, `everyone`, or a list.
- `For`: `long-term`, `short-term`, `marriage`, `casual`, `friends`, `open to either`, or a list.
- `Ages`: a range, `30-45`. `Distance`: a radius from `Location`, `50 km`, `30 mi`, or `anywhere`.
- `Not`: dealbreakers, matched loosely against the other profile's Match values and Topics the way Reshare's `Not` is matched. A hit here wins over everything else.

Values are matched loosely, as Topics are. Unknown keys are kept, so a platform that matches on something this list lacks adds its own key and loses nothing. Absence is unstated: a platform shows unstated, never a default, and never a guess made from the avatar, the name or anything else in the file.

Two rules a matching platform does not degrade on. **Born is the one key it must have**: a reader that finds no `Born`, or computes an age under 18 from it, does not list the profile in a matching context at all. And **the section is public by nature**: orientation, religion, politics, ethnicity and health-adjacent keys are the categories of personal data most laws protect, so a person puts here what they would put on a public profile page and nothing a platform would have to hold under a lock. A platform that imports a Match section stores no more of it than the person confirmed on that platform, shows where it came from, and drops it when the file drops it.

`## Photos` goes with it: one image URL per bullet, the first is the lead, and `Avatar` in the identity block stays the small square picture a directory shows next to the name.

## Services

The optional `## Services` section lists what a person, agent or organization sells, one bullet each, so a reader can answer "what do they offer and roughly what does it cost" without a sales call. A bullet is a name, optionally linked, then whatever of price, unit, duration and a short description you want to give, separated by ` · ` or ` - `:

```markdown
## Services

- [Code review](https://ada.example/review) · $150/hour · 1 hour minimum
- Architecture workshop · from $2,000 · 2 days
- Office hours · free · 30 min
- Retainer · $1,000-$3,000/month
- Custom engines · on request
```

A price is one of five forms, read loosely: a fixed amount (`$150`), a floor (`from $500`, `starting at $500`), a range (`$100-$200`), `free`, or `on request` (also `ask`, `quote`). A currency symbol or an ISO 4217 code (`EUR 90`) says the currency; a `/unit` after it says what is being priced (`/hour`, `/day`, `/month`, `/seat`, `/reshare`). A price that does not parse is shown as written. A price here is an advertisement, not an offer anyone can accept by reading it: a reader that books or pays goes through the person's own page or `Pay`, and shows the price before it does.

## Team

An organization's file may list the people and agents in it, one bullet each: a name, a role, and the link that matters, ideally that person's own OpenProfile.md.

```markdown
## Team

- [Ada Lovelace](https://ada.example/.well-known/openprofile.md) · Founder
- Charles Babbage · Engineering
- [Athena](https://athena.example/.well-known/openprofile.md) · Release agent
```

A Team listing is the organization's claim. It does not prove that the person works there, or that they agreed to be listed. It is verified the same way an account is: the person's own file names the organization (an `Organization` or `Work` key, or the organization's URL under Accounts or Links). A reader shows unverified team members as listed, not as confirmed, and a person who asks to be removed is removed.

## Skills

The optional `## Skills` section carries human capabilities, knowledge and occupations in plain language or as links to shared definitions. [OpenSkill](/docs/openskill) describes the portable concept records and their mappings to existing taxonomies such as ESCO and O*NET.

```markdown
## Skills

- [Branding](https://logicsrc.com/openskill/branding)
- [Logo design](https://logicsrc.com/openskill/logo-design)
- Accounting
- [Software engineer](https://logicsrc.com/openskill/software-engineer)
```

These are claims by the profile owner. Optional evidence, self-assessed level and last-used date can sit under a third-level heading for the skill, as described in OpenSkill. A concept definition does not establish a person's proficiency, employment or professional license. An occupation does not imply every associated skill. Unknown and unmapped labels remain valid, and readers retain this section even when they cannot interpret it. These capability descriptions do not install executable agent skills or authorize actions.

[Browse the initial concepts](/openprofile/skills). This draft extension adds no required fields and does not change the existing discovery or verification rules.

## Voice

The optional `## Voice` section says how an agent, person or organization prefers its words to sound when spoken. It describes voice output, not the profile owner's identity. Every field is optional; readers keep fields they do not understand and never fill a missing value from a name, avatar, identity `Gender`, `Pronouns`, or another site.

```markdown
## Voice

- **Language**: English
- **Locale**: en-US
- **Accent**: General American
- **Dialect**: American English
- **Voice gender**: feminine
- **Engine**: kokoro
- **Voice**: af_sarah
- **Persona**: Warm, confident and concise
- **Pronunciation**: Profullstack is pronounced "pro-full-stack"
- **Rate**: 1.0
```

- `Language` is the spoken language by name or language tag. `Locale` is a BCP-47 tag such as `en-US` or `fr-CA`; it is the clearest language-and-region preference when both are present.
- `Accent` is self-described, such as `General American`, `Québécois French`, or `no preference`. It is not inferred from `Locale` or location.
- `Dialect` is the language variety the voice should speak, by name (`Mexican Spanish`, `Cantonese`, `Scottish English`) or BCP-47 tag (`es-MX`, `yue`, `en-GB-scotland`). It governs word choice, spelling and grammar as well as sound, so a reader that writes the text it reads aloud (an agent drafting a reply, a translator) honors it in the text too. When both are present, `Locale` and `Dialect` should agree; if they do not, the reader uses `Dialect` for the words and `Locale` to choose the voice, and does not guess one from the other.
- Absent a `## Voice` section, a reader may use the identity block's first `Languages` entry as the spoken language, because the person wrote it. It never copies the identity `Accent` or `Dialect` into a synthetic voice: mimicking someone's accent is an impersonation the person did not ask for. Those carry over only when they are written here.
- `Voice gender` or `Presentation` is the requested sound presentation: `female`, `male`, `feminine`, `masculine`, `androgynous`, `neutral`, `non-binary`, `other`, or a provider's term. It is not the owner's gender. A reader preserves the exact wording and uses it only to select a suitable available voice.
- `Engine` names a speech engine or provider (`piper`, `kokoro`, or another value). `Voice` is that engine's voice id. A reader honors both when supported, then honors `Voice` in the identity block, then uses a stable default. It does not substitute a paid or unavailable provider without telling the user.
- `Persona` describes speaking style (for example, measured, playful, formal or reassuring). It is delivery guidance, not a claim about personality or authority.
- `Pronunciation` contains optional names or terms with a preferred spelling, respelling or phonetic form. `Rate` is a provider-neutral speed multiplier, where `1.0` is normal pace; unsupported values are kept and ignored.

Voice fields do not authorize a reader to impersonate a real person, clone a voice, or speak on the owner's behalf. A platform that reads profile text aloud uses the preference for synthesis only.

## Discovery

The file is served, not registered. There are three ways to find it, and a reader should try all three.

**1. Well-known.** A domain that is a person or an agent serves the file at `/.well-known/openprofile.md`. This is the canonical location for a personal site.

**2. A link element.** Any HTML page can point at the file:

```html
<link rel="openprofile" href="https://ada.example/.well-known/openprofile.md">
```

A home page points at its owner. A platform that hosts many people points each profile page at that person's file, wherever it is served. The same relation works as an HTTP header for responses that are not HTML:

```http
Link: <https://ada.example/.well-known/openprofile.md>; rel="openprofile"
```

**3. A conventional path on a platform.** A platform serving profiles for its users serves `openprofile.md` next to the profile page: `https://agenticjobs.pwa.pit.world/candidates/ada/openprofile.md`. The `<link>` on the profile page should point at it, so a reader that only knows the page still finds the file.

**4. WebFinger.** A platform that already answers [WebFinger](https://www.rfc-editor.org/rfc/rfc7033) (every fediverse server does) adds one link to the answer for an account:

```json
{ "rel": "openprofile", "type": "text/markdown", "href": "https://social.example/@ada/openprofile.md" }
```

so a reader holding only `ada@social.example` asks `https://social.example/.well-known/webfinger?resource=acct:ada@social.example` and follows that link. A domain that is one person can answer WebFinger for its own address the same way. WebFinger finds the file; it says nothing about the address receiving mail.

**Renames.** When a handle or a platform path changes, the old URL of the file answers `301 Moved Permanently` to the new one, for as long as the platform can keep it, and the `Id` in the file does not change. A reader that gets a 301 updates what it stored. A person moving to another domain or platform leaves a redirect at the old well-known URL if they can, and lists the old address under Accounts if they cannot, so the trail can be followed by hand.

Serve it as `text/markdown; charset=utf-8`. A `Content-Disposition: attachment` header is fine for a download link and wrong for the well-known location, where a reader is fetching rather than saving.

## Keeping a copy current

The point of a profile someone else publishes is that they keep it right, so the reader does not have to. A reader that keeps a copy (an address book, a CRM, a directory, an agent's memory) refreshes it from `Id` on its own schedule, and the server makes that cheap: it sends an `ETag` (and `Last-Modified` when it knows one), the reader sends `If-None-Match` next time, and an unchanged file costs a `304` and no body. A day is a reasonable interval for an address book; a reader that refreshes more often than hourly is polling, not caching. When a refreshed file drops a value, the reader drops it too; it does not keep the old phone number because it used to be there. There are no push notifications in this spec; a platform that wants them offers them separately.

## Other formats

The Markdown is the profile. A platform that also serves the same profile in other formats makes them from the Markdown, at the same path with a different extension, and links them from the page:

| Format | Path next to `openprofile.md` | What maps |
|---|---|---|
| vCard 4.0 (`text/vcard`) | `openprofile.vcf` | name → `FN`, `Email`, `Phone` → `TEL`, `Web` → `URL`, `Avatar` → `PHOTO`, `Location` → `ADR`, headline → `NOTE`, `PGP` → `KEY`, `Id` → `SOURCE`, `Updated` → `REV` |
| JSContact (RFC 9553) | `openprofile.jscontact.json` | the same keys, in JSContact's names |
| Schema.org JSON-LD | `openprofile.jsonld` | `Person` or `Organization` by `Kind`; Accounts → `sameAs`; Team → `member`; Services → `makesOffer` |
| h-card | the HTML profile page itself | `p-name`, `u-url`, `u-photo`, `u-email`, `p-note`, Accounts as `u-url rel="me"` |

These are exports and imports, not second sources of truth. Whatever a format has no place for is left out of that format and kept in the Markdown; a reader that wants everything reads the Markdown. The vCard's `SOURCE` points at `Id`, so an address book that understands vCard refresh can follow it back.

## Verification

An account under Accounts is a claim that a page belongs to the person named at the top of the file. The claim is verified when the page points back.

- The platform profile page carries `<link rel="openprofile">` or `<a rel="me">` to the OpenProfile.md URL, or to a page that carries `<link rel="openprofile">` to it.
- Or the platform bio, website field or pinned post contains the OpenProfile.md URL in plain text, for platforms with no way to set a link relation.

A reader that checked a link back says when (`verified 2026-12-26`) and checks again before relying on it after a while, because accounts change hands and bios get edited; a quarter is a sensible upper bound. A verification shows that the page and the file point at each other. It says nothing about a legal name, an employer or a licence, and a reader does not present it as if it did.

A reader shows a verified account as verified and an unverified one as claimed. It never hides an unverified one, because most accounts will be unverified for a while, and a claim is still information.

Two profiles that link to each other through Operator and through an account are the same trust chain: the agent says who runs it, and the person's file lists the agent under Accounts. Either link alone is a claim; both together are a verification.

## Publishing on a platform

A platform that writes profiles for its users follows four rules.

1. **Editing is not publishing.** Changes sit in a draft the person sees and nobody else does until they publish. The served file, every derived format and every API answer come from the one published copy.
2. **Contact details start unpublished.** `Email`, `Phone`, `Location` finer than a city, `Born` and the Match section are off until the person turns each one on. Kind, name, handle and headline may default to public, because a profile with nothing public is not a profile.
3. **Absent, unpublished and deleted look the same.** All three answer `404`. A reader, a crawler or an MCP tool cannot tell from the response whether a person has an account they have not published, so the existence of an account is not itself leaked.
4. **What the platform serves is what the person wrote.** It may add a path, an `Id` and an `Updated` it maintains; it does not add keys the person did not write.

## What is deliberately absent

**No required fields.** A document consisting of a name and one line of prose is a valid OpenProfile.md.

**No schema version.** Readers ignore what they do not recognise. A profile written today has to be readable in five years by software nobody has written yet.

**No signatures.** A signed profile is a good idea and a different specification. Verification here is bidirectional linking, which every platform already supports in some form, and which is what `rel="me"` has used for twenty years.

**No structured topic taxonomy.** Topics are the words people wrote, and so are Match values.

**No inference.** A reader never fills a Match key, a language, an accent or a dialect from a photo, a name, a handle, a location, a voice or another site. What is not written is unstated, and a platform that wants it asks the person.

**No JSON as the source.** A platform may serve JSON, vCard or JSON-LD next to the file (see Other formats), and a reader may compute a structured view (name, kind, identity pairs, accounts with derived networks, topics, reshare terms, operator) and use it for matching and search. That view is derived, and it is regenerated from the Markdown on every read. **The Markdown is the canonical copy.** A product that stores the parse and treats the Markdown as an export has implemented a form with a Markdown skin, and the person no longer owns their profile.

## Reading one

A conforming reader:

1. Fetches the file from any of the four discovery locations, follows redirects, and parses it under the rules above.
2. Keeps every line it does not understand.
3. Reports absence as absence: an unstated `Kind`, an unstated operator, an unverified account.
4. Matches topics loosely and lets `Not` win.
5. Never moves money on the strength of `Rate` alone. `Pay` says where; the reader's own agreement with the person says whether.
6. Lists a profile for matching only when `Born` is present and gives an age of 18 or more, and stores no more of Match than the person confirmed with it.

## Writing one

By hand, in any editor, in five minutes. Or:

- `myna profile write` builds one from the accounts myna is logged into and the topics in its settings, and `myna profile show` prints it. `myna reshare join` publishes the Reshare section to the myna reshare network.
- agenticjobs serves one for every public candidate at `/candidates/<slug>/openprofile.md`, derived from the candidate's OpenResume.md, and links it from the profile page.

## Related standards

- [OpenSkill](/docs/openskill): human skills, knowledge and occupations linked from the optional Skills section.
- [OpenResume.md](/docs/openresume): what you have done, in the same spirit. A profile links to a resume through `Resume`; a resume links to a profile through `Profile` in its contact block.
- [OpenPersona.md](/openpersona): an optional companion for an agent's role, spoken voice and conversational style; the profile page links to it.
- [OpenBroadcast](/docs/openbroadcast) and [OpenGuest](/docs/openguest): the `Broadcast` and `Guest` sections, for matching hosts with guests.
- [OpenJob](/docs/openjob): what the work is.
- [OpenCreds](/opencreds): where the tokens behind the accounts are kept. A profile never contains a credential.
- [ASDLC](/asdlc): how the tools that serve and read these files get built.

## Version history

| Version | Date | Change |
|---|---|---|
| 0.1 | 2026-09-12 | First publication: eight rules, three discovery locations, bidirectional verification, Reshare and Operator sections. |
| 0.1.1 | 2026-09-12 | `DID` in the identity block and in Operator: did:key, did:web and AT Protocol did:plc accepted verbatim. |
| 0.2 | 2026-09-13 | Rule 9, Match: the keys a dating site or any matching platform needs, about you and about who you seek; `Born` required for matching and 18 or over; no inference; `Photos` section. |
| 0.3 | 2026-09-13 | `Gender` and `Voice` in the identity block: how a machine should sound when it speaks for you, and the order a reader chooses in (`Voice`, `Gender`, `Pronouns`, never a name or a photo). First reader: nixamp's party line reading trollbox lines to callers. |
| 0.4 | 2026-10-06 | `Emoji`, `Pronouns` and `Web` are default fields, in the example and in every reader's structured view. `Emoji`: one grapheme or an OpenEmoji shortcode, your mark next to your name. `Pronouns`: shown as written, used in the third person, never inferred. `Website`, `Homepage` and `Site` are aliases of `Web`. |
| 0.5 | 2026-11-01 | Add the optional `## Voice` section for spoken language, BCP-47 locale, self-described accent, voice presentation, engine, voice id, persona, pronunciation and speaking rate. Separate voice presentation from identity gender and pronouns; readers do not infer speech preferences from identity. |
| 0.6 | 2026-11-20 | `Languages`, `Accent` and `Dialect` in the identity block: the languages you speak (names or BCP-47 tags, most-used first, optional level), and your self-described accent and dialect, shown as written and never inferred; nothing ranks or refuses a person by accent or dialect. `Dialect` in the `## Voice` section, governing the words as well as the sound. The identity accent and dialect never become a synthetic voice unless written under Voice. |
| 0.7 | 2026-12-26 | Keeping profiles current and portable: `Id` (a permanent URL that survives renames) and `Updated`; `Phone`, `PGP` (a fingerprint names a key, it proves nothing), `Legal` (imprint or legal notice) and `Industry`. Old URLs 301 to new ones on a rename. WebFinger as a fourth discovery route. Refresh with `ETag` and `If-None-Match`. Derived vCard, JSContact, JSON-LD and h-card views, the Markdown staying canonical. `## Services` with five price forms and `## Team` (a listing is the organization's claim until the person's file names it). Platform publishing rules: draft before publish, contact details off by default, `404` for absent, unpublished and deleted alike. Verifications carry a date, are rechecked, and prove a link, not a legal identity. |

## License

The specification text is CC BY 4.0. Serve it, copy it, extend it.
