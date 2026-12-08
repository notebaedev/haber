import sys

from conftest import HOME

sys.path.insert(0, str(HOME / "scripts"))
from check_pr_paths import check  # noqa: E402

GOOD = "submissions/oxide-recipes/ox-0001/octocat-0123456789ab.json"


def test_exactly_one_added_submission_file():
    assert check([f"added\t{GOOD}\n"]) == (GOOD, None)


def test_everything_else_is_refused():
    for lines in (
        [],
        [f"added\t{GOOD}", "modified\t.github/workflows/verify.yml"],
        [f"added\t{GOOD}", "modified\tsafety/denylist.yaml"],
        [f"added\t{GOOD}", "added\tsubmissions/oxide-recipes/ox-0001/octocat-ffffffffffff.json"],
        [f"modified\t{GOOD}"], [f"removed\t{GOOD}"], [f"renamed\t{GOOD}"],
        ["added\tverifier/haber_verifier/safety.py"],
        ["added\tsubmissions/../safety/denylist.yaml"],
        ["added\tsubmissions/oxide-recipes/ox-0001/octocat-0123456789ab.verdict.json"],
        ["added\tsubmissions/oxide-recipes/ox-0001/x.json"],
        ["added\ttasks/oxide-recipes.json"],
    ):
        path, error = check(lines)
        assert path is None and error
