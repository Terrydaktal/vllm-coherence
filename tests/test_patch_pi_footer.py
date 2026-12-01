from __future__ import annotations

import hashlib
import runpy
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
PATCHER = ROOT / "scripts" / "patch-pi-footer"


def load_api() -> dict[str, object]:
    return runpy.run_path(str(PATCHER), run_name="patch_pi_footer_test")


def configure_fixture(api: dict[str, object], root: Path) -> tuple[Path, bytes]:
    relative = "node_modules/example/footer.js"
    context_old = b"context-old\n"
    context_new = b"context-new\n"
    transform_old = b"truncate-footer\n"
    transform_new = b"wrap-footer\ninline-temperature\n"
    base = context_old + transform_old
    legacy = context_new + transform_old
    wrapped = context_new + transform_new
    unified = b"one-continuous-footer\ninline-cache-then-temperature\n"
    separator_old = b"inline-cache-then-temperature\n"
    separator_new = b"inline-cache-then-temperature-with-separators\n"
    separated = context_new + unified.replace(separator_old, separator_new)
    grouped = b"inline-cache-then-temperature-with-group-separators\n"
    grouped_footer = separated.replace(separator_new, grouped)
    live_context_new = b"context-new-with-live-compaction\n"
    compaction_footer = grouped_footer.replace(context_new, live_context_new)
    prefill_context_new = b"context-new-with-live-compaction-and-prefill\n"
    prefill_footer = compaction_footer.replace(live_context_new, prefill_context_new)
    spaced_context_new = b"context-new-with-live-compaction-and-prefill-and-spacing\n"
    spaced_footer = prefill_footer.replace(prefill_context_new, spaced_context_new)
    telemetry_separators = b"inline-cache-then-temperature-with-middle-dots\n"
    telemetry_footer = spaced_footer.replace(grouped, telemetry_separators)
    styled_separators = b"inline-cache-then-temperature-with-default-foreground-dots\n"
    styled_footer = telemetry_footer.replace(telemetry_separators, styled_separators)
    compact_usage = b"inline-cache-then-temperature-with-compact-usage\n"
    usage_footer = styled_footer.replace(styled_separators, compact_usage)
    compaction_count = b"inline-cache-then-temperature-with-compact-usage-and-compaction-count\n"
    compaction_count_footer = usage_footer.replace(compact_usage, compaction_count)
    styled_usage = b"inline-cache-then-temperature-with-compact-usage-and-compaction-count-and-styled-usage\n"
    styled_usage_footer = compaction_count_footer.replace(compaction_count, styled_usage)
    neutral_auto = b"inline-cache-then-temperature-with-neutral-auto\n"
    neutral_footer = styled_usage_footer.replace(styled_usage, neutral_auto)
    three_rows = b"three-radiance-footer-rows\n"
    three_rows_footer = neutral_footer.replace(neutral_auto, three_rows)
    flowing = b"flowing-radiance-footer\n"
    patched = three_rows_footer.replace(three_rows, flowing)
    globals_ = api["run"].__globals__
    globals_.update(
        {
            "RELATIVE_PATH": relative,
            "BASE_SHA256": hashlib.sha256(base).hexdigest(),
            "LEGACY_SHA256": hashlib.sha256(legacy).hexdigest(),
            "WRAPPED_SHA256": hashlib.sha256(wrapped).hexdigest(),
            "UNIFIED_SHA256": hashlib.sha256(context_new + unified).hexdigest(),
            "SEPARATED_SHA256": hashlib.sha256(separated).hexdigest(),
            "GROUPED_SHA256": hashlib.sha256(grouped_footer).hexdigest(),
            "COMPACTION_SHA256": hashlib.sha256(compaction_footer).hexdigest(),
            "PREFILL_SHA256": hashlib.sha256(prefill_footer).hexdigest(),
            "SPACING_SHA256": hashlib.sha256(spaced_footer).hexdigest(),
            "TELEMETRY_SEPARATOR_SHA256": hashlib.sha256(telemetry_footer).hexdigest(),
            "STYLED_SEPARATOR_SHA256": hashlib.sha256(styled_footer).hexdigest(),
            "USAGE_LABELS_SHA256": hashlib.sha256(usage_footer).hexdigest(),
            "COMPACTION_COUNT_SHA256": hashlib.sha256(compaction_count_footer).hexdigest(),
            "USAGE_AND_REASONING_SEPARATOR_SHA256": hashlib.sha256(styled_usage_footer).hexdigest(),
            "AUTO_INDICATOR_SHA256": hashlib.sha256(neutral_footer).hexdigest(),
            "RADIANCE_ROWS_SHA256": hashlib.sha256(three_rows_footer).hexdigest(),
            "PATCHED_SHA256": hashlib.sha256(patched).hexdigest(),
            "CONTEXT_OLD": context_old,
            "CONTEXT_NEW": context_new,
            "REPLACEMENTS": ((transform_old, transform_new),),
            "UNIFIED_REPLACEMENTS": ((transform_new, unified),),
            "SEPARATOR_REPLACEMENTS": ((separator_old, separator_new),),
            "GROUP_SEPARATOR_REPLACEMENTS": ((separator_new, grouped),),
            "LIVE_CONTEXT_OLD": context_new,
            "LIVE_CONTEXT_NEW": live_context_new,
            "PREFILL_CONTEXT_OLD": live_context_new,
            "PREFILL_CONTEXT_NEW": prefill_context_new,
            "SPACING_REPLACEMENTS": ((prefill_context_new, spaced_context_new),),
            "TELEMETRY_SEPARATOR_REPLACEMENTS": ((grouped, telemetry_separators),),
            "SEPARATOR_STYLE_REPLACEMENTS": ((telemetry_separators, styled_separators),),
            "USAGE_LABEL_REPLACEMENTS": ((styled_separators, compact_usage),),
            "COMPACTION_COUNT_REPLACEMENTS": ((compact_usage, compaction_count),),
            "USAGE_AND_REASONING_SEPARATOR_REPLACEMENTS": ((compaction_count, styled_usage),),
            "AUTO_INDICATOR_REPLACEMENTS": ((styled_usage, neutral_auto),),
            "RADIANCE_ROW_REPLACEMENTS": ((neutral_auto, three_rows),),
            "FLOWING_RADIANCE_REPLACEMENTS": ((three_rows, flowing),),
        }
    )
    target = root / relative
    target.parent.mkdir(parents=True)
    target.write_bytes(base)
    target.chmod(0o644)
    return target, patched


def test_footer_patch_upgrades_base_and_legacy_states_idempotently(tmp_path: Path) -> None:
    api = load_api()
    target, expected = configure_fixture(api, tmp_path)

    api["run"](tmp_path, apply=True)
    assert target.read_bytes() == expected

    target.write_bytes(b"context-new\nwrap-footer\ninline-temperature\n")
    api["run"](tmp_path, apply=True)
    assert target.read_bytes() == expected
    api["run"](tmp_path, apply=False)

    target.write_bytes(b"context-new-with-live-compaction\none-continuous-footer\ninline-cache-then-temperature-with-group-separators\n")
    api["run"](tmp_path, apply=True)
    assert target.read_bytes() == expected

    target.write_bytes(b"context-new-with-live-compaction-and-prefill\none-continuous-footer\ninline-cache-then-temperature-with-group-separators\n")
    api["run"](tmp_path, apply=True)
    assert target.read_bytes() == expected
    api["run"](tmp_path, apply=True)

    target.write_bytes(b"context-new-with-live-compaction-and-prefill-and-spacing\none-continuous-footer\ninline-cache-then-temperature-with-group-separators\n")
    api["run"](tmp_path, apply=True)
    assert target.read_bytes() == expected
    api["run"](tmp_path, apply=False)

    target.write_bytes(b"context-new-with-live-compaction-and-prefill-and-spacing\none-continuous-footer\ninline-cache-then-temperature-with-middle-dots\n")
    api["run"](tmp_path, apply=True)
    assert target.read_bytes() == expected
    api["run"](tmp_path, apply=False)

    target.write_bytes(b"context-new-with-live-compaction-and-prefill-and-spacing\none-continuous-footer\ninline-cache-then-temperature-with-default-foreground-dots\n")
    api["run"](tmp_path, apply=True)
    assert target.read_bytes() == expected
    api["run"](tmp_path, apply=False)

    for previous in (b"inline-cache-then-temperature-with-compact-usage",
                     b"inline-cache-then-temperature-with-compact-usage-and-compaction-count",
                     b"inline-cache-then-temperature-with-compact-usage-and-compaction-count-and-styled-usage",
                     b"inline-cache-then-temperature-with-neutral-auto",
                     b"three-radiance-footer-rows"):
        target.write_bytes(expected.replace(b"flowing-radiance-footer", previous))
        api["run"](tmp_path, apply=True)
        assert target.read_bytes() == expected
        api["run"](tmp_path, apply=False)

    target.write_bytes(b"context-new\ntruncate-footer\n")
    api["run"](tmp_path, apply=True)
    assert target.read_bytes() == expected

    target.write_bytes(b"context-new\none-continuous-footer\ninline-cache-then-temperature\n")
    api["run"](tmp_path, apply=True)
    assert target.read_bytes() == expected

    target.write_bytes(b"context-new\none-continuous-footer\ninline-cache-then-temperature-with-separators\n")
    api["run"](tmp_path, apply=True)
    assert target.read_bytes() == expected

    target.write_bytes(b"context-new\none-continuous-footer\ninline-cache-then-temperature-with-group-separators\n")
    api["run"](tmp_path, apply=True)
    assert target.read_bytes() == expected
    api["run"](tmp_path, apply=False)


def test_footer_patch_rejects_unknown_runtime_bytes(tmp_path: Path) -> None:
    api = load_api()
    target, _ = configure_fixture(api, tmp_path)
    target.write_bytes(b"unknown footer\n")

    with pytest.raises(api["PatchError"], match="differs from every pinned patch state"):
        api["run"](tmp_path, apply=True)


def test_pinned_footer_transform_contains_wrapping_and_inline_temperature() -> None:
    api = load_api()
    transformed = b"\n".join(new for _, new in api["REPLACEMENTS"])

    assert b"wrapTextWithAnsi" in transformed
    assert b"wrappedRight" in transformed
    assert b"qwen-gpu-temperature" in transformed
    assert b'.filter(([key]) => key !== "qwen-gpu-temperature")' in transformed
