"""Tier 2: citations resolve; quote spans appear in the task's source text."""
from __future__ import annotations

import json
import re
import urllib.error
import urllib.parse
import urllib.request

from ..context import Context, TierResult

DOI_RE = re.compile(r"^10\.\d{4,9}/[^\s\"<>]+$")
ARXIV_RE = re.compile(r"^(?:\d{4}\.\d{4,5}|[a-z\-]+(?:\.[A-Z]{2})?/\d{7})(?:v\d+)?$")
QUOTE_KINDS = {"extract_recipe", "reconcile"}
MIN_QUOTE = 12
MIN_QUOTES = 2
# The only hosts tier 2 may contact (mirrored by the workflow's network allowlist).
ALLOWED_HOSTS = {"doi.org", "export.arxiv.org"}


class NetworkFault(Exception):
    pass


def _get(url: str) -> tuple[int, bytes]:
    if urllib.parse.urlsplit(url).hostname not in ALLOWED_HOSTS:
        raise NetworkFault("host not allowed")
    req = urllib.request.Request(url, headers={"User-Agent": "haber-verifier"})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:  # noqa: S310 - https, allowlisted host
            return r.status, r.read(200_000)
    except urllib.error.HTTPError as e:
        if e.code in (400, 404):
            return e.code, b""
        raise NetworkFault(f"HTTP {e.code}") from e
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise NetworkFault(str(e)) from e


def doi_resolves(doi: str) -> bool:
    status, body = _get("https://doi.org/api/handles/" + urllib.parse.quote(doi, safe="/"))
    if status != 200:
        return False
    try:
        return json.loads(body).get("responseCode") == 1
    except ValueError as e:
        raise NetworkFault("bad response from doi.org") from e


def arxiv_resolves(arxiv_id: str) -> bool:
    status, body = _get("https://export.arxiv.org/api/query?max_results=1&id_list=" + urllib.parse.quote(arxiv_id))
    return status == 200 and b"<entry>" in body and b"<title>Error</title>" not in body


def _norm(s: str) -> str:
    return re.sub(r"\s+", " ", s).strip()


def run(ctx: Context) -> TierResult:
    doc = ctx.doc
    msgs: list[str] = []
    refs = list(doc.get("citations", [])) + list(doc.get("prior_work", []))

    for i, c in enumerate(refs):
        doi, arx = c.get("doi"), c.get("arxiv")
        if doi and not DOI_RE.match(doi):
            msgs.append(f"reference {i}: malformed DOI")
        elif doi and not ctx.offline and not doi_resolves(doi):
            msgs.append(f"reference {i}: DOI does not resolve")
        if arx and not ARXIV_RE.match(arx):
            msgs.append(f"reference {i}: malformed arXiv id")
        elif arx and not ctx.offline and not arxiv_resolves(arx):
            msgs.append(f"reference {i}: arXiv id does not resolve")
    if ctx.offline and any(c.get("doi") or c.get("arxiv") for c in refs):
        msgs_note = "tier 2: offline run, DOI/arXiv ids were syntax-checked only"
    else:
        msgs_note = None

    if doc["kind"] == "known_already":
        for i, p in enumerate(doc.get("prior_work", [])):
            if not (p.get("doi") or p.get("arxiv")):
                msgs.append(f"prior_work[{i}] needs a DOI or arXiv id")

    task = ctx.task(doc["campaign"], doc["task_id"])
    source = ctx.source_text(task["input_ref"]) if task else None
    quotes = [(i, c["quote_span"]) for i, c in enumerate(doc.get("citations", [])) if c.get("quote_span")]
    if doc["kind"] in QUOTE_KINDS:
        if len(quotes) < MIN_QUOTES:
            msgs.append(f"at least {MIN_QUOTES} citations with a quote_span are required for this task kind")
        if source is None:
            msgs.append("the task's source text is not available to the verifier")
    if source is not None:
        hay = _norm(source)
        for i, q in quotes:
            if len(_norm(q)) < MIN_QUOTE:
                msgs.append(f"citations[{i}].quote_span is too short to check (min {MIN_QUOTE} characters)")
            elif _norm(q) not in hay:
                msgs.append(f"citations[{i}].quote_span does not appear in the source")
        for i, c in enumerate(doc.get("citations", [])):
            if c.get("source_ref") and task and c["source_ref"] != task["input_ref"]:
                msgs.append(f"citations[{i}].source_ref must equal the task's inputRef")

    ok = not msgs
    if msgs_note:
        msgs.append(msgs_note)
    return TierResult(ok, msgs)
