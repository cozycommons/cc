import re
from urllib.request import HTTPRedirectHandler, build_opener

URL = 'https://display.safespace.io/value/live/a7796f34'
TIMEOUT_S = 4
MAX_BYTES = 64
MAX_SAFE_INTEGER = 2 ** 53 - 1


class FeedError(Exception):
    pass


class RejectRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def fetch():
    try:
        with build_opener(RejectRedirects()).open(URL, timeout=TIMEOUT_S) as response:
            if not 200 <= response.status < 300:
                raise FeedError('unexpected status')
            body = response.read(MAX_BYTES + 1)
        text = body.decode('utf-8').strip()
    except (OSError, UnicodeError) as error:
        raise FeedError(type(error).__name__) from None
    if len(body) > MAX_BYTES or not re.fullmatch(r'[0-9]+', text) or int(text) > MAX_SAFE_INTEGER:
        raise FeedError('unexpected response')
    return int(text)
