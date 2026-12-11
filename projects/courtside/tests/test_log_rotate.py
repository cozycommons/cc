import os

from courtside.log_rotate import rotate


def test_oversized_job_log_is_copied_aside_and_an_open_appender_keeps_writing(tmp_path):
    (tmp_path / 'logs').mkdir()
    big = tmp_path / 'logs' / 'out-starter.log'
    big.write_bytes(b'old\n' * 100)
    small = tmp_path / 'server.log'
    small.write_bytes(b'ok\n')
    # A long-running job holds its log the way launchd opens it.
    fd = os.open(big, os.O_WRONLY | os.O_APPEND)
    try:
        assert rotate(tmp_path, limit=100) == ['out-starter.log']
        os.write(fd, b'new\n')
    finally:
        os.close(fd)
    assert big.read_bytes() == b'new\n'  # No sparse gap at the old offset.
    assert (tmp_path / 'logs' / 'out-starter.log.1').read_bytes() == b'old\n' * 100
    assert small.read_bytes() == b'ok\n'
    assert rotate(tmp_path, limit=100) == []
