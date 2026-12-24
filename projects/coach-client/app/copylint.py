"""Flag AI-voice tics ("Claude-isms" / "GPT-isms") in user-facing copy.

Each rule is a pattern that marks text as model-written rather than written for this reader:
contrast slogans, dramatic fragments, stock filler words. Run: python copylint.py FILE...
(HTML is reduced to its visible text first.) Exit code 1 when anything is flagged.
"""

from __future__ import annotations

import html
import re
import sys
from html.parser import HTMLParser
from pathlib import Path

RULES: list[tuple[str, str, re.Pattern[str]]] = [
    ("em-dash", "use a period or comma", re.compile(r"—")),
    ("not-x-but-y", "state the finding directly instead of a contrast slogan",
     re.compile(r"\b(?:not|isn't|aren't|wasn't)\s+(?:just\s+|only\s+|about\s+)?[^.;:!?]{1,40}?[,;]\s*(?:but|it's|it is|they're)\b", re.I)),
    ("x-not-y", "slogan-style contrast (\"habits, not talent\")",
     re.compile(r"\b[\w/'-]+(?:\s[\w/'-]+)?,\s+not\s+[\w/'-]+(?:\s[\w/'-]+)?\s*[.!]", re.I)),
    ("dramatic-fragment", "a 1-3 word sentence used for punch; fold it into a real sentence",
     re.compile(r"(?:^|(?<=[.!?]\s))(?:[A-Z][\w'’/-]*)(?:\s[\w'’/-]+){0,2}[.!](?=\s|$)")),
    ("two-beat-verdict", "\"X is fine. Y is bad.\" aphorism; give the numbers instead",
     re.compile(r"^[A-Z](?:\S+\s){1,5}\S+\.\s+[A-Z](?:\S+\s){1,5}\S+\.$")),
    ("stock-phrase", "filler a person wouldn't write here",
     re.compile(r"\b(?:delve|crucial|robust|leverag(?:e|ing)|seamless(?:ly)?|game[- ]changer|unlock|elevate|journey|landscape|tapestry|"
                r"testament|honestly|genuinely|quietly|here's the thing|the real (?:problem|issue|story)|at its core|boils? down to|"
                r"worth noting|make no mistake|the good news|it's important to|simply put|let's dive|in short|the bottom line|"
                r"not talent|that's the (?:point|job|play)|the catch)\b", re.I)),
]


STRING = re.compile(r"`((?:[^`\\]|\\.)*)`|\"((?:[^\"\\\n]|\\.)*)\"|'((?:[^'\\\n]|\\.)*)'")


def script_strings(js: str) -> list[str]:
    """Prose inside JS string literals: most of a page's copy is built in script."""
    out = []
    for m in STRING.finditer(js):
        s = next(g for g in m.groups() if g is not None)
        s = re.sub(r"\$\{(?:[^{}]|\{[^{}]*\})*\}", " ", s)  # drop ${...} expressions
        s = re.sub(r"(?s)<[^>]+>", "\n", s)
        for part in s.split("\n"):
            part = html.unescape(part).strip()
            if len(part.split()) >= 3 and re.search(r"[a-z]{3}", part) and not re.search(r"[{};=]|=>|\(\)", part):
                out.append(part)
    return out


class PageCopy(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.lines: list[str] = []
        self.scripts: list[str] = []
        self.hidden: str | None = None

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if not self.hidden and tag in {"script", "style", "helmet"}:
            self.hidden = tag

    def handle_endtag(self, tag: str) -> None:
        if tag == self.hidden:
            self.hidden = None

    def handle_data(self, data: str) -> None:
        if self.hidden == "script":
            self.scripts.extend(script_strings(data))
        elif not self.hidden:
            self.lines.extend(line.strip() for line in data.splitlines() if line.strip())


def visible_text(source: str) -> list[str]:
    if "<" not in source or ">" not in source:
        return [line.strip() for line in source.splitlines() if line.strip()]
    page = PageCopy()
    page.feed(source)
    page.close()
    return page.lines + page.scripts


def lint_text(lines: list[str]) -> list[tuple[str, str, str]]:
    found = []
    for line in lines:
        if "{{" in line or "${" in line:  # template code, not copy
            continue
        sentences = len(re.findall(r"[.!?](?:\s|$)", line))
        for name, why, pattern in RULES:
            for m in pattern.finditer(line):
                # A lone short sentence is an empty state or a label ("No matches yet."), not a punch beat.
                if name == "dramatic-fragment" and (sentences < 2 or re.match(r"(?:No|None|Nothing)\b", m.group(0))):
                    continue
                found.append((name, why, line if len(line) < 140 else m.group(0)))
    return found


def main(paths: list[str]) -> int:
    bad = 0
    for p in paths:
        for name, why, text in lint_text(visible_text(Path(p).read_text(encoding="utf-8"))):
            bad += 1
            print(f"{p}: [{name}] {text}\n    -> {why}")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
