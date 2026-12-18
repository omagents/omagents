"""Canonical query triggers shared by discovery, prompting, and mode selection."""
from __future__ import annotations

import re

TRIGGER_PATTERNS = {
    "quick": re.compile(r"\b(?:quick|brief|simple|fact[-\s]?check)\b", re.IGNORECASE),
    "deep": re.compile(
        r"\b(?:deep[-\s]+dive|exhaustive|comprehensive|multi[-\s]round|full\s+research)\b",
        re.IGNORECASE,
    ),
    "currency": re.compile(
        r"\b(?:current|currently|latest|recent|newest|today|this[-\s]+year|release|version)\b|\b20\d{2}\b",
        re.IGNORECASE,
    ),
    "landscape": re.compile(
        r"\b(?:landscape|ecosystem|market|compare|comparison|alternatives?|top|best|state[-\s]+of)\b",
        re.IGNORECASE,
    ),
}


def requires_currency(query: str) -> bool:
    return TRIGGER_PATTERNS["currency"].search(query) is not None


def requires_landscape_discovery(query: str) -> bool:
    return (
        TRIGGER_PATTERNS["landscape"].search(query) is not None
        or requires_currency(query)
    )


def resolve_research_mode(query: str) -> str:
    if TRIGGER_PATTERNS["quick"].search(query):
        return "quick"
    if TRIGGER_PATTERNS["deep"].search(query):
        return "deep"
    return "standard"
