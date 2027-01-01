"""Render a project relation review as a standalone local HTML page."""

from html import escape


_STATES = {
    "new_issue": ("新增问题", "attention"),
    "unresolved": ("未决", "attention"),
    "persistent_issue": ("仍有问题", "attention"),
    "changed_check": ("条件已变", "neutral"),
    "now_determined": ("现已判定", "neutral"),
    "resolved_issue": ("已解除", "clear"),
    "still_clear": ("仍分离", "clear"),
    "added_check": ("新增核验项", "neutral"),
    "removed_check": ("已移除核验项", "neutral"),
}
_CATEGORIES = {
    "separated": "分离", "near": "阈值内邻近", "penetration": "穿越",
    "face_contact": "面接触", "edge_contact": "线接触", "point_contact": "点接触",
    "coincident": "重合", "contains": "包含",
}
_REASONS = {
    "transform_uncertainty": "配准误差影响判定",
    "work_budget": "达到原生计算预算",
    "mesh_certification_budget": "达到网格认证预算",
}
_SETTINGS = {
    "left_resource": "左侧资源", "right_resource": "右侧资源",
    "left_registration_error_m": "左侧配准误差", "right_registration_error_m": "右侧配准误差",
    "left_view_to_scene": "左侧定位矩阵", "right_view_to_scene": "右侧定位矩阵",
    "tolerance_m": "距离阈值", "algorithm": "算法", "algorithm_version": "算法版本", "space": "分析空间",
}


def _outcome(snapshot):
    if snapshot is None:
        return "无核验"
    return _CATEGORIES.get(snapshot["category"], "未决")


def _snapshot(title, snapshot, changed):
    if snapshot is None:
        return f'<section class="snapshot"><h3>{title}</h3><p>无核验记录</p></section>'
    operands = []
    for side, side_label in (("left", "左侧"), ("right", "右侧")):
        row = snapshot[side]
        matrix = ""
        if f"{side}_view_to_scene" in changed:
            matrix = '<pre aria-label="定位矩阵">' + "\n".join(
                "  ".join(str(value) for value in row["view_to_scene"][i:i + 4]) for i in range(0, 16, 4)
            ) + "</pre>"
        operands.append(
            f'<div class="operand"><strong>{side_label}</strong>'
            f'<span>{escape(row["document"])} · {escape(row["resource"])}</span>'
            f'<small>{escape(row["domain"].upper())} · 修订 {escape(row["revision"])}'
            f' · 配准误差上界 {row["registration_error_m"]} m</small>{matrix}</div>'
        )
    reason = snapshot["reason"]
    reason_html = f'<p class="reason">{escape(_REASONS.get(reason, reason))}</p>' if reason else ""
    return (f'<section class="snapshot"><h3>{title} · {_outcome(snapshot)}</h3>'
            f'<p class="tolerance">距离阈值 {snapshot["tolerance_m"]} m</p>'
            f'{reason_html}{"".join(operands)}</section>')


def _row(pair):
    state = pair["state"]
    label, tone = _STATES[state]
    before, after = pair["baseline"], pair["current"]
    changes = pair["changed_settings"]
    change_note = ""
    if changes:
        settings = "、".join(_SETTINGS[field] for field in changes)
        change_note = f'<p class="reason">变化条件：{settings}</p>'
    return (f'<details class="review-row" data-state="{state}"><summary>'
            f'<span class="pair-id">{escape(pair["id"])}</span>'
            f'<span class="outcomes">{_outcome(before)} → {_outcome(after)}</span>'
            f'<span class="state {tone}">{label}</span></summary>'
            f'{change_note}<div class="snapshots">{_snapshot("基线", before, changes)}'
            f'{_snapshot("当前", after, changes)}</div></details>')


def render_review_html(review):
    """Return a self-contained Chinese review page with keyboard-accessible filters."""
    states = ["all", *(state for state in _STATES if review["counts"].get(state))]
    controls, rules = [], []
    for state in states:
        label, count = ("全部", len(review["pairs"])) if state == "all" else (_STATES[state][0], review["counts"][state])
        checked = " checked" if state == "all" else ""
        controls.append(f'<input type="radio" name="review-state" id="filter-{state}"{checked}>'
                        f'<label for="filter-{state}">{label} <span>{count}</span></label>')
        if state != "all":
            rules.append(f'#filter-{state}:checked ~ .rows .review-row:not([data-state="{state}"]) {{ display:none }}')
    order = {state: index for index, state in enumerate(_STATES)}
    rows = sorted(review["pairs"], key=lambda pair: (order[pair["state"]], pair["id"]))
    filter_css = "\n".join(rules)
    filter_html = "\n".join(controls)
    row_html = "\n".join(_row(pair) for pair in rows)
    name = escape(review["manifest_id"])
    frame = escape(review["frame"])
    datum = escape(review["vertical_datum"])
    return f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>{name} · IAX 修订复查</title>
<style>
* {{ box-sizing:border-box }}
body {{ margin:0; background:#f4f6f9; color:#1b2536; font:16px/1.55 system-ui,sans-serif }}
main {{ width:min(100% - 32px, 1000px); margin:36px auto }}
h1 {{ margin:0; font-size:clamp(1.55rem, 4vw, 2.3rem); letter-spacing:-.02em }}
.context {{ margin:6px 0 24px; color:#4d5c72; overflow-wrap:anywhere }}
fieldset {{ margin:0; padding:0; border:0; min-width:0 }}
legend {{ margin-bottom:8px; font-weight:650 }}
input[type="radio"] {{ position:absolute; inline-size:1px; block-size:1px; opacity:0 }}
label {{ display:inline-flex; align-items:center; gap:8px; padding:7px 11px; margin:0 6px 6px 0;
          color:#24374f; background:white; border:1px solid #a9b6c7; border-radius:6px; cursor:pointer }}
label span {{ font-variant-numeric:tabular-nums }}
input:checked + label {{ background:#1e487d; color:white; border-color:#1e487d }}
input:focus-visible + label, summary:focus-visible {{ outline:3px solid #2965ac; outline-offset:3px }}
.rows {{ margin-top:12px }}
.review-row {{ background:white; border:1px solid #cbd4e0; border-radius:8px; margin:0 0 9px }}
summary {{ cursor:pointer; padding:13px 15px; overflow-wrap:anywhere }}
.pair-id {{ font-weight:680 }}
.outcomes {{ color:#4d5c72; margin-inline:11px }}
.state {{ display:inline-block; padding:2px 8px; border-radius:4px; font-size:.88rem; font-weight:650 }}
.attention {{ color:#7b330e; background:#fff0de }}
.neutral {{ color:#294778; background:#eaf1fd }}
.clear {{ color:#216045; background:#e8f6ed }}
.snapshots {{ display:grid; grid-template-columns:repeat(2, minmax(0, 1fr)); gap:1px;
               border-top:1px solid #dbe1e9; background:#dbe1e9 }}
.snapshot {{ background:#f9fafc; min-width:0; padding:12px 15px; overflow-wrap:anywhere }}
h3 {{ margin:0 0 3px; font-size:1rem }}
.snapshot p {{ margin:0 0 9px }}
.tolerance, small {{ color:#4d5c72 }}
.operand {{ display:grid; grid-template-columns:minmax(0, 1fr); gap:2px; margin:11px 0 }}
small {{ font-size:.84rem }}
.reason {{ color:#7b330e; margin:0; padding:0 15px 10px }}
.snapshot .reason {{ padding:0 }}
pre {{ overflow:auto; font-size:.86rem; margin:5px 0 }}
@media(max-width:600px) {{
  main {{ margin:20px auto }}
  .snapshots {{ grid-template-columns:minmax(0, 1fr) }}
}}
{filter_css}
</style>
</head>
<body>
<main>
<h1>IAX 修订复查</h1>
<p class="context">{name} · 场景 {frame} · 高程基准 {datum}</p>
<fieldset>
<legend>按核验状态筛选</legend>
{filter_html}
<div class="rows">
{row_html}
</div>
</fieldset>
</main>
</body>
</html>
"""
