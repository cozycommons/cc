import json
from pathlib import Path

import pytest

import copylint

WEB = Path(__file__).resolve().parent / "web"


def test_catalog_steps_pass_copylint():
    catalog = json.loads((WEB.parent / "lineup_catalog.json").read_text(encoding="utf-8"))
    found = copylint.lint_text([step for lineup in catalog for step in lineup["steps"].values()])
    assert not found, "\n".join(f"[{name}] {text}" for name, _, text in found)


@pytest.mark.parametrize("page", sorted(p.name for p in WEB.glob("*.html")))
def test_page_copy_has_no_ai_voice_tics(page):
    found = copylint.lint_text(copylint.visible_text((WEB / page).read_text(encoding="utf-8")))
    assert not found, "\n".join(f"[{name}] {text}" for name, _, text in found)


@pytest.mark.parametrize("script", ["practice.js"])
def test_practice_panel_copy_has_no_ai_voice_tics(script):
    found = copylint.lint_text(copylint.script_strings((WEB / script).read_text(encoding="utf-8")))
    assert not found, found


@pytest.mark.parametrize(
    "text, rule",
    [
        ("Your aim is fine. You show up late.", "two-beat-verdict"),
        ("Salvageable. You aim like a Gold KAY/O.", "dramatic-fragment"),
        ("Both are habits, not talent.", "x-not-y"),
        ("It's not about aim, it's about timing.", "not-x-but-y"),
        ("We leverage the data — robustly.", "em-dash"),
    ],
)
def test_linter_catches_known_tics(text, rule):
    assert rule in {name for name, _, _ in copylint.lint_text([text])}


def test_linter_leaves_plain_statements_alone():
    plain = [
        "No matches yet.",
        "In 19 of the 20 times your flash blinded an enemy, nobody on your team was within 12 m to shoot them.",
        "Their team pushed in during the blind, and Breach's flash also stuns, which helps.",
    ]
    assert copylint.lint_text(plain) == []


def test_html_lint_keeps_prose_and_skips_code_across_spaced_end_tags():
    source = """
        <style>.example { color: red }</STYLE >
        <helmet><title>Internal page name</title></helmet>
        <p>Watch the <strong>first contact</strong> &amp; replay.</p>
        <SCRIPT data-test="a > b">
          const text = "Find their first angle";
        </script >
        <p>Keep watching the door.</p>
    """
    assert copylint.visible_text(source) == [
        "Watch the", "first contact", "& replay.", "Keep watching the door.", "Find their first angle",
    ]
