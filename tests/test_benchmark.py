import json
from types import SimpleNamespace

import pytest

from university_news.enrichment import benchmark


def sample():
    return [
        {"id": str(index), "site": "usp", "url": f"https://example.org/{index}",
         "payload": {"url": f"https://example.org/{index}", "text": "Article"}}
        for index in range(10)
    ]


def test_benchmark_reuses_sample_and_shared_rate_limiter(tmp_path, monkeypatch):
    models_seen = []
    settings_seen = []
    shared = object()

    def settings(*, provider, **overrides):
        assert provider == "nvidia_nim"
        settings_seen.append(overrides)
        return SimpleNamespace(api_keys=("secret", "second"), model=overrides.get("model", "default"))

    class FakeEnricher:
        def __init__(self, config, schema):
            self.settings = config
            self.profile = SimpleNamespace(id="profile")
            self.clients = shared if not models_seen else object()
            models_seen.append(config.model)

        def enrich(self, article, *, university):
            assert self.clients is shared
            assert university == "usp"
            return {"analysis": {"quality": {"analysis_status": "complete"}},
                    "generation_metrics": {"api_requests": 1, "total_tokens": 10,
                                           "token_usage_complete": True}}

    monkeypatch.setenv("DATABASE_URL", "postgres://unused")
    monkeypatch.setattr(benchmark.EnrichmentSettings, "from_config", settings)
    monkeypatch.setattr(benchmark.ClippingSchema, "load", lambda: SimpleNamespace(version="3.0.0"))
    monkeypatch.setattr(benchmark, "load_sample", lambda dsn: sample())
    monkeypatch.setattr(benchmark, "ClippingEnricher", FakeEnricher)
    target = tmp_path / "report.json"
    monkeypatch.setattr("sys.argv", ["benchmark", "--output", str(target)])

    benchmark.main()
    report = json.loads(target.read_text(encoding="utf-8"))
    assert models_seen == list(benchmark.MODELS)
    assert report["complete"] is True
    assert len(report["sample"]) == 10
    assert [item["succeeded"] for item in report["models"]] == [10] * 5
    assert all(item["totals"]["total_tokens"] == 100 for item in report["models"])
    assert all(item["api_keys"] == ("secret",) and item["requests_per_minute"] == 40 for item in settings_seen[1:])
    assert "secret" not in target.read_text(encoding="utf-8")
    with pytest.raises(SystemExit):
        benchmark.main()


def test_failures_are_counted_and_secrets_redacted():
    class FakeEnricher:
        settings = SimpleNamespace(model="test")
        profile = SimpleNamespace(id="profile")

        def enrich(self, article, *, university):
            raise ValueError("bad secret")

    result = benchmark.benchmark_model(FakeEnricher(), sample()[:2], secret="secret")
    assert result["succeeded"] == 0
    assert result["failed"] == 2
    assert result["totals"]["total_tokens"] is None
    assert all(item["error"] == "bad [redacted]" for item in result["results"])


def test_sample_uses_read_only_connection(monkeypatch):
    seen = {}

    class Connection:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            pass

        def execute(self, query, params):
            seen["query"] = query
            seen["params"] = params
            return SimpleNamespace(fetchall=sample)

    def connect(dsn, **kwargs):
        seen["options"] = kwargs["options"]
        return Connection()

    monkeypatch.setattr(benchmark.psycopg, "connect", connect)
    assert len(benchmark.load_sample("test")) == 10
    assert "default_transaction_read_only=on" in seen["options"]
    assert "row_number() OVER (PARTITION BY site" in seen["query"]
    assert seen["params"] == (10,)
