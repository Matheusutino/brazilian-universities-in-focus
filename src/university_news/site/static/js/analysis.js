// Analysis page: overview, group comparison, and scope detail, all drawn from
// the statistics embedded at build time. No server request, no chart library.
(() => {
  const source = document.getElementById("analysis-data");
  if (!source) return;
  const data = JSON.parse(source.textContent);
  const $ = (id) => document.getElementById(id);

  const REGION_COLORS = {
    Norte: "#1d6b45",
    Nordeste: "#b06a00",
    "Centro-Oeste": "#a8452b",
    Sudeste: "#2f5fa8",
    Sul: "#6f47a8",
  };
  // Ordered dimensions: one color per value, dark = more of the property.
  const RAMPS = {
    scientific_content: ["#0f513e", "#3d8a6c", "#8fbfa6", "#dbe9e1"],
    geographic_scope: ["#d4e6dc", "#93c1a8", "#4f9475", "#0f513e", "#c9ceca"],
    hype: ["#dbe9e1", "#e7c08a", "#d0803a", "#9c4317"],
  };
  const DEFAULT_RAMP = ["#0f513e", "#3d8a6c", "#8fbfa6", "#dbe9e1", "#c9ceca"];
  const MULTI = new Set(["scientific_fields", "institutional_axes", "macrotemas", "sdgs"]);
  const SMALL_SAMPLE = 30;

  const number = (value) => Number(value).toLocaleString("pt-BR");
  const percent = (value, digits = 0) =>
    `${(value * 100).toLocaleString("pt-BR", { maximumFractionDigits: digits, minimumFractionDigits: digits })}%`;
  const decimal = (value, digits = 1) =>
    value == null ? "—" : Number(value).toLocaleString("pt-BR", { maximumFractionDigits: digits, minimumFractionDigits: digits });
  const coverage = (part, whole) => {
    if (!whole) return "—";
    const share = part / whole;
    return percent(share, share >= 0.01 || share === 0 ? 1 : share >= 0.0001 ? 2 : 3);
  };
  const escapeHtml = (value) =>
    String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  const shortLabel = (label) => String(label).split(" · ")[0];
  const scopeLabel = (key) => (key === "all" ? "Geral" : key.split(":")[1]);
  const regionOf = Object.fromEntries(data.universities.map(([journal, region]) => [journal, region]));
  const chartIndex = Object.fromEntries(data.charts.map((chart, index) => [chart.key, index]));

  // ---- Shared tooltip ---------------------------------------------------
  const tip = $("viz-tip");
  function showTip(target, x, y) {
    tip.innerHTML = target.dataset.tip;
    tip.hidden = false;
    const box = tip.getBoundingClientRect();
    const left = Math.min(Math.max(8, x + 14), window.innerWidth - box.width - 8);
    const top = y - box.height - 12 < 8 ? y + 18 : y - box.height - 12;
    tip.style.transform = `translate(${left}px, ${top}px)`;
  }
  document.addEventListener("pointermove", (event) => {
    const target = event.target.closest?.("[data-tip]");
    if (target) showTip(target, event.clientX, event.clientY);
    else tip.hidden = true;
  });
  document.addEventListener("focusin", (event) => {
    const target = event.target.closest?.("[data-tip]");
    if (!target) return;
    const box = target.getBoundingClientRect();
    showTip(target, box.left + box.width / 2, box.top);
  });
  document.addEventListener("focusout", () => { tip.hidden = true; });

  function segmented(container, onChange) {
    container.addEventListener("click", (event) => {
      const button = event.target.closest("button[data-value]");
      if (!button) return;
      for (const item of container.querySelectorAll("button")) item.setAttribute("aria-pressed", String(item === button));
      onChange(button.dataset.value);
    });
    return () => container.querySelector('[aria-pressed="true"]').dataset.value;
  }

  function niceMax(value) {
    if (value <= 0) return 1;
    const power = 10 ** Math.floor(Math.log10(value));
    const step = [1, 2, 2.5, 5, 10].find((candidate) => candidate * power >= value / 4) * power;
    return Math.ceil(value / step) * step;
  }

  // ---- Timeline: stacked columns per year, one color per region ----------
  const timeline = $("timeline");
  let timelineMetric = "articles";
  const timelineLegend = $("timeline-legend");
  timelineLegend.innerHTML = data.regions
    .map((region) => `<span><i style="background:${REGION_COLORS[region]}"></i>${escapeHtml(region)}</span>`)
    .join("");

  function drawTimeline() {
    const column = timelineMetric === "articles" ? 1 : 2;
    const perRegion = Object.fromEntries(
      data.regions.map((region) => [region, Object.fromEntries((data.scopes[`region:${region}`]?.years || []).map((row) => [row[0], row[column]]))]),
    );
    const allYears = (data.scopes.all.years || []).filter((row) => row[column] > 0).map((row) => row[0]);
    if (!allYears.length) {
      timeline.innerHTML = `<p class="chart-note">Sem datas no acervo.</p>`;
      return;
    }
    const first = Math.min(...allYears);
    const last = Math.max(...allYears);
    const years = Array.from({ length: last - first + 1 }, (_, index) => first + index);
    const totals = years.map((year) => data.regions.reduce((sum, region) => sum + (perRegion[region][year] || 0), 0));
    const top = niceMax(Math.max(...totals));
    const width = 1100;
    const height = 260;
    const pad = { left: 46, right: 8, top: 10, bottom: 24 };
    const plotWidth = width - pad.left - pad.right;
    const plotHeight = height - pad.top - pad.bottom;
    const slot = plotWidth / years.length;
    const barWidth = Math.max(2, slot * 0.78);
    const y = (value) => pad.top + plotHeight - (value / top) * plotHeight;
    const labelEvery = Math.ceil(years.length / 9);
    let svg = "";
    for (let tick = 0; tick <= 4; tick += 1) {
      const value = (top / 4) * tick;
      svg += `<line x1="${pad.left}" x2="${width - pad.right}" y1="${y(value)}" y2="${y(value)}" class="grid"/>`;
      svg += `<text x="${pad.left - 6}" y="${y(value) + 4}" class="axis" text-anchor="end">${number(Math.round(value))}</text>`;
    }
    years.forEach((year, index) => {
      const x = pad.left + index * slot + (slot - barWidth) / 2;
      let base = 0;
      const lines = [];
      for (const region of data.regions) {
        const value = perRegion[region][year] || 0;
        if (value) {
          svg += `<rect x="${x.toFixed(1)}" y="${y(base + value).toFixed(1)}" width="${barWidth.toFixed(1)}" height="${Math.max(0.5, y(base) - y(base + value)).toFixed(1)}" fill="${REGION_COLORS[region]}"/>`;
          lines.push(`<span><i style="background:${REGION_COLORS[region]}"></i>${escapeHtml(region)}: ${number(value)}</span>`);
        }
        base += value;
      }
      if ((year - first) % labelEvery === 0 || index === years.length - 1) {
        svg += `<text x="${(x + barWidth / 2).toFixed(1)}" y="${height - 6}" class="axis" text-anchor="middle">${year}</text>`;
      }
      const tipHtml = `<strong>${year}</strong> · ${number(totals[index])} notícias${lines.reverse().join("")}`;
      svg += `<rect class="hit" x="${(pad.left + index * slot).toFixed(1)}" y="${pad.top}" width="${slot.toFixed(1)}" height="${plotHeight}" data-tip="${escapeHtml(tipHtml)}"/>`;
    });
    timeline.innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Notícias por ano e região, ${first} a ${last}">${svg}</svg>`;
  }
  segmented($("timeline-metric"), (value) => { timelineMetric = value; drawTimeline(); });

  // ---- Coverage: collected vs analysed, grouped by region ----------------
  function drawCoverage() {
    const largest = Math.max(1, ...data.universities.map((row) => row[2]));
    $("coverage").innerHTML = data.regions
      .map((region) => {
        const rows = data.universities.filter((row) => row[1] === region);
        if (!rows.length) return "";
        const news = rows.reduce((sum, row) => sum + row[2], 0);
        const annotated = rows.reduce((sum, row) => sum + row[3], 0);
        return `<div class="coverage-group">
          <div class="coverage-head"><span><i style="background:${REGION_COLORS[region]}"></i>${escapeHtml(region)}</span><span>${number(annotated)} de ${number(news)} · ${coverage(annotated, news)}</span></div>
          ${rows.map(([journal, , total, done]) => `
            <button type="button" class="coverage-row" data-university="${escapeHtml(journal)}"
              data-tip="<strong>${escapeHtml(journal)}</strong><br>${number(total)} notícias coletadas<br>${number(done)} analisadas (${coverage(done, total)})">
              <span class="coverage-name">${escapeHtml(journal)}</span>
              <span class="coverage-track"><span class="coverage-total" style="width:${((total / largest) * 100).toFixed(2)}%;background:${REGION_COLORS[region]}"></span><span class="coverage-done" style="width:${((done / largest) * 100).toFixed(2)}%;background:${REGION_COLORS[region]}"></span></span>
              <span class="coverage-value">${coverage(done, total)}</span>
            </button>`).join("")}
        </div>`;
      })
      .join("");
  }
  $("coverage").addEventListener("click", (event) => {
    const row = event.target.closest("[data-university]");
    if (row) selectScope(row.dataset.university, true);
  });

  // ---- Comparison ---------------------------------------------------------
  const compare = $("compare");
  const dimensionSelect = $("compare-dimension");
  const hideSmall = $("compare-small");
  const compareGroup = segmented($("compare-group"), drawCompare);
  const compareColor = segmented($("compare-color"), drawCompare);
  let sortColumn = null;

  function groups() {
    const keys = compareGroup() === "region"
      ? data.regions.map((region) => `region:${region}`)
      : data.universities.map(([journal]) => `university:${journal}`).sort((a, b) => data.scopes[b].n - data.scopes[a].n);
    const present = keys.filter((key) => data.scopes[key] && data.scopes[key].n > 0);
    return hideSmall.checked ? present.filter((key) => data.scopes[key].n >= SMALL_SAMPLE) : present;
  }

  function rowHead(key) {
    const scope = data.scopes[key];
    const region = key.startsWith("region:") ? key.slice(7) : regionOf[key.slice(11)];
    const dot = region ? `<i style="background:${REGION_COLORS[region]}"></i>` : "";
    const small = key !== "all" && scope.n < SMALL_SAMPLE ? ` <em class="small-sample" title="Amostra pequena">amostra pequena</em>` : "";
    const name = key === "all" ? "<strong>Geral</strong>" : `<button type="button" class="link-button" data-scope="${escapeHtml(key)}">${dot}${escapeHtml(scopeLabel(key))}</button>`;
    return `<th scope="row">${name}<span class="row-n">n = ${number(scope.n)}${small}</span></th>`;
  }

  function shares(key, chart) {
    const scope = data.scopes[key];
    const counts = scope.counts[chartIndex[chart.key]] || {};
    return chart.values.map(([value]) => (scope.n ? (counts[value] || 0) / scope.n : 0));
  }

  function drawHeatmap(chart, keys) {
    const overall = shares("all", chart);
    let columns = chart.values.map((value, index) => ({ value: value[0], label: value[1], index })).filter((column) => overall[column.index] > 0);
    if (!chart.ordered) columns.sort((a, b) => overall[b.index] - overall[a.index]);
    const matrix = Object.fromEntries(["all", ...keys].map((key) => [key, shares(key, chart)]));
    if (sortColumn != null && columns.some((column) => column.index === sortColumn)) {
      keys = [...keys].sort((a, b) => matrix[b][sortColumn] - matrix[a][sortColumn]);
    }
    const mode = compareColor();
    const columnMax = Object.fromEntries(columns.map((column) => [column.index, Math.max(...keys.map((key) => matrix[key][column.index]), overall[column.index], 0.0001)]));
    const diffMax = Math.max(0.01, ...keys.flatMap((key) => columns.map((column) => Math.abs(matrix[key][column.index] - overall[column.index]))));
    const compact = chart.key === "macrotemas" || chart.key === "sdgs";
    const head = columns
      .map((column) => `<th scope="col" class="${sortColumn === column.index ? "sorted" : ""}"><button type="button" class="col-sort" data-column="${column.index}" title="${escapeHtml(column.label)} · ordenar">${escapeHtml(compact ? shortLabel(column.label) : column.label)}</button></th>`)
      .join("");
    const cell = (key, column) => {
      const share = matrix[key][column.index];
      const diff = share - overall[column.index];
      let background;
      let text;
      let strength;
      if (mode === "diff" && key !== "all") {
        strength = Math.min(1, Math.abs(diff) / diffMax);
        background = diff >= 0 ? `rgba(23,107,82,${(strength * 0.85).toFixed(3)})` : `rgba(176,84,30,${(strength * 0.85).toFixed(3)})`;
        const points = Math.round(diff * 100);
        text = points === 0 ? "0" : `${points > 0 ? "+" : "−"}${Math.abs(points)}`;
      } else {
        strength = share / columnMax[column.index];
        background = `rgba(23,107,82,${(strength * 0.85).toFixed(3)})`;
        text = share >= 0.005 ? percent(share) : share > 0 ? "<1%" : "·";
      }
      const tipHtml = `<strong>${escapeHtml(scopeLabel(key))}</strong> · ${escapeHtml(column.label)}<br>${percent(share, 1)} das notícias analisadas<br>Geral: ${percent(overall[column.index], 1)} (${diff >= 0 ? "+" : "−"}${decimal(Math.abs(diff * 100))} p.p.)`;
      return `<td tabindex="0" style="background:${background}" class="${strength > 0.6 ? "strong" : ""}" data-tip="${escapeHtml(tipHtml)}">${text}</td>`;
    };
    const rows = ["all", ...keys]
      .map((key) => `<tr class="${key === "all" ? "overall" : ""}">${rowHead(key)}${columns.map((column) => cell(key, column)).join("")}</tr>`)
      .join("");
    compare.innerHTML = `<div class="table-wrap heatmap-wrap"><table class="heatmap${compact ? " compact" : ""}"><thead><tr><th></th>${head}</tr></thead><tbody>${rows}</tbody></table></div>
      <div class="legend scale-legend">${mode === "diff"
        ? `<span><i style="background:rgba(176,84,30,.8)"></i>abaixo do geral</span><span><i style="background:rgba(23,107,82,.8)"></i>acima do geral</span><span>valores em pontos percentuais</span>`
        : `<span><i class="ramp"></i>cor relativa ao maior valor de cada coluna</span>`}</div>`;
  }

  function drawStacked(chart, keys) {
    const ramp = RAMPS[chart.key] || DEFAULT_RAMP;
    const matrix = Object.fromEntries(["all", ...keys].map((key) => [key, shares(key, chart)]));
    if (sortColumn != null && sortColumn < chart.values.length) {
      keys = [...keys].sort((a, b) => matrix[b][sortColumn] - matrix[a][sortColumn]);
    }
    const legend = chart.values
      .map(([, label], index) => `<button type="button" class="col-sort${sortColumn === index ? " sorted" : ""}" data-column="${index}" title="Ordenar por ${escapeHtml(label)}"><i style="background:${ramp[index % ramp.length]}"></i>${escapeHtml(label)}</button>`)
      .join("");
    const rows = ["all", ...keys].map((key) => {
      const total = matrix[key].reduce((sum, value) => sum + value, 0) || 1;
      const segments = chart.values.map(([, label], index) => {
        const share = matrix[key][index] / total;
        if (!share) return "";
        const color = ramp[index % ramp.length];
        const dark = ["#0f513e", "#3d8a6c", "#4f9475", "#9c4317", "#d0803a"].includes(color);
        return `<span class="segment${dark ? " dark" : ""}" tabindex="0" style="width:${(share * 100).toFixed(2)}%;background:${color}" data-tip="<strong>${escapeHtml(scopeLabel(key))}</strong> · ${escapeHtml(label)}<br>${percent(share, 1)}">${share >= 0.09 ? percent(share) : ""}</span>`;
      }).join("");
      return `<tr class="${key === "all" ? "overall" : ""}">${rowHead(key)}<td class="stack-cell"><div class="stack">${segments}</div></td></tr>`;
    }).join("");
    compare.innerHTML = `<div class="legend stack-legend">${legend}</div><div class="table-wrap"><table class="stacked"><tbody>${rows}</tbody></table></div>`;
  }

  function drawScores(keys) {
    const markers = [["accessibility", "dot-a"], ["scientific_depth", "dot-b"]];
    const rows = ["all", ...keys].map((key) => {
      const scores = data.scopes[key].scores || {};
      const overall = data.scopes.all.scores || {};
      const dots = markers.map(([name, css]) => scores[name] == null ? "" :
        `<span class="dot ${css}" tabindex="0" style="left:${(scores[name] / 4) * 100}%" data-tip="<strong>${escapeHtml(scopeLabel(key))}</strong><br>${name === "accessibility" ? "Acessibilidade" : "Profundidade científica"}: ${decimal(scores[name], 2)}<br>Geral: ${decimal(overall[name], 2)}"></span>`).join("");
      const values = markers.map(([name]) => decimal(scores[name], 1)).join(" · ");
      return `<tr class="${key === "all" ? "overall" : ""}">${rowHead(key)}<td class="dot-cell"><div class="dot-track">${dots}</div></td><td class="dot-values">${values}</td></tr>`;
    }).join("");
    const axis = [0, 1, 2, 3, 4].map((tick) => `<span style="left:${tick * 25}%">${tick}</span>`).join("");
    compare.innerHTML = `<div class="legend"><span><i class="dot-a"></i>Acessibilidade da linguagem</span><span><i class="dot-b"></i>Profundidade científica</span><span><a href="/criterios/#accessibility">o que significam?</a></span></div>
      <div class="table-wrap"><table class="stacked dots"><thead><tr><th></th><th><div class="dot-axis">${axis}</div></th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  function drawCompare() {
    const key = dimensionSelect.value;
    const keys = groups();
    const chart = data.charts[chartIndex[key]];
    const note = $("compare-note");
    if (key === "scores") {
      note.textContent = "Média das notas atribuídas pelo modelo (0 = só especialistas entendem / nenhuma explicação; 4 = totalmente acessível / explica limitações).";
      drawScores(keys);
      return;
    }
    const multi = MULTI.has(key) ? " Uma notícia pode ter vários valores; as colunas não somam 100%." : "";
    note.innerHTML = `${escapeHtml(chart.note)}. Percentual das notícias analisadas de cada grupo.${multi} Clique em uma coluna para ordenar. <a href="/criterios/#${key}">O que significa?</a>`;
    if (chart.ordered && chart.values.length <= 5) drawStacked(chart, keys);
    else drawHeatmap(chart, keys);
  }
  dimensionSelect.addEventListener("change", () => { sortColumn = null; drawCompare(); });
  hideSmall.addEventListener("change", drawCompare);
  compare.addEventListener("click", (event) => {
    const sorter = event.target.closest("[data-column]");
    if (sorter) {
      const column = Number(sorter.dataset.column);
      sortColumn = sortColumn === column ? null : column;
      drawCompare();
      return;
    }
    const scope = event.target.closest("[data-scope]");
    if (scope) {
      const [kind, name] = scope.dataset.scope.split(":");
      if (kind === "region") selectScope("", true, name);
      else selectScope(name, true);
    }
  });

  // ---- Scope detail ----------------------------------------------------------
  const regionSelect = $("scope-region");
  const universitySelect = $("scope-university");
  const showTables = $("show-tables");

  function currentScope() {
    if (universitySelect.value) return `university:${universitySelect.value}`;
    if (regionSelect.value) return `region:${regionSelect.value}`;
    return "all";
  }

  function detailChart(chart, scopeKey) {
    const scope = data.scopes[scopeKey];
    const index = chartIndex[chart.key];
    const counts = scope.counts[index] || {};
    const overallCounts = data.scopes.all.counts[index] || {};
    const compareToAll = scopeKey !== "all";
    const rows = chart.values
      .map(([value, label]) => ({
        label,
        count: counts[value] || 0,
        share: scope.n ? (counts[value] || 0) / scope.n : 0,
        overall: data.scopes.all.n ? (overallCounts[value] || 0) / data.scopes.all.n : 0,
      }))
      .filter((row) => chart.ordered || row.count || (compareToAll && row.overall >= 0.01));
    if (!chart.ordered) rows.sort((a, b) => b.count - a.count || b.overall - a.overall);
    const wide = chart.key === "sdgs" || chart.key === "macrotemas" ? " wide" : "";
    const header = `<h3 class="chart-title">${escapeHtml(chart.title)}</h3><p class="chart-note">${escapeHtml(chart.note)} · <a href="/criterios/#${chart.key}">o que significa?</a></p>`;
    if (!rows.some((row) => row.count)) return `<section class="chart${wide}">${header}<p class="chart-note">Sem dados no recorte.</p></section>`;
    const largest = Math.max(...rows.map((row) => Math.max(row.share, compareToAll ? row.overall : 0)), 0.0001);
    const bars = rows.map((row) => {
      const tipHtml = `<strong>${escapeHtml(row.label)}</strong><br>${number(row.count)} notícias · ${percent(row.share, 1)}${compareToAll ? `<br>Geral: ${percent(row.overall, 1)}` : ""}`;
      const marker = compareToAll ? `<span class="bar-marker" style="left:${((row.overall / largest) * 100).toFixed(1)}%"></span>` : "";
      return `<div class="bar-row${row.count ? "" : " zero"}" role="listitem" tabindex="0" data-tip="${escapeHtml(tipHtml)}" aria-label="${escapeHtml(row.label)}: ${row.count} notícias (${percent(row.share)})">
        <span class="bar-label">${escapeHtml(row.label)}</span>
        <span class="bar-track"><span class="bar" style="--w:${((row.share / largest) * 100).toFixed(1)}%"></span>${marker}</span>
        <span class="bar-value">${percent(row.share)}</span>
      </div>`;
    }).join("");
    const table = rows.map((row) => `<tr><td>${escapeHtml(row.label)}</td><td>${number(row.count)}</td><td>${percent(row.share, 1)}</td>${compareToAll ? `<td>${percent(row.overall, 1)}</td>` : ""}</tr>`).join("");
    return `<section class="chart${wide}" data-chart="${chart.key}">${header}
      <div class="bars" role="list">${bars}</div>
      <div class="table-wrap${showTables.checked ? "" : " hidden"}" data-table><table class="data-table">
        <thead><tr><th>Categoria</th><th>Notícias</th><th>% do recorte</th>${compareToAll ? "<th>% geral</th>" : ""}</tr></thead><tbody>${table}</tbody></table></div>
    </section>`;
  }

  function renderDetail() {
    const key = currentScope();
    const scope = data.scopes[key];
    if (!scope) return;
    const scores = scope.scores || {};
    $("scope-stats").innerHTML = `<div class="stat-strip" style="--stat-columns:5">
      ${[
        [number(scope.n), "notícias analisadas"],
        [coverage(scope.n, scope.articles), `de ${number(scope.articles)} no acervo`],
        [percent(scope.research), "relatam pesquisa"],
        [decimal(scores.accessibility), "acessibilidade média (0–4)"],
        [decimal(scores.scientific_depth), "profundidade média (0–4)"],
      ].map(([value, name]) => `<div class="stat"><div class="stat-value">${value}</div><div class="stat-label">${name}</div></div>`).join("")}
    </div>`;
    $("marker-legend").hidden = key === "all" || !scope.n;
    $("charts").innerHTML = scope.n
      ? data.charts.map((chart) => detailChart(chart, key)).join("")
      : `<div class="empty-state chart wide">Nenhuma notícia analisada neste recorte.</div>`;
    $("keywords").innerHTML = scope.keywords.length
      ? scope.keywords.map(([word, count]) => `<span class="chip">${escapeHtml(word)} <strong>${number(count)}</strong></span>`).join("")
      : `<span class="chart-note">Sem palavras-chave.</span>`;
    $("distinctive").innerHTML = key === "all"
      ? `<span class="chart-note">Escolha uma região ou universidade.</span>`
      : scope.distinctive.length
        ? scope.distinctive.map(([word, count, lift]) => `<span class="chip chip-accent" data-tip="${escapeHtml(word)} · ${number(count)} notícias no recorte">${escapeHtml(word)} <strong>×${lift >= 50 ? "50+" : decimal(lift)}</strong></span>`).join("")
        : `<span class="chart-note">Amostra pequena demais para destacar termos.</span>`;
  }

  function filterUniversities() {
    const region = regionSelect.value;
    for (const option of universitySelect.options) {
      option.hidden = Boolean(region && option.dataset.region && option.dataset.region !== region);
    }
    if (universitySelect.selectedOptions[0]?.hidden) universitySelect.value = "";
  }

  function selectScope(university, scroll, region = "") {
    regionSelect.value = university ? regionOf[university] || "" : region;
    filterUniversities();
    universitySelect.value = university || "";
    renderDetail();
    rememberScope();
    if (scroll) $("scope-region").closest(".detail-filters").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function rememberScope() {
    const key = currentScope();
    const hash = key === "all" ? "" : `#${encodeURIComponent(key)}`;
    history.replaceState(null, "", `${location.pathname}${location.search}${hash}`);
  }

  regionSelect.addEventListener("change", () => { filterUniversities(); renderDetail(); rememberScope(); });
  universitySelect.addEventListener("change", () => { renderDetail(); rememberScope(); });
  showTables.addEventListener("change", () => {
    for (const table of document.querySelectorAll("[data-table]")) table.classList.toggle("hidden", !showTables.checked);
  });

  drawTimeline();
  drawCoverage();
  drawCompare();
  const initial = decodeURIComponent(location.hash.slice(1));
  if (initial.startsWith("university:") && data.scopes[initial]) selectScope(initial.slice(11), false);
  else if (initial.startsWith("region:") && data.scopes[initial]) selectScope("", false, initial.slice(7));
  else renderDetail();
})();
