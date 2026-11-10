# LLM enrichment

Enrichment adds a compact set of analytical metadata to each article. The
contract lives in `config/schemas/university_clipping.json` (version 3.0.0).

## Contract

| Section | Fields | Filled by |
| --- | --- | --- |
| `document` | ID, URL, university, title, subtitle, author, publication date | code |
| `summary` | one-sentence summary, abstract | model |
| `classification` | content type, institutional axes, news category, centrality of scientific content | model |
| `topics` | main topic, CNPq major areas, keywords | model |
| `entities` | name, type, role, affiliation | model |
| `context` | locations, geographic scope, event date | model |
| `research` | presence, stage, findings, funding agencies, collaboration types | model |
| `five_w_one_h` | compact what, who, when, where, why, how; null when absent | model |
| `agenda_nacional` | zero or more national strategic macrotheme codes (M1–M20) | model |
| `societal_impact` | beneficiaries, SDGs | model |
| `communication` | audience, tone, accessibility (0–4), scientific depth (0–4), hype | model |
| `quality` | analysis status, human-review flag | model |

The fields serve the analyses the corpus is meant to support: classification,
tone and bias, trends by topic, region, and time, and search. Metadata already
known from extraction is filled by code and never requested from the model.

The macrothemes follow the [Agenda Nacional observatory](https://agendanacional.ufms.br/).
They represent a model-generated thematic association, not evidence of actual
social impact. State-specific topics are not yet classified. The former impact
dimensions were removed; beneficiaries and SDGs remain separate. The 5W1H event
time must not be inferred from publication date. Existing annotations retain
their original contract and require explicit re-enrichment to obtain new fields.
Compare cost and quality on a sample before a backfill.

Every field is required. Options separated by `|` become enums, `|null` makes
a field nullable, `YYYY-MM-DD` is validated as a date, `sdgs` must be between
1 and 17, and fields ending in `_0_4` must be between 0 and 4.

### Changing the contract

1. Edit the JSON file and bump `schema_version`. Database annotations retain
   their versioned profiles; offline experiments use versioned directories.
2. If you add or rename a model section, update `_SECTION_BUNDLES` in
   `enrichment/client.py` so that each section belongs to exactly one bundle.
   `test_section_groups_cover_every_model_section_once` checks this.

Version 1.0.0 had 376 fields: 5W1H, 11 metric scores, claims, an evidence
system with cross-referenced IDs, and per-item confidence. On three test
articles it needed about 155 s and 14,700 output tokens per article, spread
over three calls. Version 3 restores only the six compact 5W1H answers, not that
evidence system.

## Providers, keys, and rate limits

The client uses the OpenAI Python SDK against compatible endpoints. The
configured providers include `nvidia_nim` (Nemotron 3 Ultra), `openwebui`
(ReVejo Qwen3.6) and `zai`. Only API keys belong in `.env`. See
[configuration.md](configuration.md).

`[enrichment].providers` lists the providers that run at the same time
(currently only `openwebui`, with ReVejo Qwen3.6 and two workers). Each
gets its own worker process, and providers claim jobs from the same queue, so every
article is annotated once, by whichever provider takes it first. If one
provider goes down or is rate limited, its jobs return to the queue and the
other provider completes them. Each annotation records its profile, so the
model that produced it is always known.

For `revejo-qwen3.6-35b-a3b`, disabling thinking sends the nested
`extra_body` required by the current OpenWebUI/LiteLLM connection. Other
OpenWebUI models retain the `/no_think` behavior when configured.

`requests_per_minute` in a provider section limits each API key (40 for NIM).
The client spaces requests evenly, so bursts never
exceed the limit, and correction requests count against it too. If the server
still answers HTTP 429, the client pauses that key (for `Retry-After`, or 20 s)
and repeats the request, up to 8 times, without consuming a validation attempt
or failing the job. The SDK's own retries are disabled for paced providers so
that every request goes through the pacer. With several keys (`NVIDIA_API_KEYS=a,b`), each
request takes the key with the earliest free slot, so two keys double the
throughput. Every attempt records which key index it used, how long it
waited, and whether it was rate limited; the totals appear in `status`. The limit is enforced within one
process; do not run two enrichment processes on the same keys.

Before adding keys from several accounts, check the provider's terms of use;
working around per-account limits is often not allowed.

## Running

For a read-only comparison of five NVIDIA NIM models on the same ten accepted
articles, run `uv run python scripts/benchmark_nvidia.py`. It uses two workers,
one NVIDIA key, and a shared 40-requests/minute limiter across models, including
retries. Models run sequentially. The JSON report is saved under `data/reports/`
without writing annotations, jobs, or profiles to PostgreSQL. It records
successes, errors, request/429 counts, timings, token usage, and quality flags.
The database is read-only; the report does not contain article bodies or generated
annotations. Use `--output PATH` to choose a new report file. Stop other processes
using the same NVIDIA key: their requests are not included in this process's limit.
The benchmark uses current NIM generation settings (including JSON and thinking
options); an unsupported setting is reported as a model failure.

Z.AI is available as the optional `zai` provider, configured with
`Z_API_KEY`, model `glm-4.7-flash`, and eight workers. It is not enabled in
the shared production provider list by default. Free-model availability and
concurrency limits depend on the provider; HTTP 429 requests are retried.
Before reannotating, confirm the target profile and that no other enrichment
worker is consuming the shared queue.

To process at most 100 queued attempts with eight Z.AI workers:

```bash
uv run university-news-worker --stages enrich --provider zai --workers 8 --max-jobs 100 --exit-when-empty
```

The limit counts completed, retried, and failed jobs, not necessarily 100
successful annotations. The queue is shared with other providers; if they are
running concurrently, they may process other articles at the same time.

For the corpus, use the database-backed worker: it resumes after any stop,
avoids repeat calls for annotations already saved and records runs and failures.
A request may be repeated after a crash or lease loss before saving. The
procedure is in the [runbook](database.md#runbook-enrich-the-whole-corpus).

```bash
uv run university-news-db enqueue-backfill --stage enrich --limit 20
uv run university-news-worker --stages enrich --exit-when-empty
uv run university-news-db status
uv run university-news-db export-enrichments
```

For quick experiments without a database, `university-news-enrich` writes JSONL
files directly:

```bash
uv run university-news-enrich --sites usp --limit 10
uv run university-news-enrich --sites usp --limit 10 --model openai/gpt-oss-120b --provider openwebui
```

`[enrichment].workers` (2 by default) strictly limits simultaneous requests in
both paths. Use `--workers` to override it for one run.

## Profiles

Every annotation belongs to a profile: provider, model, schema version, prompt
hash, and generation settings. Changing any of them creates a new profile, so
results from different configurations are never mixed and can be compared.
See [database.md](database.md#enrichment-profiles).

One call per article is the default. For models with a small context window,
`--calls 2` (or `calls = 2` in the provider section) splits the contract into
two semantic halves. Each call returns its own `quality` section, and the two
are merged: the worst analysis status is kept, and human review is flagged if
either call flags it. Entities from the first call are passed to the second.

## Validation and outputs

Every response is validated with JSON Schema. Invalid output is sent back for
correction; `validation_attempts` controls how many attempts are made.

The database worker stores annotations in PostgreSQL; the website reads them
directly, selecting the most recently stored profile per accepted article.
For research, `export-enrichments`
publishes them to `data/enriched/profiles/<profile>/` as JSONL, a flat Parquet
table, and a checksummed manifest. The experimental JSONL command writes:

```text
data/enriched/clipping/v3.0.0/
├── annotations.jsonl   # validated records
├── errors.jsonl        # failures with elapsed time
└── manifest.json       # latest run summary
```

Each annotation stores `generation_metrics`: total time, time and sections per
call, every validation attempt, correction count, request IDs, and token
usage. Token fields are `null` when the endpoint does not report usage. The
run manifest aggregates requests, corrections, tokens, token-reporting
coverage, and duration.

## Resumability

The database worker skips any article that already has an annotation for the
active profile. The JSONL command skips any article whose content hash, schema
version, model, provider, and strategy already match a stored annotation. In
both cases completed calls are never repeated and results from different
endpoints never mix. `--force` requests
all selected records again. If an endpoint rejects `response_format`, use
`--no-json-mode`; responses are still parsed and validated locally.
