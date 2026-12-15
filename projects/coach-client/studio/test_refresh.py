from pathlib import Path

import refresh


def test_a_failed_step_keeps_its_output_and_the_rest_still_run(tmp_path: Path) -> None:
    (tmp_path / "meta").mkdir()
    old = tmp_path / "meta" / "swing.json"
    old.write_text('{"old": true}')
    ran = []

    def broken(data: Path) -> None:
        raise ValueError("corpus missing")

    failed = refresh.refresh(tmp_path, [("swing", broken), ("fights", lambda data: ran.append(data))])
    assert failed == ["swing"]
    assert ran == [tmp_path]
    assert old.read_text() == '{"old": true}'
