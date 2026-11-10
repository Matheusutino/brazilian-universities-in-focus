"""Compare NVIDIA models on a fixed, read-only PostgreSQL sample."""

from __future__ import annotations

import argparse
import json
import os
import statistics
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import psycopg
from dotenv import load_dotenv
from psycopg.rows import dict_row

from ..paths import DEFAULT_DATA_ROOT
from ..shared.io import atomic_write_json
from .client import ClippingEnricher, EnrichmentSettings
from .schema import ClippingSchema

MODELS = (
    "deepseek-ai/deepseek-v4.1-flash",
    "nvidia/nemotron-3-ultra-550b-a55b",
    "minimaxai/minimax-m3.1-flash",
    "z-ai/glm-5.3-flash",
    "stepfun-ai/step-5-preview",
)
SAMPLE_SIZE = 10
WORKERS = 2
REQUESTS_PER_MINUTE = 40


def load_sample(dsn: str) -> list[dict[str, Any]]:
    """Read one stable article per site before taking additional ones."""
    with psycopg.connect(
        dsn, row_factory=dict_row, options="-c default_transaction_read_only=on"
    ) as connection:
        rows = connection.execute(
            """
            SELECT id::text AS id, site, url, payload FROM (
                SELECT id, site, url, payload,
                       row_number() OVER (PARTITION BY site ORDER BY id) AS position
                FROM articles
                WHERE status = 'accepted'
                  AND length(trim(coalesce(payload->>'text', ''))) > 0
            ) AS ranked
            ORDER BY position, site, id
            LIMIT %s
            """,
            (SAMPLE_SIZE,),
        ).fetchall()
    if len(rows) != SAMPLE_SIZE:
        raise ValueError(f"Expected {SAMPLE_SIZE} accepted articles; found {len(rows)}")
    return [dict(row) for row in rows]


def benchmark_model(
    enricher: ClippingEnricher, sample: list[dict[str, Any]], *, secret: str
) -> dict[str, Any]:
    started = time.perf_counter()

    def process(row: dict[str, Any]) -> dict[str, Any]:
        start = time.perf_counter()
        try:
            result = enricher.enrich(row["payload"], university=row["site"])
        except Exception as exc:  # One failure must not abort the model comparison.
            metrics = getattr(exc, "generation_metrics", {}) or {}
            return {
                "article_id": row["id"], "ok": False,
                "duration_seconds": round(time.perf_counter() - start, 3),
                "error_type": type(exc).__name__,
                "http_status": getattr(exc, "status_code", None),
                "error": str(exc).replace(secret, "[redacted]")[:500],
                "metrics": select_metrics(metrics),
            }
        analysis = result["analysis"]
        return {
            "article_id": row["id"], "ok": True,
            "duration_seconds": round(time.perf_counter() - start, 3),
            "quality": analysis.get("quality"),
            "metrics": select_metrics(result.get("generation_metrics") or {}),
        }

    with ThreadPoolExecutor(max_workers=WORKERS) as executor:
        futures = {executor.submit(process, row): row for row in sample}
        results = []
        for future in as_completed(futures):
            outcome = future.result()
            results.append(outcome)
            print(f"  {len(results)}/{len(sample)} {'ok' if outcome['ok'] else outcome['error_type']}", flush=True)

    results.sort(key=lambda result: result["article_id"])
    successes = [item for item in results if item["ok"]]
    durations = [item["duration_seconds"] for item in successes]
    totals = {}
    for field in ("api_requests", "rate_limited_requests", "validation_retries", "prompt_tokens", "completion_tokens", "total_tokens"):
        values = [item["metrics"].get(field) for item in results]
        present = [value for value in values if isinstance(value, (int, float))]
        totals[field] = sum(present) if present else None
    return {
        "model": enricher.settings.model,
        "profile_id": enricher.profile.id,
        "duration_seconds": round(time.perf_counter() - started, 3),
        "articles": len(results), "succeeded": len(successes),
        "failed": len(results) - len(successes),
        "success_rate": len(successes) / len(results) if results else 0,
        "mean_success_seconds": round(statistics.mean(durations), 3) if durations else None,
        "median_success_seconds": round(statistics.median(durations), 3) if durations else None,
        "token_usage_complete_articles": sum(bool(item["metrics"].get("token_usage_complete")) for item in results),
        "totals": totals, "results": results,
    }


def select_metrics(metrics: dict[str, Any]) -> dict[str, Any]:
    fields = (
        "api_requests", "rate_limited_requests", "validation_retries",
        "rate_limit_wait_seconds", "prompt_tokens", "completion_tokens",
        "total_tokens", "token_usage_available", "token_usage_complete",
        "response_models", "upstream_providers",
    )
    return {field: metrics.get(field) for field in fields}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, help="New JSON report path (never overwritten)")
    args = parser.parse_args()
    load_dotenv()
    dsn = os.getenv("DATABASE_URL", "").strip()
    if not dsn:
        parser.error("DATABASE_URL is not set")
    settings = EnrichmentSettings.from_config(provider="nvidia_nim")
    # A single key ensures the total limit remains 40 RPM even with multiple keys configured.
    key = settings.api_keys[0]
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%S%fZ")
    output = args.output or DEFAULT_DATA_ROOT / "reports" / f"nvidia-benchmark-{stamp}.json"
    if output.exists():
        parser.error(f"Report already exists: {output}")
    sample = load_sample(dsn)
    schema = ClippingSchema.load()
    report: dict[str, Any] = {
        "started_at": datetime.now(UTC).isoformat(),
        "provider": "nvidia_nim", "schema_version": schema.version,
        "workers": WORKERS, "requests_per_minute": REQUESTS_PER_MINUTE,
        "sample": [{"article_id": row["id"], "site": row["site"], "url": row["url"]} for row in sample],
        "models": [], "complete": False,
    }
    atomic_write_json(output, report)
    shared_pool = None
    for model in MODELS:
        configured = EnrichmentSettings.from_config(
            provider="nvidia_nim", model=model, api_keys=(key,),
            requests_per_minute=REQUESTS_PER_MINUTE,
        )
        enricher = ClippingEnricher(configured, schema)
        if shared_pool is None:
            shared_pool = enricher.clients
        else:
            enricher.clients = shared_pool
        print(f"Testing {model} ({len(sample)} articles, {WORKERS} workers)", flush=True)
        report["models"].append(benchmark_model(enricher, sample, secret=key))
        atomic_write_json(output, report)
    report["complete"] = True
    report["finished_at"] = datetime.now(UTC).isoformat()
    atomic_write_json(output, report)
    print(json.dumps({"report": str(output), "models": len(report["models"])}))


if __name__ == "__main__":
    main()
