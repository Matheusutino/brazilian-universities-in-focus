"""Statistics for static pages, computed from a PostgreSQL snapshot."""

from __future__ import annotations

from collections import Counter
from collections.abc import Iterable
from typing import Any

import pandas as pd

from ..sources.catalog import REGIONS, region_for_site
from .keywords import KeywordCanon
from .labels import SDG_NAMES, as_list, label


def deduplicate_keywords(annotations: dict[str, dict[str, Any]]) -> None:
    """Merge spelling variants and drop the article's own university acronym.

    Keywords are rewritten in place, so article pages, search, and statistics
    all see the same cleaned list.
    """
    canon = KeywordCanon(as_list(item.get("topics.keywords")) for item in annotations.values())
    for item in annotations.values():
        item["topics.keywords"] = canon.clean(
            as_list(item.get("topics.keywords")), exclude=[str(item.get("university") or "")]
        )


def count_values(
    values: Iterable[object], group: str, *, order: list[Any] | None = None, articles: int | None = None
) -> list[dict[str, Any]]:
    """Counts with Portuguese labels, sorted by size unless an order is given.

    ``share`` divides by all mentions; ``article_share`` by analysed articles,
    which is the readable figure for multi-valued fields.
    """
    counter: Counter[Any] = Counter()
    for value in values:
        items = as_list(value) if not isinstance(value, str) else [value]
        counter.update(item for item in items if item is not None)
    keys = order if order is not None else [key for key, _count in counter.most_common()]
    total = sum(counter.values()) or 1
    rows = []
    for key in keys:
        name = f"ODS {key} · {SDG_NAMES.get(int(key), '')}" if group == "sdgs" else label(group, key)
        count = counter.get(key, 0)
        rows.append(
            {
                "value": key,
                "label": name,
                "count": count,
                "share": count / total,
                "article_share": count / articles if articles else 0.0,
            }
        )
    return rows


CHARTS: tuple[tuple[str, str, str, str, list[Any] | None], ...] = (
    ("news_category", "Categoria da notícia", "Assunto principal de cada publicação", "classification.news_category", None),
    ("scientific_fields", "Grandes áreas do conhecimento (CNPq)", "Uma notícia pode tocar mais de uma área", "topics.scientific_fields", None),
    ("content_type", "Tipo de conteúdo", "Formato jornalístico", "classification.content_type", None),
    ("institutional_axes", "Eixos institucionais", "Ensino, pesquisa, extensão e outros", "classification.institutional_axes", None),
    ("scientific_content", "Centralidade do conteúdo científico", "Do mais ao menos científico", "classification.scientific_content", ["central", "relevant", "peripheral", "absent"]),
    ("geographic_scope", "Alcance geográfico", "Do local ao internacional", "context.geographic_scope", ["local", "regional", "national", "international", "indeterminate"]),
    ("tone", "Tom", "Como a notícia se posiciona", "communication.tone", None),
    ("hype", "Hype", "Exagero ou sensacionalismo na comunicação", "communication.hype", ["none", "low", "medium", "high"]),
    ("audience", "Público principal", "A quem a notícia se dirige", "communication.audience", None),
    ("macrotemas", "Agenda Nacional: macrotemas", "Associações temáticas automáticas; não medem impacto social", "agenda_nacional.macrotemas", None),
    ("sdgs", "Objetivos de Desenvolvimento Sustentável", "ODS relacionados às notícias, na ordem oficial", "societal_impact.sdgs", list(range(1, 18))),
)

SCORES: tuple[tuple[str, str, str], ...] = (
    ("accessibility", "Acessibilidade", "communication.accessibility_0_4"),
    ("scientific_depth", "Profundidade científica", "communication.scientific_depth_0_4"),
)

# A keyword must appear this often in a scope before it can be "distinctive".
DISTINCTIVE_MIN_COUNT = 3


def mean_score(annotations: list[dict[str, Any]], column: str) -> float | None:
    values = [
        float(value) for item in annotations
        if isinstance(value := item.get(column), (int, float)) and not isinstance(value, bool)
    ]
    return round(sum(values) / len(values), 3) if values else None


def analysis_scope(
    annotations: list[dict[str, Any]],
    articles_in_scope: int,
    years: dict[int, tuple[int, int]] | None = None,
) -> dict[str, Any]:
    keyword_counter: Counter[str] = Counter()
    for item in annotations:
        keyword_counter.update(as_list(item.get("topics.keywords")))
    return {
        "annotated": len(annotations),
        "articles": articles_in_scope,
        "research_share": (
            sum(bool(item.get("research.present")) for item in annotations) / len(annotations)
            if annotations
            else 0.0
        ),
        "models": sorted({str(item.get("model")) for item in annotations if item.get("model")}),
        "charts": [
            {
                "key": key,
                "title": title,
                "note": note,
                "ordered": order is not None,
                "rows": count_values(
                    (item.get(column) for item in annotations), key, order=order, articles=len(annotations)
                ),
            }
            for key, title, note, column, order in CHARTS
        ],
        "scores": {key: mean_score(annotations, column) for key, _title, column in SCORES},
        "years": [[year, *counts] for year, counts in sorted((years or {}).items())],
        "keywords": [
            {"value": word, "label": word, "count": count}
            for word, count in keyword_counter.most_common(30)
        ],
        "_keyword_counter": keyword_counter,
    }


def distinctive_keywords(
    scope: Counter[str], scope_size: int, overall: Counter[str], overall_size: int, *, limit: int = 15
) -> list[dict[str, Any]]:
    """Keywords over-represented in a scope relative to the whole corpus.

    The lift compares the share of the scope's articles that mention a word
    with the share among the remaining articles, with add-one smoothing so
    rare words do not dominate.
    """
    rest_size = max(overall_size - scope_size, 0)
    if not scope_size or not rest_size:
        return []
    rows = []
    for word, count in scope.items():
        if count < DISTINCTIVE_MIN_COUNT:
            continue
        inside = (count + 1) / (scope_size + 2)
        outside = (overall.get(word, 0) - count + 1) / (rest_size + 2)
        lift = inside / outside
        if lift > 1.5:
            rows.append({"value": word, "label": word, "count": count, "lift": round(lift, 1)})
    rows.sort(key=lambda row: (row["lift"], row["count"]), reverse=True)
    return rows[:limit]


def _year_counts(frame: pd.DataFrame) -> dict[int, tuple[int, int]]:
    grouped = frame.dropna(subset=["_year"]).groupby("_year")["_annotated"].agg(["size", "sum"])
    return {int(year): (int(row["size"]), int(row["sum"])) for year, row in grouped.iterrows()}


def site_statistics(
    articles: pd.DataFrame, annotations: dict[str, dict[str, Any]]
) -> dict[str, Any]:
    """Everything the static pages show, computed once per publication."""
    dates = pd.to_datetime(articles["date"], errors="coerce")
    frame = articles.assign(
        _date=dates,
        _year=dates.dt.year,
        _annotated=articles["url"].isin(annotations.keys()),
    )
    by_journal = frame.groupby("journal")
    universities = sorted(
        (
            {
                "journal": journal,
                "region": region_for_site(journal),
                "news": int(len(group)),
                "earliest": group["_date"].min().strftime("%Y-%m-%d") if group["_date"].notna().any() else None,
                "latest": group["_date"].max().strftime("%Y-%m-%d") if group["_date"].notna().any() else None,
                "annotated": int(group["_annotated"].sum()),
            }
            for journal, group in by_journal
        ),
        key=lambda item: item["news"],
        reverse=True,
    )
    records = list(annotations.values())
    counts = articles["journal"].value_counts().to_dict()
    scopes: dict[str, Any] = {"all": analysis_scope(records, len(articles), _year_counts(frame))}
    for region in REGIONS:
        journals = {item["journal"] for item in universities if item["region"] == region}
        scopes[f"region:{region}"] = analysis_scope(
            [item for item in records if str(item.get("university")) in journals],
            sum(counts.get(journal, 0) for journal in journals),
            _year_counts(frame[frame["journal"].isin(journals)]),
        )
    for item in universities:
        scopes[f"university:{item['journal']}"] = analysis_scope(
            [record for record in records if record.get("university") == item["journal"]],
            item["news"],
            _year_counts(frame[frame["journal"] == item["journal"]]),
        )
    overall = scopes["all"].pop("_keyword_counter")
    for key, scope in scopes.items():
        if key == "all":
            scope["distinctive"] = []
            continue
        scope["distinctive"] = distinctive_keywords(
            scope.pop("_keyword_counter"), scope["annotated"], overall, scopes["all"]["annotated"]
        )
    return {
        "articles": int(len(articles)),
        "universities": universities,
        "regions": list(REGIONS),
        "earliest_year": int(dates.min().year) if dates.notna().any() else None,
        "latest_year": int(dates.max().year) if dates.notna().any() else None,
        "annotated": len(records),
        "analysis": scopes,
    }


def analysis_payload(stats: dict[str, Any]) -> dict[str, Any]:
    """Compact form of the analysis scopes for the browser.

    Labels and chart metadata are sent once; each scope carries only counts,
    which keeps the embedded JSON small enough for slow connections.
    """
    scopes = stats["analysis"]
    reference = scopes["all"]["charts"]
    return {
        "charts": [
            {
                "key": chart["key"],
                "title": chart["title"],
                "note": chart["note"],
                "ordered": chart["ordered"],
                "values": [[str(row["value"]), row["label"]] for row in chart["rows"]],
            }
            for chart in reference
        ],
        "scores": [[key, title] for key, title, _column in SCORES],
        "regions": stats["regions"],
        "universities": [
            [item["journal"], item["region"], item["news"], item["annotated"]] for item in stats["universities"]
        ],
        "scopes": {
            key: {
                "n": scope["annotated"],
                "articles": scope["articles"],
                "research": round(scope["research_share"], 4),
                "models": scope["models"],
                "counts": [
                    {str(row["value"]): row["count"] for row in chart["rows"] if row["count"]}
                    for chart in scope["charts"]
                ],
                "scores": scope["scores"],
                "years": scope["years"],
                "keywords": [[row["label"], row["count"]] for row in scope["keywords"]],
                "distinctive": [[row["label"], row["count"], row["lift"]] for row in scope["distinctive"]],
            }
            for key, scope in scopes.items()
        },
    }
